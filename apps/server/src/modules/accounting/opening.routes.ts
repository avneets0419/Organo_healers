import { Router, type Request } from "express";
import { D, dec, money, openingBalancesInput } from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError, handler, ok, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { systemAccountId } from "./chart";
import { requirePermission } from "../../middleware/auth";
import { dayBefore, fromDbDate, toDbDate } from "./engine";
import { issuedDocuments, setOpeningBalance, type OpeningKind } from "./posting";

/**
 * Opening balances on the day before the books start. Each account, customer and
 * vendor has its own OPENING entry against Opening Balance Adjustment, so any one
 * can be corrected later (reversal + new entry) without touching the others.
 */
export const openingRouter = Router();

/** Opening balances are the whole business's: only people who see every outlet set them. */
function wholeBusiness(req: Request) {
  if (!req.user?.allOutlets) throw ApiError.forbidden("Opening balances are set for the whole business by an owner or accountant");
}

async function context() {
  const s = await prisma.accountingSettings.findUnique({ where: { id: "default" } });
  if (!s?.booksFrom) throw ApiError.conflict("Set the date the books start in Settings › Accounting first");
  const booksFrom = fromDbDate(s.booksFrom);
  return { booksFrom, openingDate: dayBefore(booksFrom) };
}

/** Active opening amount per subject key ("customer:<id>"), signed debit − credit. */
async function currentOpenings() {
  const entries = await prisma.journalEntry.findMany({
    where: { sourceType: "opening", status: "POSTED", reversalOfId: null },
    include: { lines: true },
  });
  const map = new Map<string, InstanceType<typeof D>>();
  for (const e of entries) {
    const [kind, id] = (e.sourceId ?? "").split(":");
    const stockId = kind === "stock" ? await systemAccountId("STOCK") : null;
    const line = e.lines.find((l) => (kind === "customer" ? l.customerId === id : kind === "vendor" ? l.vendorId === id : kind === "stock" ? l.accountId === stockId : l.accountId === id));
    if (line) map.set(e.sourceId!, dec(line.debit.toString()).minus(dec(line.credit.toString())));
  }
  return map;
}

/**
 * What each customer owed when the books started: invoices and sales debit notes
 * issued before that date, less credit notes and payments dated before it.
 */
async function suggestedCustomerOpenings(booksFrom: string) {
  const start = new Date(`${booksFrom}T00:00:00+05:30`);
  const docs = await prisma.document.findMany({
    where: { type: { in: ["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"] }, ...issuedDocuments(), issueDate: { lt: start } },
    select: { id: true, type: true, customerId: true, grandTotal: true },
  });
  const map = new Map<string, InstanceType<typeof D>>();
  const add = (c: string, v: InstanceType<typeof D>) => map.set(c, (map.get(c) ?? new D(0)).plus(v));
  for (const d of docs) add(d.customerId, d.type === "CREDIT_NOTE" ? dec(d.grandTotal.toString()).neg() : dec(d.grandTotal.toString()));
  const pays = await prisma.payment.findMany({ where: { voidedAt: null, customerId: { not: null }, paidAt: { lt: start } }, select: { customerId: true, direction: true, amount: true } });
  for (const p of pays) add(p.customerId!, p.direction === "RECEIVED" ? dec(p.amount.toString()).neg() : dec(p.amount.toString()));
  return map;
}

async function suggestedVendorOpenings(booksFrom: string) {
  const bills = await prisma.purchaseBill.findMany({
    where: { vendorId: { not: null }, status: { notIn: ["DRAFT", "CANCELLED"] }, billDate: { lt: toDbDate(booksFrom) } },
    select: { vendorId: true, kind: true, grandTotal: true },
  });
  const map = new Map<string, InstanceType<typeof D>>();
  const add = (v: string, x: InstanceType<typeof D>) => map.set(v, (map.get(v) ?? new D(0)).plus(x));
  for (const b of bills) add(b.vendorId!, b.kind === "DEBIT_NOTE" ? dec(b.grandTotal.toString()) : dec(b.grandTotal.toString()).neg());
  const pays = await prisma.payment.findMany({ where: { voidedAt: null, vendorId: { not: null }, paidAt: { lt: new Date(`${booksFrom}T00:00:00+05:30`) } }, select: { vendorId: true, direction: true, amount: true } });
  for (const p of pays) add(p.vendorId!, p.direction === "PAID" ? dec(p.amount.toString()) : dec(p.amount.toString()).neg());
  return map;
}

