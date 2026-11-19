import type { Prisma } from "@prisma/client";
import { canTransition, dec, TRANSFER_STATUS_LABEL, type TransferStatus } from "@organo/shared";
import type { z } from "zod";
import type { transferInput } from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { assertActive } from "../../lib/outlets";
import { prisma, type Tx } from "../../lib/prisma";
import { reserveVoucherNumber } from "../accounting/engine";
import { istDate } from "../accounting/posting";
import { recordMovement } from "../inventory/stock.service";

/**
 * Stock transfers between outlets of the same business. Not a sale or a purchase:
 * no invoice, no GST, no journal entry (stock stays the business's asset). Stock
 * leaves the source on dispatch and arrives at the destination on receipt; until
 * then it's "in transit" and still counted in the business's closing stock.
 *
 * Every step is a guarded status change (UPDATE ... WHERE status = expected) in
 * the same transaction as its stock movements, so a double click, a retry or two
 * people at once can't dispatch or receive the same transfer twice.
 */

export const transferInclude = {
  fromOutlet: { select: { id: true, name: true, code: true, isActive: true } },
  toOutlet: { select: { id: true, name: true, code: true, isActive: true } },
  items: { orderBy: { position: "asc" }, include: { product: { select: { id: true, name: true, sku: true, unit: true } } } },
  createdBy: { select: { id: true, name: true } },
  approvedBy: { select: { id: true, name: true } },
  dispatchedBy: { select: { id: true, name: true } },
  receivedBy: { select: { id: true, name: true } },
  cancelledBy: { select: { id: true, name: true } },
} satisfies Prisma.StockTransferInclude;

type TransferData = z.output<typeof transferInput>;

export async function createTransfer(input: TransferData, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const [from, to] = await Promise.all([tx.outlet.findUnique({ where: { id: input.fromOutletId } }), tx.outlet.findUnique({ where: { id: input.toOutletId } })]);
    if (!from || !to) throw ApiError.badRequest("Outlet not found");
    assertActive(from);
    assertActive(to);
    const products = await tx.product.findMany({ where: { id: { in: input.items.map((i) => i.productId) } }, select: { id: true, name: true, trackStock: true } });
    for (const it of input.items) {
      const p = products.find((x) => x.id === it.productId);
      if (!p) throw ApiError.badRequest("A product in the transfer doesn't exist");
      if (!p.trackStock) throw ApiError.badRequest(`Stock isn't tracked for ${p.name}`);
    }
    const number = await reserveVoucherNumber(tx, "TRF", istDate(new Date()));
    const t = await tx.stockTransfer.create({
      data: {
        number,
        fromOutletId: from.id,
        toOutletId: to.id,
        notes: input.notes ?? null,
        createdById: userId ?? null,
        items: { create: input.items.map((i, position) => ({ productId: i.productId, quantity: i.quantity, position })) },
      },
      include: transferInclude,
    });
    await audit(tx, {
      action: "transfer.created",
      entityType: "stockTransfer",
      entityId: t.id,
      outletId: from.id,
      after: { number, from: from.code, to: to.code, items: input.items },
      userId,
    });
    return t;
  });
}

/** Moves the status from `from` to `to` only if nobody else did first; returns the locked transfer. */
async function step(tx: Tx, id: string, to: TransferStatus, data: Prisma.StockTransferUncheckedUpdateManyInput) {
  const t = await tx.stockTransfer.findUnique({ where: { id }, include: { items: true, fromOutlet: true, toOutlet: true } });
  if (!t) throw ApiError.notFound("Transfer");
  if (!canTransition(t.status, to)) {
    throw ApiError.conflict(`This transfer is ${TRANSFER_STATUS_LABEL[t.status].toLowerCase()}; it can't be ${to === "CANCELLED" ? "cancelled" : TRANSFER_STATUS_LABEL[to].toLowerCase()} now`);
  }
  const { count } = await tx.stockTransfer.updateMany({ where: { id, status: t.status }, data: { ...data, status: to } });
  if (count !== 1) throw ApiError.conflict("Someone else just updated this transfer. Reload and try again.");
  return t;
}

