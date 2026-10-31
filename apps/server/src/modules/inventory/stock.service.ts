import type { MovementType } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { ApiError } from "../../lib/http";
import type { Tx } from "../../lib/prisma";

const D = Prisma.Decimal;

/**
 * The ONLY way stock changes. Writes a movement row for one outlet and updates,
 * in the same transaction, that outlet's quantity and the product's
 * organisation-wide total. So OutletStock always equals the sum of that outlet's
 * movements, Product.stockQuantity always equals the sum over outlets, and every
 * change is traceable.
 */
export async function recordMovement(
  tx: Tx,
  input: {
    productId: string;
    outletId: string;
    type: MovementType;
    quantity: Prisma.Decimal | string; // signed delta
    unitCost?: string | null;
    reason?: string | null;
    documentId?: string | null;
    purchaseBillId?: string | null;
    transferId?: string | null;
    userId?: string | null;
  },
) {
  const qty = new D(input.quantity);
  if (qty.isZero()) return null;
  // Upsert takes the row lock, so concurrent sales at one outlet serialise on its counter.
  const stock = await tx.outletStock.upsert({
    where: { outletId_productId: { outletId: input.outletId, productId: input.productId } },
    create: { outletId: input.outletId, productId: input.productId, quantity: qty },
    update: { quantity: { increment: qty } },
    select: { quantity: true },
  });
  await tx.product.update({ where: { id: input.productId }, data: { stockQuantity: { increment: qty } }, select: { id: true } });
  return tx.inventoryMovement.create({
    data: {
      productId: input.productId,
      outletId: input.outletId,
      type: input.type,
      quantity: qty,
      balanceAfter: stock.quantity,
      unitCost: input.unitCost ?? null,
      reason: input.reason ?? null,
      documentId: input.documentId ?? null,
      purchaseBillId: input.purchaseBillId ?? null,
      transferId: input.transferId ?? null,
      userId: input.userId ?? null,
    },
  });
}

/** Quantity on hand at one outlet (0 when it has never held the product). */
export async function outletQuantity(tx: Tx, outletId: string, productId: string) {
  const s = await tx.outletStock.findUnique({ where: { outletId_productId: { outletId, productId } }, select: { quantity: true } });
  return s?.quantity ?? new D(0);
}

/** Normalise a user-entered manual movement into a signed delta. */
export function signedQuantity(type: MovementType, quantity: string): Prisma.Decimal {
  const q = new D(quantity);
  switch (type) {
    case "PURCHASE":
    case "RETURN":
    case "OPENING":
      if (q.lte(0)) throw ApiError.badRequest("Quantity must be positive for purchases and returns");
      return q;
    case "DAMAGE":
    case "SALE":
    case "PURCHASE_RETURN":
      return q.abs().neg();
    case "ADJUSTMENT":
    case "MANUAL_CORRECTION":
      return q;
    case "TRANSFER_OUT":
    case "TRANSFER_IN":
      throw ApiError.badRequest("Transfers are made from Stock transfers, not as a manual movement");
  }
}

/**
 * Reconcile stock for an invoice with what has already been recorded for it.
 * Idempotent: computes desired quantity per product (0 when cancelled), compares
 * with the net SALE/RETURN movements already linked to the document, and writes
 * only the difference. Handles create, edit, cancel and un-cancel uniformly.
 */