openingRouter.get(
  "/",
  requirePermission("accounting:read"),
  handler(async (req, res) => {
    wholeBusiness(req);
    const { booksFrom, openingDate } = await context();
    const [current, accounts, customers, vendors, custSuggest, vendSuggest, stock, outlets] = await Promise.all([
      currentOpenings(),
      // Stock is entered outlet by outlet below, not as one figure.
      prisma.account.findMany({
        where: { kind: { notIn: ["RECEIVABLE", "PAYABLE", "OPENING_BALANCE", "STOCK"] } },
        orderBy: { code: "asc" },
        include: { group: { select: { name: true } }, outlet: { select: { id: true, name: true, code: true } } },
      }),
      prisma.customer.findMany({ where: { archivedAt: null }, orderBy: { name: "asc" }, select: { id: true, name: true, companyName: true } }),
      prisma.vendor.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, gstin: true } }),
      suggestedCustomerOpenings(booksFrom),
      suggestedVendorOpenings(booksFrom),
      // Suggested opening stock per outlet: its quantity on hand × cost price.
      prisma.$queryRaw<Array<{ outletId: string; value: string | null }>>`
        SELECT s."outletId", SUM(GREATEST(s."quantity", 0) * COALESCE(p."costPrice", 0))::text AS value
        FROM "OutletStock" s JOIN "Product" p ON p.id = s."productId" WHERE p."trackStock" GROUP BY s."outletId"`,
      prisma.outlet.findMany({ orderBy: { createdAt: "asc" }, select: { id: true, name: true, code: true, isActive: true } }),
    ]);
    const amount = (k: string) => (current.get(k) ?? new D(0)).toFixed(2);
    let debit = new D(0);
    let credit = new D(0);
    for (const v of current.values()) {
      if (v.isPositive()) debit = debit.plus(v);
      else credit = credit.plus(v.abs());
    }
    ok(res, {
      booksFrom,
      openingDate,
      totals: { debit: debit.toFixed(2), credit: credit.toFixed(2), difference: debit.minus(credit).toFixed(2) },
      accounts: accounts.map((a) => ({
        id: a.id,
        code: a.code,
        name: a.name,
        group: a.group.name,
        nature: a.nature,
        kind: a.kind,
        active: a.active,
        outlet: a.outlet,
        amount: amount(`account:${a.id}`),
        suggested: null,
      })),
      stock: outlets.map((o) => ({
        ...o,
        amount: amount(`stock:${o.id}`),
        suggested: money(dec(stock.find((x) => x.outletId === o.id)?.value ?? "0")).toFixed(2),
      })),
      customers: customers.map((c) => ({ ...c, amount: amount(`customer:${c.id}`), suggested: custSuggest.get(c.id)?.toFixed(2) ?? null })),
      vendors: vendors.map((v) => ({ ...v, amount: amount(`vendor:${v.id}`), suggested: vendSuggest.get(v.id)?.toFixed(2) ?? null })),
    });
  }),
);

openingRouter.put(
  "/",
  requirePermission("accounting:post"),
  handler(async (req, res) => {
    wholeBusiness(req);
    const { items } = parse(openingBalancesInput, req.body);
    const { openingDate } = await context();
    const current = await currentOpenings();
    const changed = items.filter((i) => !money(dec(i.amount)).equals(current.get(`${i.kind}:${i.id}`) ?? new D(0)));
    await prisma.$transaction(
      async (tx) => {
        for (const i of changed) {
          if (i.kind === "account") {
            const a = await tx.account.findUnique({ where: { id: i.id } });
            if (!a) throw ApiError.badRequest("Account not found");
            if (a.kind === "RECEIVABLE" || a.kind === "PAYABLE") throw ApiError.badRequest(`Enter ${a.name} customer by customer or vendor by vendor`);
            if (a.kind === "OPENING_BALANCE") throw ApiError.badRequest("Opening Balance Adjustment is the balancing figure; it can't be set directly");
            if (a.kind === "STOCK") throw ApiError.badRequest("Enter opening stock outlet by outlet");
          }
          if (i.kind === "stock" && !(await tx.outlet.findUnique({ where: { id: i.id } }))) throw ApiError.badRequest("Outlet not found");
          await setOpeningBalance(tx, i.kind as OpeningKind, i.id, i.amount, openingDate, req.user?.id);
        }
        await audit(tx, { action: "opening.updated", entityType: "accountingSettings", entityId: "default", after: { changed: changed.map((c) => ({ ...c })) }, userId: req.user?.id });
      },
      { timeout: 60_000 },
    );
    ok(res, { changed: changed.length });
  }),
);