export async function approveTransfer(id: string, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const t = await step(tx, id, "APPROVED", { approvedById: userId ?? null, approvedAt: new Date() });
    await audit(tx, { action: "transfer.approved", entityType: "stockTransfer", entityId: id, outletId: t.fromOutletId, userId });
    return tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: transferInclude });
  });
}

export async function dispatchTransfer(id: string, userId?: string | null) {
  return prisma.$transaction(
    async (tx) => {
      const t = await step(tx, id, "DISPATCHED", { dispatchedById: userId ?? null, dispatchedAt: new Date() });
      assertActive(t.fromOutlet);
      assertActive(t.toOutlet);
      // Lock the source rows, then check there's enough: an outlet can't send stock it doesn't have.
      const ids = t.items.map((i) => i.productId);
      await tx.$queryRaw`SELECT 1 FROM "OutletStock" WHERE "outletId" = ${t.fromOutletId} AND "productId" = ANY(${ids}) FOR UPDATE`;
      const stocks = await tx.outletStock.findMany({ where: { outletId: t.fromOutletId, productId: { in: ids } }, include: { product: { select: { name: true, unit: true } } } });
      const short: string[] = [];
      for (const it of t.items) {
        const have = stocks.find((s) => s.productId === it.productId);
        if (!have || have.quantity.lt(it.quantity)) {
          const name = have?.product.name ?? (await tx.product.findUnique({ where: { id: it.productId }, select: { name: true } }))?.name ?? "A product";
          short.push(`${name} (${dec(have?.quantity.toString() ?? "0").toString()} on hand, ${it.quantity.toString()} needed)`);
        }
      }
      if (short.length) throw ApiError.conflict(`Not enough stock at ${t.fromOutlet.name}: ${short.join("; ")}`);
      for (const it of t.items) {
        await recordMovement(tx, { productId: it.productId, outletId: t.fromOutletId, type: "TRANSFER_OUT", quantity: it.quantity.neg(), transferId: id, reason: `Transfer ${t.number} to ${t.toOutlet.name}`, userId });
      }
      await audit(tx, { action: "transfer.dispatched", entityType: "stockTransfer", entityId: id, outletId: t.fromOutletId, after: { items: t.items.map((i) => ({ productId: i.productId, quantity: i.quantity.toString() })) }, userId });
      return tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: transferInclude });
    },
    { timeout: 20_000 },
  );
}

export async function receiveTransfer(id: string, userId?: string | null) {
  return prisma.$transaction(
    async (tx) => {
      const t = await step(tx, id, "RECEIVED", { receivedById: userId ?? null, receivedAt: new Date() });
      // Belt and braces: a transfer's goods arrive once.
      const already = await tx.inventoryMovement.count({ where: { transferId: id, outletId: t.toOutletId, type: "TRANSFER_IN" } });
      if (already) throw ApiError.conflict("This transfer has already been received");
      for (const it of t.items) {
        await recordMovement(tx, { productId: it.productId, outletId: t.toOutletId, type: "TRANSFER_IN", quantity: it.quantity, transferId: id, reason: `Transfer ${t.number} from ${t.fromOutlet.name}`, userId });
      }
      await audit(tx, { action: "transfer.received", entityType: "stockTransfer", entityId: id, outletId: t.toOutletId, userId });
      return tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: transferInclude });
    },
    { timeout: 20_000 },
  );
}

/** Before dispatch: nothing moved. In transit: the goods go back to the source outlet. */
export async function cancelTransfer(id: string, reason: string, userId?: string | null) {
  return prisma.$transaction(
    async (tx) => {
      const t = await step(tx, id, "CANCELLED", { cancelledById: userId ?? null, cancelledAt: new Date(), cancelReason: reason });
      if (t.status === "DISPATCHED") {
        for (const it of t.items) {
          await recordMovement(tx, { productId: it.productId, outletId: t.fromOutletId, type: "TRANSFER_IN", quantity: it.quantity, transferId: id, reason: `Transfer ${t.number} cancelled in transit: back to ${t.fromOutlet.name}`, userId });
        }
      }
      await audit(tx, { action: "transfer.cancelled", entityType: "stockTransfer", entityId: id, outletId: t.fromOutletId, before: { status: t.status }, after: { reason }, userId });
      return tx.stockTransfer.findUniqueOrThrow({ where: { id }, include: transferInclude });
    },
    { timeout: 20_000 },
  );
}
