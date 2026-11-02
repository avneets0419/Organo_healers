import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { D, normalizeIndianPhone, stateCodeFromGstin, vendorCategoryInput, vendorInput, vendorListQuery, vendorUpdateInput } from "@organo/shared";
import { z } from "zod";
import { audit } from "../../lib/audit";
import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { fromDbDate } from "../accounting/engine";
import { lastLedgerDate, partyBalances, partyOpening } from "../accounting/parties";
import { requestScope } from "../../lib/outlets";
import { istDate } from "../accounting/posting";

export const vendorsRouter = Router();

const read = requirePermission("vendors:read");
const write = requirePermission("vendors:write");

function clean(input: z.output<typeof vendorUpdateInput>) {
  const data: Record<string, unknown> = { ...input };
  if (input.phone !== undefined) data.phone = input.phone ? (normalizeIndianPhone(input.phone) ?? input.phone) : null;
  if (input.gstin && !input.stateCode) data.stateCode = stateCodeFromGstin(input.gstin);
  if (input.gstin && !input.pan) data.pan = input.gstin.slice(2, 12);
  return data;
}

// ─── Categories ──────────────────────────────────────────────────────────────

vendorsRouter.get(
  "/categories",
  read,
  handler(async (_req, res) => ok(res, await prisma.vendorCategory.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }], include: { _count: { select: { vendors: true } } } }))),
);
vendorsRouter.post(
  "/categories",
  write,
  handler(async (req, res) => {
    const { name } = parse(vendorCategoryInput, req.body);
    created(res, await prisma.vendorCategory.create({ data: { name, sortOrder: 99 } }));
  }),
);
vendorsRouter.patch(
  "/categories/:id",
  write,
  handler(async (req, res) => {
    const input = parse(vendorCategoryInput.partial().extend({ active: z.boolean().optional() }), req.body);
    ok(res, await prisma.vendorCategory.update({ where: { id: param(req, "id") }, data: input }));
  }),
);
vendorsRouter.delete(
  "/categories/:id",
  write,
  handler(async (req, res) => {
    const id = param(req, "id");
    if (await prisma.vendor.count({ where: { categoryId: id } })) throw ApiError.conflict("Move this category's vendors first, or deactivate it");
    await prisma.vendorCategory.delete({ where: { id } });
    ok(res, { deleted: true });
  }),
);

// ─── Vendors ─────────────────────────────────────────────────────────────────

