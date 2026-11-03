import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { accountingDate, billInput, billListQuery } from "@organo/shared";
import { z } from "zod";
import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { outletParamGuard, requestScope, resolveWriteOutlet, scopeWhere } from "../../lib/outlets";
import { activeEntryForSource, fromDbDate, toDbDate } from "../accounting/engine";
import { booksFrom, istDate } from "../accounting/posting";
import { approveBill, cancelBill, createBill, createDebitNote, deleteDraftBill, findDuplicateBills, getBill, updateBill, type FullBill } from "./bills.service";

export const purchasesRouter = Router();

const read = requirePermission("purchases:read");
const write = requirePermission("purchases:write");
const approve = requirePermission("purchases:approve");

purchasesRouter.param("id", outletParamGuard(async (id) => (await prisma.purchaseBill.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Bill"));

async function present(b: FullBill) {
  const [posting, start] = await Promise.all([activeEntryForSource(prisma, "purchaseBill", b.id), prisma.accountingSettings.findUnique({ where: { id: "default" } })]);
  const startDate = start?.booksFrom ? fromDbDate(start.booksFrom) : null;
  return {
    ...(serialize(b) as object),
    billDate: fromDbDate(b.billDate),
    dueDate: b.dueDate ? fromDbDate(b.dueDate) : null,
    recurNextDate: b.recurNextDate ? fromDbDate(b.recurNextDate) : null,
    debitNotes: b.debitNotes.map((d) => ({ ...(serialize(d) as object), billDate: fromDbDate(d.billDate) })),
    posting: posting ? { id: posting.id, number: posting.number } : null,
    beforeBooks: !!startDate && fromDbDate(b.billDate) < startDate,
    payments: b.allocations.map((a) => ({ id: a.payment.id, number: a.payment.number, amount: a.amount.toString(), method: a.payment.method, reference: a.payment.reference, paidAt: a.payment.paidAt.toISOString(), account: a.payment.account?.name ?? null })),
  };
}

purchasesRouter.get(
  "/",
  read,
  handler(async (req, res) => {
    const q = parse(billListQuery, req.query);
    const today = toDbDate(istDate(new Date()));
    const status: Prisma.PurchaseBillWhereInput =
      q.status === "UNPAID"
        ? { status: { in: ["POSTED", "PARTIALLY_PAID"] } }
        : q.status === "OVERDUE"
          ? { status: { in: ["POSTED", "PARTIALLY_PAID"] }, dueDate: { lt: today } }
          : q.status
            ? { status: q.status }
            : {};
    const where: Prisma.PurchaseBillWhereInput = {
      ...scopeWhere(requestScope(req)),
      ...status,
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.vendorId ? { vendorId: q.vendorId } : {}),
      ...(q.from || q.to ? { billDate: { ...(q.from ? { gte: toDbDate(q.from) } : {}), ...(q.to ? { lte: toDbDate(q.to) } : {}) } } : {}),
      ...(q.q
        ? {
            OR: [
              { number: { contains: q.q, mode: "insensitive" } },
              { vendorInvoiceNumber: { contains: q.q, mode: "insensitive" } },
              { vendor: { name: { contains: q.q, mode: "insensitive" } } },
              { notes: { contains: q.q, mode: "insensitive" } },
            ],
          }
        : {}),
    };
    const [rows, total, sums] = await Promise.all([
      prisma.purchaseBill.findMany({
        where,
        orderBy: [{ billDate: "desc" }, { createdAt: "desc" }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: {
          vendor: { select: { id: true, name: true } },
          outlet: { select: { id: true, name: true, code: true } },
          ocrDocument: { select: { id: true, status: true } },
          items: { take: 1, orderBy: { position: "asc" }, select: { name: true, account: { select: { name: true } } } },
          _count: { select: { items: true } },
        },
      }),
      prisma.purchaseBill.count({ where }),
      prisma.purchaseBill.aggregate({ where, _sum: { grandTotal: true, balanceDue: true } }),
    ]);
    ok(
      res,
      rows.map((b) => ({ ...(serialize(b) as object), billDate: fromDbDate(b.billDate), dueDate: b.dueDate ? fromDbDate(b.dueDate) : null })),
      { ...pageMeta(q.page, q.pageSize, total), sumTotal: sums._sum.grandTotal?.toString() ?? "0", sumBalance: sums._sum.balanceDue?.toString() ?? "0" },
    );
  }),
);

purchasesRouter.get(
  "/summary",
  read,
  handler(async (req, res) => {
    const today = toDbDate(istDate(new Date()));
    const week = new Date(today.getTime() + 7 * 86_400_000);
    const scope = requestScope(req);
    const open = { ...scopeWhere(scope), status: { in: ["POSTED", "PARTIALLY_PAID"] as Array<"POSTED" | "PARTIALLY_PAID"> }, kind: { not: "DEBIT_NOTE" as const } };
    const [drafts, unpaid, overdue, dueToday, dueWeek, review] = await Promise.all([
      prisma.purchaseBill.count({ where: { ...scopeWhere(scope), status: "DRAFT" } }),
      prisma.purchaseBill.aggregate({ where: open, _sum: { balanceDue: true }, _count: true }),
      prisma.purchaseBill.aggregate({ where: { ...open, dueDate: { lt: today } }, _sum: { balanceDue: true }, _count: true }),
      prisma.purchaseBill.aggregate({ where: { ...open, dueDate: today }, _sum: { balanceDue: true }, _count: true }),
      prisma.purchaseBill.aggregate({ where: { ...open, dueDate: { gte: today, lt: week } }, _sum: { balanceDue: true }, _count: true }),
      prisma.ocrDocument.count({ where: { status: { in: ["NEEDS_REVIEW", "EXTRACTED"] }, ...(scope ? { OR: [{ outletId: { in: scope } }, { outletId: null }] } : {}) } }),
    ]);
    const pick = (a: { _sum: { balanceDue: Prisma.Decimal | null }; _count: number }) => ({ amount: a._sum.balanceDue?.toString() ?? "0", count: a._count });
    ok(res, { drafts, needsReview: review, unpaid: pick(unpaid), overdue: pick(overdue), dueToday: pick(dueToday), dueThisWeek: pick(dueWeek) });
  }),
);

/** Check a bill against existing ones before saving (vendor + invoice no., date + total, file fingerprint). */
purchasesRouter.get(
  "/duplicates",
  read,
  handler(async (req, res) => {
    const q = parse(
      z.object({ vendorId: z.string().optional(), vendorInvoiceNumber: z.string().optional(), billDate: accountingDate.optional(), grandTotal: z.string().optional(), fileHash: z.string().optional(), excludeId: z.string().optional() }),
      req.query,
    );
    ok(res, await findDuplicateBills(prisma, q));
  }),
);

purchasesRouter.post(
  "/",
  write,
  handler(async (req, res) => {
    const input = parse(billInput, req.body);
    const outlet = await resolveWriteOutlet(req, input.outletId);
    const bill = await createBill({ ...input, outletId: outlet.id }, { userId: req.user?.id });
    created(res, await present(bill));
  }),
);

purchasesRouter.get(
  "/:id",
  read,
  handler(async (req, res) => {
    const b = await getBill(param(req, "id"));
    if (!b) throw ApiError.notFound("Bill");
    ok(res, await present(b));
  }),
);

purchasesRouter.put(
  "/:id",
  write,
  handler(async (req, res) => {
    const input = parse(billInput, req.body);
    ok(res, await present(await updateBill(param(req, "id"), input, req.user?.id)));
  }),
);

purchasesRouter.delete(
  "/:id",
  write,
  handler(async (req, res) => {
    await deleteDraftBill(param(req, "id"), req.user?.id);
    ok(res, { deleted: true });
  }),
);

/** Approve and post: the bill enters the books (payable, GST input, stock) and can be paid. */
purchasesRouter.post(
  "/:id/approve",
  approve,
  handler(async (req, res) => {
    const body = parse(z.object({ allowDuplicate: z.boolean().default(false), paymentMethod: z.string().nullish(), paymentReference: z.string().max(80).nullish() }), req.body ?? {});
    ok(res, await present(await approveBill(param(req, "id"), { userId: req.user?.id, ...body })));
  }),
);

purchasesRouter.post(
  "/:id/cancel",
  approve,
  handler(async (req, res) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(3, "Say why").max(300) }), req.body);
    ok(res, await present(await cancelBill(param(req, "id"), reason, req.user?.id)));
  }),
);

purchasesRouter.post(
  "/:id/debit-note",
  approve,
  handler(async (req, res) => {
    const input = parse(
      z.object({
        date: accountingDate,
        reason: z.string().trim().min(3, "Say why the goods are going back").max(300),
        lines: z.array(z.object({ itemId: z.string().min(1), quantity: z.string().regex(/^\d+(\.\d{1,3})?$/) })).min(1),
      }),
      req.body,
    );
    created(res, await present(await createDebitNote(param(req, "id"), input, req.user?.id)));
  }),
);

/** Books-start context the bill editor shows (before/after go-live). */
purchasesRouter.get(
  "/meta/books",
  read,
  handler(async (_req, res) => ok(res, { booksFrom: await booksFrom(prisma) })),
);