export async function syncDocumentStock(tx: Tx, documentId: string, userId?: string | null) {
  const doc = await tx.document.findUnique({
    where: { id: documentId },
    select: { id: true, type: true, status: true, number: true, outletId: true, items: { select: { productId: true, quantity: true } } },
  });
  // Invoices take stock out from the moment they exist; an issued credit note brings returned goods back.
  if (!doc || (doc.type !== "INVOICE" && doc.type !== "CREDIT_NOTE")) return;
  const isReturn = doc.type === "CREDIT_NOTE";
  const active = doc.status !== "CANCELLED" && (!isReturn || doc.status !== "DRAFT");

  // Keyed by outlet and product: if a document moves to another outlet, stock goes back to the old one.
  const key = (outletId: string, productId: string) => `${outletId}|${productId}`;
  const desired = new Map<string, Prisma.Decimal>();
  if (active) {
    for (const it of doc.items) {
      if (!it.productId) continue;
      const k = key(doc.outletId, it.productId);
      desired.set(k, (desired.get(k) ?? new D(0)).plus(it.quantity));
    }
  }

  const recorded = await tx.inventoryMovement.groupBy({
    by: ["outletId", "productId"],
    where: { documentId, type: { in: ["SALE", "RETURN"] } },
    _sum: { quantity: true },
  });
  // Quantity already moved in this document's direction (out for invoices, in for credit notes).
  const moved = new Map(recorded.map((r) => [key(r.outletId, r.productId), isReturn ? (r._sum.quantity ?? new D(0)) : (r._sum.quantity ?? new D(0)).neg()]));

  const keys = new Set([...desired.keys(), ...moved.keys()]);
  if (!keys.size) return;
  const tracked = new Set(
    (await tx.product.findMany({ where: { id: { in: [...keys].map((k) => k.split("|")[1]!) }, trackStock: true }, select: { id: true } })).map((p) => p.id),
  );
  for (const k of keys) {
    const [outletId, productId] = k.split("|") as [string, string];
    if (!tracked.has(productId)) continue;
    const want = desired.get(k) ?? new D(0);
    const have = moved.get(k) ?? new D(0);
    const delta = want.minus(have);
    if (delta.isZero()) continue;
    const label = isReturn ? `Credit note ${doc.number}` : `Invoice ${doc.number}`;
    await recordMovement(tx, {
      productId,
      outletId,
      type: isReturn ? (delta.gt(0) ? "RETURN" : "SALE") : delta.gt(0) ? "SALE" : "RETURN",
      quantity: isReturn ? delta : delta.neg(),
      documentId,
      reason: delta.gt(0) ? label : `${label} ${doc.status === "CANCELLED" ? "cancelled" : "edited"}`,
      userId,
    });
  }
}

/**
 * Stock for a purchase bill or purchase debit note: goods in when a purchase is
 * posted, out when a debit note returns them. Idempotent, like invoices: compares
 * with movements already linked to the bill and writes only the difference.
 */
export async function syncBillStock(tx: Tx, billId: string, userId?: string | null) {
  const bill = await tx.purchaseBill.findUnique({
    where: { id: billId },
    select: { id: true, kind: true, status: true, number: true, outletId: true, items: { select: { productId: true, quantity: true, taxableAmount: true } } },
  });
  if (!bill || bill.kind === "EXPENSE") return;
  const outward = bill.kind === "DEBIT_NOTE";
  const live = bill.status !== "DRAFT" && bill.status !== "CANCELLED";
  const key = (outletId: string, productId: string) => `${outletId}|${productId}`;
  const desired = new Map<string, { qty: Prisma.Decimal; value: Prisma.Decimal }>();
  if (live) {
    for (const it of bill.items) {
      if (!it.productId) continue;
      const k = key(bill.outletId, it.productId);
      const cur = desired.get(k) ?? { qty: new D(0), value: new D(0) };
      desired.set(k, { qty: cur.qty.plus(it.quantity), value: cur.value.plus(it.taxableAmount) });
    }
  }
  const recorded = await tx.inventoryMovement.groupBy({
    by: ["outletId", "productId"],
    where: { purchaseBillId: billId },
    _sum: { quantity: true },
  });
  const moved = new Map(recorded.map((r) => [key(r.outletId, r.productId), outward ? (r._sum.quantity ?? new D(0)).neg() : (r._sum.quantity ?? new D(0))]));
  const keys = new Set([...desired.keys(), ...moved.keys()]);
  if (!keys.size) return;
  const tracked = new Set(
    (await tx.product.findMany({ where: { id: { in: [...keys].map((k) => k.split("|")[1]!) }, trackStock: true }, select: { id: true } })).map((p) => p.id),
  );
  for (const k of keys) {
    const [outletId, productId] = k.split("|") as [string, string];
    if (!tracked.has(productId)) continue;
    const want = desired.get(k);
    const delta = (want?.qty ?? new D(0)).minus(moved.get(k) ?? new D(0));
    if (delta.isZero()) continue;
    const unitCost = want && want.qty.gt(0) ? want.value.div(want.qty).toDecimalPlaces(2).toString() : null;
    await recordMovement(tx, {
      productId,
      outletId,
      type: outward ? "PURCHASE_RETURN" : "PURCHASE",
      quantity: outward ? delta.neg() : delta,
      unitCost,
      purchaseBillId: billId,
      reason: `${outward ? "Debit note" : "Purchase bill"} ${bill.number}${delta.lt(0) ? (bill.status === "CANCELLED" ? " cancelled" : " edited") : ""}`,
      userId,
    });
  }
}
