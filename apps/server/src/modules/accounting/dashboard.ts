import { Prisma } from "@prisma/client";
import { D, dec } from "@organo/shared";
import { prisma } from "../../lib/prisma";
import { fromDbDate, toDbDate } from "./engine";
import { ISSUED_SQL, issuedDocuments, istDate } from "./posting";
import { scopeSql, type OutletScope } from "../../lib/outlets";
import { accountBalances } from "./queries";
import { ageing, profitAndLoss } from "./reports";

type Dec = InstanceType<typeof D>;
const f2 = (d: Dec) => d.toFixed(2);

/** Month starts ("2026-04-01") for the 12 months ending with `to`'s month. */
function months(to: string): string[] {
  const out: string[] = [];
  const d = new Date(`${to.slice(0, 7)}-01T00:00:00Z`);
  for (let i = 11; i >= 0; i--) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    out.push(m.toISOString().slice(0, 10));
  }
  return out;
}

/** Everything on the accounting dashboard, computed from posted entries and documents. */
export async function accountingDashboard(from: string, to: string, scope: OutletScope = null) {
  const inScope = scope ? { outletId: { in: scope } } : {};
  const [pl, balances, accounts, receivables, payables] = await Promise.all([
    profitAndLoss(from, to, scope),
    accountBalances({ asOf: to, scope }),
    prisma.account.findMany({ select: { id: true, name: true, kind: true, nature: true } }),
    ageing("receivables", to, scope),
    ageing("payables", to, scope),
  ]);
  const sumKind = (kind: string) =>
    accounts.filter((a) => a.kind === kind).reduce((s, a) => s.plus(balances.get(a.id)?.debit.minus(balances.get(a.id)!.credit) ?? new D(0)), new D(0));

  const monthList = months(to);
  const first = monthList[0]!;
  // Monthly revenue / expenses / money in / money out from journal lines (transfers between our own bank and cash excluded).
  const monthly = await prisma.$queryRaw<Array<{ m: Date; income: Prisma.Decimal | null; expense: Prisma.Decimal | null; cashin: Prisma.Decimal | null; cashout: Prisma.Decimal | null }>>`
    SELECT date_trunc('month', e."date")::date AS m,
      SUM(CASE WHEN a."nature" = 'INCOME' THEN l."credit" - l."debit" ELSE 0 END) AS income,
      SUM(CASE WHEN a."nature" = 'EXPENSE' THEN l."debit" - l."credit" ELSE 0 END) AS expense,
      SUM(CASE WHEN a."kind" IN ('BANK', 'CASH') AND EXISTS (
            SELECT 1 FROM "JournalLine" o JOIN "Account" oa ON oa."id" = o."accountId"
            WHERE o."entryId" = e."id" AND oa."kind" NOT IN ('BANK', 'CASH'))
          THEN l."debit" ELSE 0 END) AS cashin,
      SUM(CASE WHEN a."kind" IN ('BANK', 'CASH') AND EXISTS (
            SELECT 1 FROM "JournalLine" o JOIN "Account" oa ON oa."id" = o."accountId"
            WHERE o."entryId" = e."id" AND oa."kind" NOT IN ('BANK', 'CASH'))
          THEN l."credit" ELSE 0 END) AS cashout
    FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId" JOIN "Account" a ON a."id" = l."accountId"
    WHERE e."status" IN ('POSTED', 'REVERSED') AND ${scopeSql(scope, "e")} AND e."voucherType" <> 'OPENING' AND e."date" >= ${toDbDate(first)} AND e."date" <= ${toDbDate(to)}
    GROUP BY 1`;
  const byMonth = new Map(monthly.map((r) => [fromDbDate(r.m), r]));

  const [salesByMonth, purchasesByMonth] = await Promise.all([
    prisma.$queryRaw<Array<{ m: Date; total: Prisma.Decimal }>>`
      SELECT date_trunc('month', ("issueDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date AS m,
             SUM(CASE WHEN "type" = 'CREDIT_NOTE' THEN -"taxableTotal" ELSE "taxableTotal" END) AS total
      FROM "Document" d WHERE "type" IN ('INVOICE', 'DEBIT_NOTE', 'CREDIT_NOTE') AND ${ISSUED_SQL} AND ${scopeSql(scope, "d")} AND "issueDate" >= ${new Date(`${first}T00:00:00+05:30`)}
      GROUP BY 1`,
    prisma.$queryRaw<Array<{ m: Date; total: Prisma.Decimal }>>`
      SELECT date_trunc('month', "billDate")::date AS m,
             SUM(CASE WHEN "kind" = 'DEBIT_NOTE' THEN -"taxableTotal" ELSE "taxableTotal" END) AS total
      FROM "PurchaseBill" b WHERE "kind" IN ('PURCHASE', 'DEBIT_NOTE') AND "status" NOT IN ('DRAFT', 'CANCELLED') AND ${scopeSql(scope, "b")} AND "billDate" >= ${toDbDate(first)}
      GROUP BY 1`,
  ]);
  const salesMap = new Map(salesByMonth.map((r) => [fromDbDate(r.m), r.total.toString()]));
  const purchMap = new Map(purchasesByMonth.map((r) => [fromDbDate(r.m), r.total.toString()]));

  // Receivable / payable at each month end, from AR/AP balances.
  const arap = await prisma.$queryRaw<Array<{ m: Date; ar: Prisma.Decimal | null; ap: Prisma.Decimal | null }>>`
    SELECT ms.m,
      (SELECT SUM(l."debit" - l."credit") FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId" JOIN "Account" a ON a."id" = l."accountId"
        WHERE a."kind" = 'RECEIVABLE' AND e."status" IN ('POSTED','REVERSED') AND ${scopeSql(scope, "e")} AND e."date" < (ms.m + interval '1 month')) AS ar,
      (SELECT SUM(l."credit" - l."debit") FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId" JOIN "Account" a ON a."id" = l."accountId"
        WHERE a."kind" = 'PAYABLE' AND e."status" IN ('POSTED','REVERSED') AND ${scopeSql(scope, "e")} AND e."date" < (ms.m + interval '1 month')) AS ap
    FROM (SELECT generate_series(${toDbDate(first)}::date, ${toDbDate(monthList[11]!)}::date, interval '1 month')::date AS m) ms`;
  const arapMap = new Map(arap.map((r) => [fromDbDate(r.m), r]));

  const series = monthList.map((m) => {
    const r = byMonth.get(m);
    const x = arapMap.get(m);
    return {
      month: m,
      revenue: r?.income?.toString() ?? "0",
      expenses: r?.expense?.toString() ?? "0",
      moneyIn: r?.cashin?.toString() ?? "0",
      moneyOut: r?.cashout?.toString() ?? "0",
      sales: salesMap.get(m) ?? "0",
      purchases: purchMap.get(m) ?? "0",
      receivable: x?.ar?.toString() ?? "0",
      payable: x?.ap?.toString() ?? "0",
    };
  });

  // Expense breakdown for the period: the six biggest accounts plus the rest.
  const periodBal = await accountBalances({ from, asOf: to, scope });
  const expenseRows = accounts
    .filter((a) => a.nature === "EXPENSE")
    .map((a) => ({ name: a.name, amount: periodBal.get(a.id) ? periodBal.get(a.id)!.debit.minus(periodBal.get(a.id)!.credit) : new D(0) }))
    .filter((r) => r.amount.gt(0))
    .sort((a, b) => b.amount.comparedTo(a.amount));
  const top = expenseRows.slice(0, 6);
  const rest = expenseRows.slice(6).reduce((s, r) => s.plus(r.amount), new D(0));
  const expenseBreakdown = [...top.map((r) => ({ name: r.name, amount: f2(r.amount) })), ...(rest.gt(0) ? [{ name: "Everything else", amount: f2(rest) }] : [])];

  const [recent, topCustomers, topVendors, scans, pendingScans, salesTotal, purchasesTotal] = await Promise.all([
    prisma.journalEntry.findMany({
      where: { status: { in: ["POSTED", "REVERSED"] }, ...inScope },
      orderBy: [{ date: "desc" }, { postedAt: "desc" }],
      take: 8,
      select: { id: true, number: true, voucherType: true, date: true, narration: true, totalDebit: true, reversalOfId: true },
    }),
    prisma.$queryRaw<Array<{ id: string; name: string; total: Prisma.Decimal }>>`
      SELECT c."id", c."name", SUM(CASE WHEN d."type" = 'CREDIT_NOTE' THEN -d."grandTotal" ELSE d."grandTotal" END) AS total
      FROM "Document" d JOIN "Customer" c ON c."id" = d."customerId"
      WHERE d."type" IN ('INVOICE','DEBIT_NOTE','CREDIT_NOTE') AND (d."status" NOT IN ('DRAFT','CANCELLED') OR (d."status" = 'DRAFT' AND d."finalizedAt" IS NOT NULL))
        AND ${scopeSql(scope, "d")}
        AND d."issueDate" >= ${new Date(`${from}T00:00:00+05:30`)} AND d."issueDate" <= ${new Date(`${to}T23:59:59+05:30`)}
      GROUP BY c."id", c."name" ORDER BY total DESC LIMIT 5`,
    prisma.$queryRaw<Array<{ id: string; name: string; total: Prisma.Decimal }>>`
      SELECT v."id", v."name", SUM(CASE WHEN b."kind" = 'DEBIT_NOTE' THEN -b."grandTotal" ELSE b."grandTotal" END) AS total
      FROM "PurchaseBill" b JOIN "Vendor" v ON v."id" = b."vendorId"
      WHERE b."status" NOT IN ('DRAFT','CANCELLED') AND ${scopeSql(scope, "b")} AND b."billDate" BETWEEN ${toDbDate(from)} AND ${toDbDate(to)}
      GROUP BY v."id", v."name" ORDER BY total DESC LIMIT 5`,
    prisma.ocrDocument.findMany({ where: inScope, orderBy: { createdAt: "desc" }, take: 5, include: { purchaseBill: { select: { id: true, number: true, grandTotal: true, vendor: { select: { name: true } } } } } }),
    prisma.ocrDocument.count({ where: { ...inScope, status: { in: ["NEEDS_REVIEW", "EXTRACTED", "DUPLICATE"] } } }),
    prisma.document.aggregate({ where: { type: { in: ["INVOICE", "DEBIT_NOTE"] }, ...inScope, ...issuedDocuments(), issueDate: { gte: new Date(`${from}T00:00:00+05:30`), lte: new Date(`${to}T23:59:59+05:30`) } }, _sum: { grandTotal: true } }),
    prisma.purchaseBill.aggregate({ where: { kind: { in: ["PURCHASE", "EXPENSE"] }, ...inScope, status: { notIn: ["DRAFT", "CANCELLED"] }, billDate: { gte: toDbDate(from), lte: toDbDate(to) } }, _sum: { grandTotal: true } }),
  ]);

  const revenue = dec(pl.sales.total).plus(dec(pl.otherIncome.total));
  const expenses = dec(pl.costOfSales.total).plus(dec(pl.indirect.total));
  return {
    from,
    to,
    consolidated: !scope,
    today: istDate(new Date()),
    metrics: {
      revenue: f2(revenue),
      expenses: f2(expenses),
      grossProfit: pl.grossProfit,
      netProfit: pl.netProfit,
      receivable: receivables.totals.total,
      receivableOverdue: receivables.totals.overdue,
      payable: payables.totals.total,
      payableOverdue: payables.totals.overdue,
      cash: f2(sumKind("CASH")),
      bank: f2(sumKind("BANK")),
      sales: salesTotal._sum.grandTotal?.toString() ?? "0",
      purchases: purchasesTotal._sum.grandTotal?.toString() ?? "0",
      stockMissingCost: pl.costOfSales.stockMissingCost,
    },
    series,
    expenseBreakdown,
    recent: recent.map((e) => ({ ...e, date: fromDbDate(e.date), total: e.totalDebit.toString(), reversal: !!e.reversalOfId })),
    topCustomers: topCustomers.map((c) => ({ id: c.id, name: c.name, total: c.total.toString() })),
    topVendors: topVendors.map((v) => ({ id: v.id, name: v.name, total: v.total.toString() })),
    overdueReceivables: receivables.parties.filter((p) => dec(p.total).minus(dec(p.buckets.notDue)).gt(0)).slice(0, 6),
    overduePayables: payables.parties.filter((p) => dec(p.total).minus(dec(p.buckets.notDue)).gt(0)).slice(0, 6),
    scans: scans.map((s) => ({ id: s.id, fileName: s.fileName, status: s.status, createdAt: s.createdAt.toISOString(), bill: s.purchaseBill ? { id: s.purchaseBill.id, number: s.purchaseBill.number, total: s.purchaseBill.grandTotal.toString(), vendor: s.purchaseBill.vendor?.name ?? null } : null })),
    pendingScans,
  };
}
