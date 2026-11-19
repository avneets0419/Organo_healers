import { Prisma } from "@prisma/client";
import { D, dec, fyRange, fyStartYear, todayIST } from "@organo/shared";
import type { OutletScope } from "../../lib/outlets";
import { prisma } from "../../lib/prisma";
import { profitAndLoss } from "../accounting/reports";
import { stockValuation } from "../purchases/bills.service";

type Dec = InstanceType<typeof D>;
const f2 = (d: Dec) => d.toFixed(2);

function period(from?: string, to?: string) {
  const today = todayIST();
  return { from: from ?? fyRange(fyStartYear(today)).from, to: to ?? today };
}

/** Operating figures per outlet, from its own documents, bills, payments and stock. */
async function outletFigures(outletId: string, from: string, to: string) {
  const start = new Date(`${from}T00:00:00+05:30`);
  const end = new Date(`${to}T23:59:59+05:30`);
  const [sales, collected, purchases, expenses, receivable, cash, stock, transfersOut, transfersIn] = await Promise.all([
    prisma.$queryRaw<Array<{ total: Prisma.Decimal | null; n: bigint }>>`
      SELECT SUM(CASE WHEN d."type" = 'CREDIT_NOTE' THEN -d."grandTotal" ELSE d."grandTotal" END) AS total, COUNT(*) FILTER (WHERE d."type" = 'INVOICE') AS n
      FROM "Document" d
      WHERE d."outletId" = ${outletId} AND d."type" IN ('INVOICE', 'DEBIT_NOTE', 'CREDIT_NOTE')
        AND (d."status" NOT IN ('DRAFT', 'CANCELLED') OR (d."status" = 'DRAFT' AND d."finalizedAt" IS NOT NULL))
        AND d."issueDate" BETWEEN ${start} AND ${end}`,
    prisma.payment.aggregate({ where: { outletId, voidedAt: null, direction: "RECEIVED", paidAt: { gte: start, lte: end } }, _sum: { amount: true } }),
    prisma.purchaseBill.aggregate({ where: { outletId, kind: "PURCHASE", status: { notIn: ["DRAFT", "CANCELLED"] }, billDate: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) } }, _sum: { grandTotal: true } }),
    prisma.purchaseBill.aggregate({ where: { outletId, kind: "EXPENSE", status: { notIn: ["DRAFT", "CANCELLED"] }, billDate: { gte: new Date(`${from}T00:00:00Z`), lte: new Date(`${to}T00:00:00Z`) } }, _sum: { grandTotal: true } }),
    prisma.document.aggregate({ where: { outletId, type: { in: ["INVOICE", "DEBIT_NOTE"] }, status: { notIn: ["DRAFT", "CANCELLED", "PAID"] }, balanceDue: { gt: 0 } }, _sum: { balanceDue: true } }),
    // Cash position: the outlet's own tills and bank accounts, from the books.
    prisma.$queryRaw<Array<{ bal: Prisma.Decimal | null }>>`
      SELECT SUM(l."debit" - l."credit") AS bal FROM "JournalLine" l
      JOIN "JournalEntry" e ON e."id" = l."entryId" JOIN "Account" a ON a."id" = l."accountId"
      WHERE e."status" IN ('POSTED', 'REVERSED') AND a."outletId" = ${outletId} AND a."kind" IN ('CASH', 'BANK') AND e."date" <= ${new Date(`${to}T00:00:00Z`)}`,
    stockValuation(to, [outletId]),
    prisma.stockTransfer.count({ where: { fromOutletId: outletId, status: { in: ["PENDING", "APPROVED", "DISPATCHED"] } } }),
    prisma.stockTransfer.count({ where: { toOutletId: outletId, status: "DISPATCHED" } }),
  ]);
  return {
    sales: f2(dec(sales[0]?.total?.toString())),
    invoices: Number(sales[0]?.n ?? 0),
    collected: f2(dec(collected._sum.amount?.toString())),
    purchases: f2(dec(purchases._sum.grandTotal?.toString())),
    expenses: f2(dec(expenses._sum.grandTotal?.toString())),
    receivable: f2(dec(receivable._sum.balanceDue?.toString())),
    cash: f2(dec(cash[0]?.bal?.toString())),
    stockValue: stock.total,
    openTransfersOut: transfersOut,
    incomingTransfers: transfersIn,
  };
}

const KEYS = ["sales", "collected", "purchases", "expenses", "receivable", "cash", "stockValue"] as const;

export async function outletComparison(scope: OutletScope, from?: string, to?: string) {
  const p = period(from, to);
  const outlets = await prisma.outlet.findMany({ where: scope ? { id: { in: scope } } : {}, orderBy: [{ isActive: "desc" }, { createdAt: "asc" }], select: { id: true, name: true, code: true, isActive: true } });
  const rows = await Promise.all(outlets.map(async (o) => ({ outlet: o, ...(await outletFigures(o.id, p.from, p.to)) })));
  const totals = Object.fromEntries(KEYS.map((k) => [k, f2(rows.reduce((s, r) => s.plus(dec(r[k])), new D(0)))]));
  return { ...p, consolidated: !scope, rows, totals };
}

/**
 * The whole business. Outlet figures add up to the business figures for anything
 * that belongs to an outlet (every sale, bill and payment does); entries kept at
 * organisation level (customer/vendor opening balances, shared journals) appear
 * once, as their own line, so nothing is double counted.
 */
export async function consolidatedReport(from?: string, to?: string) {
  const p = period(from, to);
  const [comparison, business] = await Promise.all([outletComparison(null, p.from, p.to), profitAndLoss(p.from, p.to, null)]);
  const perOutlet = await Promise.all(
    comparison.rows.map(async (r) => {
      const pl = await profitAndLoss(p.from, p.to, [r.outlet.id]);
      return { outlet: r.outlet, sales: pl.sales.total, grossProfit: pl.grossProfit, netProfit: pl.netProfit };
    }),
  );
  const sumOutlets = (k: "sales" | "netProfit") => perOutlet.reduce((s, r) => s.plus(dec(r[k])), new D(0));
  const orgSales = dec(business.sales.total).minus(sumOutlets("sales"));
  const orgProfit = dec(business.netProfit).minus(sumOutlets("netProfit"));
  return {
    ...p,
    operations: comparison,
    profit: {
      outlets: perOutlet,
      // Entries kept at organisation level, plus stock in transit between outlets on the closing date.
      organisationLevel: { sales: f2(orgSales), netProfit: f2(orgProfit) },
      business: { sales: business.sales.total, grossProfit: business.grossProfit, netProfit: business.netProfit },
    },
  };
}