vendorsRouter.get(
  "/",
  read,
  handler(async (req, res) => {
    const q = parse(vendorListQuery, req.query);
    const term = q.q?.trim();
    const where: Prisma.VendorWhereInput = {
      ...(q.active === "all" ? {} : { active: q.active === "true" }),
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(term
        ? {
            OR: [
              { name: { contains: term, mode: "insensitive" } },
              { legalName: { contains: term, mode: "insensitive" } },
              { gstin: { contains: term.toUpperCase() } },
              { phone: { contains: term.replace(/\D/g, "") || term } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.vendor.findMany({ where, orderBy: { name: "asc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { category: { select: { id: true, name: true } } } }),
      prisma.vendor.count({ where }),
    ]);
    const ids = rows.map((r) => r.id);
    const scope = requestScope(req);
    const [balances, overdue] = await Promise.all([
      partyBalances("vendor", ids, scope),
      prisma.purchaseBill.groupBy({
        by: ["vendorId"],
        where: { vendorId: { in: ids }, ...(scope ? { outletId: { in: scope } } : {}), status: { in: ["POSTED", "PARTIALLY_PAID"] }, dueDate: { lt: new Date(`${istDate(new Date())}T00:00:00Z`) } },
        _sum: { balanceDue: true },
      }),
    ]);
    const overdueMap = new Map(overdue.map((o) => [o.vendorId, o._sum.balanceDue?.toString() ?? "0"]));
    ok(
      res,
      rows.map((v) => ({
        ...(serialize(v) as object),
        // We owe the vendor what their payable account shows on the credit side.
        payable: (balances.get(v.id) ?? new D(0)).neg().toFixed(2),
        overdue: overdueMap.get(v.id) ?? "0",
      })),
      pageMeta(q.page, q.pageSize, total),
    );
  }),
);

vendorsRouter.get(
  "/lookup",
  read,
  handler(async (req, res) => {
    const { q } = parse(z.object({ q: z.string().trim().min(1).max(80) }), req.query);
    const rows = await prisma.vendor.findMany({
      where: { active: true, OR: [{ name: { contains: q, mode: "insensitive" } }, { gstin: { contains: q.toUpperCase() } }, { legalName: { contains: q, mode: "insensitive" } }] },
      orderBy: { name: "asc" },
      take: 10,
      select: { id: true, name: true, gstin: true, stateCode: true, phone: true, creditDays: true },
    });
    ok(res, rows);
  }),
);

vendorsRouter.post(
  "/",
  write,
  handler(async (req, res) => {
    const input = parse(vendorInput, req.body);
    if (input.gstin) {
      const dup = await prisma.vendor.findFirst({ where: { gstin: input.gstin } });
      if (dup) throw ApiError.conflict(`${dup.name} already has GSTIN ${input.gstin}`);
    }
    const v = await prisma.$transaction(async (tx) => {
      const vendor = await tx.vendor.create({ data: clean(input) as Prisma.VendorUncheckedCreateInput });
      await audit(tx, { action: "vendor.created", entityType: "vendor", entityId: vendor.id, after: { name: vendor.name, gstin: vendor.gstin }, userId: req.user?.id });
      return vendor;
    });
    created(res, serialize(v));
  }),
);

vendorsRouter.get(
  "/:id",
  read,
  handler(async (req, res) => {
    const id = param(req, "id");
    const v = await prisma.vendor.findUnique({ where: { id }, include: { category: true, contacts: { orderBy: { createdAt: "asc" } } } });
    if (!v) throw ApiError.notFound("Vendor");
    const today = new Date(`${istDate(new Date())}T00:00:00Z`);
    const scope = requestScope(req);
    const os = scope ? { outletId: { in: scope } } : {};
    const [balances, opening, purchases, paid, overdue, last, debitNotes] = await Promise.all([
      partyBalances("vendor", [id], scope),
      partyOpening("vendor", id, scope),
      prisma.purchaseBill.aggregate({ where: { vendorId: id, ...os, kind: { in: ["PURCHASE", "EXPENSE"] }, status: { notIn: ["DRAFT", "CANCELLED"] } }, _sum: { grandTotal: true }, _count: true }),
      prisma.payment.aggregate({ where: { vendorId: id, ...os, direction: "PAID", voidedAt: null }, _sum: { amount: true } }),
      prisma.purchaseBill.aggregate({ where: { vendorId: id, ...os, status: { in: ["POSTED", "PARTIALLY_PAID"] }, dueDate: { lt: today } }, _sum: { balanceDue: true } }),
      lastLedgerDate("vendor", id),
      prisma.purchaseBill.aggregate({ where: { vendorId: id, ...os, kind: "DEBIT_NOTE", status: { notIn: ["DRAFT", "CANCELLED"] } }, _sum: { grandTotal: true } }),
    ]);
    ok(res, {
      ...(serialize(v) as object),
      summary: {
        opening: opening.neg().toFixed(2), // shown as payable (credit) positive
        totalPurchases: purchases._sum.grandTotal?.toString() ?? "0",
        billCount: purchases._count,
        totalPaid: paid._sum.amount?.toString() ?? "0",
        debitNotes: debitNotes._sum.grandTotal?.toString() ?? "0",
        payable: (balances.get(id) ?? new D(0)).neg().toFixed(2),
        overdue: overdue._sum.balanceDue?.toString() ?? "0",
        lastTransaction: last,
      },
    });
  }),
);

vendorsRouter.patch(
  "/:id",
  write,
  handler(async (req, res) => {
    const id = param(req, "id");
    const input = parse(vendorUpdateInput, req.body);
    const v = await prisma.$transaction(async (tx) => {
      const before = await tx.vendor.findUnique({ where: { id } });
      if (!before) throw ApiError.notFound("Vendor");
      if (input.gstin && input.gstin !== before.gstin) {
        const dup = await tx.vendor.findFirst({ where: { gstin: input.gstin, id: { not: id } } });
        if (dup) throw ApiError.conflict(`${dup.name} already has GSTIN ${input.gstin}`);
      }
      const after = await tx.vendor.update({ where: { id }, data: clean(input) });
      await audit(tx, { action: "vendor.updated", entityType: "vendor", entityId: id, before: serialize(before) as Prisma.InputJsonValue, after: serialize(after) as Prisma.InputJsonValue, userId: req.user?.id });
      return after;
    });
    ok(res, serialize(v));
  }),
);

vendorsRouter.delete(
  "/:id",
  write,
  handler(async (req, res) => {
    const id = param(req, "id");
    const [bills, payments, lines] = await Promise.all([
      prisma.purchaseBill.count({ where: { vendorId: id } }),
      prisma.payment.count({ where: { vendorId: id } }),
      prisma.journalLine.count({ where: { vendorId: id } }),
    ]);
    if (bills || payments || lines) throw ApiError.conflict("This vendor has bills, payments or ledger entries. Deactivate it instead.");
    await prisma.$transaction(async (tx) => {
      const v = await tx.vendor.delete({ where: { id } });
      await audit(tx, { action: "vendor.deleted", entityType: "vendor", entityId: id, before: { name: v.name }, userId: req.user?.id });
    });
    ok(res, { deleted: true });
  }),
);

vendorsRouter.post(
  "/:id/contacts",
  write,
  handler(async (req, res) => {
    const input = parse(
      z.object({ name: z.string().trim().min(1).max(120), role: z.string().trim().max(80).nullish(), phone: z.string().trim().max(20).nullish(), email: z.string().trim().email().nullish().or(z.literal("")), isPrimary: z.boolean().default(false) }),
      req.body,
    );
    created(res, await prisma.vendorContact.create({ data: { vendorId: param(req, "id"), name: input.name, role: input.role ?? null, phone: input.phone ? (normalizeIndianPhone(input.phone) ?? input.phone) : null, email: input.email || null, isPrimary: input.isPrimary } }));
  }),
);

vendorsRouter.delete(
  "/:id/contacts/:contactId",
  write,
  handler(async (req, res) => {
    await prisma.vendorContact.delete({ where: { id: param(req, "contactId") } });
    ok(res, { deleted: true });
  }),
);

/** Bills and payments for the vendor's tabs (the ledger tab uses /accounting/ledger?vendorId=). */
vendorsRouter.get(
  "/:id/activity",
  read,
  handler(async (req, res) => {
    const id = param(req, "id");
    const scope = requestScope(req);
    const os = scope ? { outletId: { in: scope } } : {};
    const [bills, payments] = await Promise.all([
      prisma.purchaseBill.findMany({
        where: { vendorId: id, ...os },
        orderBy: { billDate: "desc" },
        take: 200,
        select: { id: true, number: true, kind: true, vendorInvoiceNumber: true, billDate: true, dueDate: true, status: true, grandTotal: true, balanceDue: true, outlet: { select: { id: true, name: true, code: true } } },
      }),
      prisma.payment.findMany({
        where: { vendorId: id, ...os },
        orderBy: { paidAt: "desc" },
        take: 200,
        include: { account: { select: { name: true } }, allocations: { include: { purchaseBill: { select: { id: true, number: true } } } } },
      }),
    ]);
    ok(res, {
      bills: bills.map((b) => ({ ...(serialize(b) as object), billDate: fromDbDate(b.billDate), dueDate: b.dueDate ? fromDbDate(b.dueDate) : null })),
      payments: serialize(payments),
    });
  }),
);

