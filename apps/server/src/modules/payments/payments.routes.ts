import { Router } from "express";
import type { Prisma as P } from "@prisma/client";
import { moneyListQuery, moneyMovementInput, paymentAllocationInput, paymentInput } from "@organo/shared";
import { z } from "zod";
import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { assertVisible, outletParamGuard, requestScope, resolveWriteOutlet, scopeWhere } from "../../lib/outlets";
import { activeEntryForSource, toDbDate } from "../accounting/engine";
import { allocatePayment, openItems, paymentInclude, recordInvoicePayment, recordMoney, voidPayment } from "./payments.service";

export const paymentsRouter = Router();

const write = requirePermission("payments:write");

paymentsRouter.param("id", outletParamGuard(async (id) => (await prisma.payment.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Payment"));
paymentsRouter.param("documentId", outletParamGuard(async (id) => (await prisma.document.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Invoice"));

/** Allocations may only touch invoices and bills of outlets the user can see. */
async function assertAllocationsVisible(req: Parameters<typeof assertVisible>[0], allocations: Array<{ documentId?: string | null; purchaseBillId?: string | null }>) {
  for (const a of allocations) {
    if (a.documentId) assertVisible(req, (await prisma.document.findUnique({ where: { id: a.documentId }, select: { outletId: true } }))?.outletId ?? "", "Invoice");
    if (a.purchaseBillId) assertVisible(req, (await prisma.purchaseBill.findUnique({ where: { id: a.purchaseBillId }, select: { outletId: true } }))?.outletId ?? "", "Bill");
  }
}

paymentsRouter.get(
  "/",
  handler(async (req, res) => {
    const q = parse(moneyListQuery, req.query);
    const where: P.PaymentWhereInput = {
      ...scopeWhere(requestScope(req)),
      voidedAt: null,
      ...(q.direction ? { direction: q.direction } : {}),
      ...(q.customerId ? { customerId: q.customerId } : {}),
      ...(q.vendorId ? { vendorId: q.vendorId } : {}),
      ...(q.accountId ? { accountId: q.accountId } : {}),
      ...(q.from || q.to
        ? { paidAt: { ...(q.from ? { gte: toDbDate(q.from) } : {}), ...(q.to ? { lt: new Date(toDbDate(q.to).getTime() + 86_400_000) } : {}) } }
        : {}),
    };
    const [total, rows, sum] = await Promise.all([
      prisma.payment.count({ where }),
      prisma.payment.findMany({ where, orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: paymentInclude }),
      prisma.payment.aggregate({ where, _sum: { amount: true } }),
    ]);
    ok(res, serialize(rows), { ...pageMeta(q.page, q.pageSize, total), sum: sum._sum.amount?.toString() ?? "0" });
  }),
);

paymentsRouter.get(
  "/open-items",
  handler(async (req, res) => {
    const q = parse(z.object({ customerId: z.string().optional(), vendorId: z.string().optional() }).refine((v) => !!v.customerId !== !!v.vendorId, "Choose a customer or a vendor"), req.query);
    ok(res, await openItems(q, requestScope(req)));
  }),
);

paymentsRouter.get(
  "/:id",
  handler(async (req, res) => {
    const p = await prisma.payment.findUnique({ where: { id: param(req, "id") }, include: paymentInclude });
    if (!p) throw ApiError.notFound("Payment");
    const posting = await activeEntryForSource(prisma, "payment", p.id);
    ok(res, { ...(serialize(p) as object), posting: posting ? { id: posting.id, number: posting.number } : null });
  }),
);

/** Receipt or payment, with optional allocations to invoices or bills. */
paymentsRouter.post(
  "/",
  write,
  handler(async (req, res) => {
    const input = parse(moneyMovementInput, req.body);
    if (input.vendorId && !(req.user?.permissions.includes("*") || req.user?.permissions.includes("purchases:write"))) {
      throw ApiError.forbidden("Paying vendors needs purchases permission");
    }
    await assertAllocationsVisible(req, input.allocations);
    // Explicit outlet, else the outlet selected in the app, else the first invoice's/bill's outlet.
    const first = input.allocations[0];
    const targetOutlet = first?.documentId
      ? (await prisma.document.findUnique({ where: { id: first.documentId }, select: { outletId: true } }))?.outletId
      : first?.purchaseBillId
        ? (await prisma.purchaseBill.findUnique({ where: { id: first.purchaseBillId }, select: { outletId: true } }))?.outletId
        : undefined;
    const outlet = await resolveWriteOutlet(req, input.outletId ?? (requestScope(req)?.length === 1 ? undefined : targetOutlet));
    created(res, serialize(await recordMoney({ ...input, outletId: outlet.id }, req.user?.id)));
  }),
);

/** Record a payment against one invoice (the invoice page's "Record payment"). */
paymentsRouter.post(
  "/documents/:documentId",
  write,
  handler(async (req, res) => {
    const data = parse(paymentInput.extend({ accountId: z.string().min(1).nullish() }), req.body);
    const p = await recordInvoicePayment(param(req, "documentId"), { ...data, paidAt: data.paidAt }, req.user?.id);
    created(res, serialize(p));
  }),
);

paymentsRouter.post(
  "/:id/allocate",
  write,
  handler(async (req, res) => {
    const { allocations } = parse(z.object({ allocations: z.array(paymentAllocationInput).min(1).max(100) }), req.body);
    await assertAllocationsVisible(req, allocations);
    ok(res, serialize(await allocatePayment(param(req, "id"), allocations, req.user?.id)));
  }),
);

paymentsRouter.post(
  "/:id/void",
  write,
  handler(async (req, res) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(1, "Give a reason").max(300) }), req.body);
    ok(res, serialize(await voidPayment(param(req, "id"), reason, req.user?.id)));
  }),
);
