import { Prisma, type AccountNature } from "@prisma/client";
import { D, dec, fyRange, fyStartYear, isInterState, money, stateCodeFromGstin } from "@organo/shared";
import { prisma } from "../../lib/prisma";
import { stockValuation } from "../purchases/bills.service";
import { systemAccountId } from "./chart";
import { dayBefore, fromDbDate, toDbDate } from "./engine";
import { businessStateCode, booksFrom, issuedDocuments, istDate } from "./posting";
import { scopeSql, type OutletScope } from "../../lib/outlets";
import { accountBalances } from "./queries";

type Dec = InstanceType<typeof D>;
const ZERO = () => new D(0);
const f2 = (d: Dec) => d.toFixed(2);

interface GroupNode {
  id: string;
  key: string | null;
  name: string;
  nature: AccountNature;
  parentId: string | null;
  sortOrder: number;
}

async function chart() {
  const [groups, accounts] = await Promise.all([prisma.accountGroup.findMany(), prisma.account.findMany({ orderBy: { code: "asc" } })]);
  const byId = new Map(groups.map((g) => [g.id, g as GroupNode]));
  /** Keys of a group and its ancestors, e.g. ["direct_expenses", "expenses"]. */
  const ancestry = (groupId: string) => {
    const keys: string[] = [];
    let g = byId.get(groupId);
    while (g) {
      if (g.key) keys.push(g.key);
      g = g.parentId ? byId.get(g.parentId) : undefined;
    }
    return keys;
  };
  const topGroup = (groupId: string) => {
    let g = byId.get(groupId)!;
    // The second level ("Current Assets", "Direct Expenses") is the section a statement shows.
    while (g.parentId && byId.get(g.parentId)?.parentId) g = byId.get(g.parentId)!;
    return g;
  };
  return { groups, accounts, ancestry, topGroup };
}

interface Section {
  key: string;
  label: string;
  rows: Array<{ id: string; code: string; name: string; amount: string }>;
  total: string;
}

function section(key: string, label: string, rows: Array<{ id: string; code: string; name: string; amount: Dec }>): Section {
  const kept = rows.filter((r) => !r.amount.isZero());
  return { key, label, rows: kept.map((r) => ({ ...r, amount: f2(r.amount) })), total: f2(kept.reduce((s, r) => s.plus(r.amount), ZERO())) };
}

/** Stock on hand at the start of a period: the opening entry on day one, the valuation after that. */
async function openingStockFor(from: string, scope: OutletScope) {
  const start = await booksFrom(prisma);
  if (!start || from <= start) {
    const bal = await accountBalances({ asOf: start ? dayBefore(start) : dayBefore(from), scope });
    const stock = bal.get(await systemAccountId("STOCK"));
    return stock ? stock.debit.minus(stock.credit) : ZERO();
  }
  return dec((await stockValuation(dayBefore(from), scope)).total);
}

const inScope = (scope: OutletScope) => (scope ? { outletId: { in: scope } } : {});

// ─── Profit and loss ─────────────────────────────────────────────────────────

export async function profitAndLoss(from: string, to: string, scope: OutletScope = null) {
  const { accounts, ancestry } = await chart();
  const bal = await accountBalances({ from, asOf: to, scope });
  const stockId = await systemAccountId("STOCK");
  const amount = (id: string, nature: AccountNature) => {
    const b = bal.get(id);
    if (!b) return ZERO();
    return nature === "INCOME" ? b.credit.minus(b.debit) : b.debit.minus(b.credit);
  };
  const pick = (nature: AccountNature, keys: string[]) =>
    accounts.filter((a) => a.nature === nature && a.id !== stockId && keys.some((k) => ancestry(a.groupId).includes(k))).map((a) => ({ id: a.id, code: a.code, name: a.name, amount: amount(a.id, nature) }));
  const pickRest = (nature: AccountNature, exclude: string[]) =>
    accounts.filter((a) => a.nature === nature && !exclude.some((k) => ancestry(a.groupId).includes(k))).map((a) => ({ id: a.id, code: a.code, name: a.name, amount: amount(a.id, nature) }));

  const sales = section("sales", "Sales", pick("INCOME", ["sales_accounts"]));
  const purchases = section("purchases", "Purchases", pick("EXPENSE", ["purchase_accounts"]));
  const direct = section("direct", "Direct expenses", pick("EXPENSE", ["direct_expenses"]));
  const otherIncome = section("otherIncome", "Other income", pickRest("INCOME", ["sales_accounts"]));
  const indirect = section("indirect", "Indirect expenses", pickRest("EXPENSE", ["purchase_accounts", "direct_expenses"]));

  // Periodic inventory: cost of goods sold = opening stock + purchases + direct costs − closing stock.
  const [openingStock, closing] = await Promise.all([openingStockFor(from, scope), stockValuation(to, scope)]);
  const closingStock = dec(closing.total);
  const cogs = openingStock.plus(dec(purchases.total)).plus(dec(direct.total)).minus(closingStock);
  const grossProfit = dec(sales.total).minus(cogs);
  const netProfit = grossProfit.plus(dec(otherIncome.total)).minus(dec(indirect.total));
  return {
    from,
    to,
    sales,
    costOfSales: { openingStock: f2(openingStock), purchases, direct, closingStock: f2(closingStock), stockMissingCost: closing.missingCost, total: f2(cogs) },
    grossProfit: f2(grossProfit),
    otherIncome,
    indirect,
    netProfit: f2(netProfit),
  };
}

// ─── Balance sheet ───────────────────────────────────────────────────────────

export async function balanceSheet(asOf: string, scope: OutletScope = null) {
  const { accounts, topGroup } = await chart();
  const bal = await accountBalances({ asOf, scope });
  const [stockId, arId, apId] = await Promise.all([systemAccountId("STOCK"), systemAccountId("AR"), systemAccountId("AP")]);
  const net = (id: string) => {
    const b = bal.get(id);
    return b ? b.debit.minus(b.credit) : ZERO();
  };

  // Party-level split: customers in credit are advances (a liability); vendors in debit are advances paid (an asset).
  const partyRows = await prisma.$queryRaw<Array<{ kind: string; pos: Prisma.Decimal | null; neg: Prisma.Decimal | null }>>`
    SELECT CASE WHEN x."accountId" = ${arId} THEN 'AR' ELSE 'AP' END AS kind,
           SUM(CASE WHEN x.bal > 0 THEN x.bal ELSE 0 END) AS pos,
           SUM(CASE WHEN x.bal < 0 THEN x.bal ELSE 0 END) AS neg
    FROM (
      SELECT l."accountId", COALESCE(l."customerId", l."vendorId") AS party, SUM(l."debit" - l."credit") AS bal
      FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId"
      WHERE e."status" IN ('POSTED', 'REVERSED') AND ${scopeSql(scope, "e")} AND e."date" <= ${toDbDate(asOf)} AND l."accountId" IN (${arId}, ${apId})
      GROUP BY l."accountId", COALESCE(l."customerId", l."vendorId")
    ) x GROUP BY 1`;
  const party = (k: string) => partyRows.find((r) => r.kind === k);
  const receivables = dec(party("AR")?.pos?.toString());
  const customerAdvances = dec(party("AR")?.neg?.toString()).abs();
  const payables = dec(party("AP")?.neg?.toString()).abs();
  const vendorAdvances = dec(party("AP")?.pos?.toString());

  const closing = await stockValuation(asOf, scope);
  const closingStock = dec(closing.total);
  const stockInBooks = net(stockId);

  // Profit to date: income − expenses in the books, adjusted from book stock to closing stock.
  let incomeMinusExpense = ZERO();
  for (const a of accounts) if (a.nature === "INCOME" || a.nature === "EXPENSE") incomeMinusExpense = incomeMinusExpense.minus(net(a.id));
  const profitToDate = incomeMinusExpense.plus(closingStock).minus(stockInBooks);
  const fyStart = fyRange(fyStartYear(asOf)).from;
  const start = await booksFrom(prisma);
  const thisYear = start && fyStart < start ? profitToDate : dec((await profitAndLoss(start && start > fyStart ? start : fyStart, asOf, scope)).netProfit);
  const earlier = profitToDate.minus(thisYear);

  const groupRows = (nature: AccountNature, sign: 1 | -1) => {
    const map = new Map<string, { label: string; rows: Array<{ id: string; code: string; name: string; amount: Dec }> }>();
    for (const a of accounts) {
      if (a.nature !== nature || a.id === arId || a.id === apId) continue;
      const amount = a.id === stockId ? closingStock : net(a.id).times(sign);
      if (amount.isZero()) continue;
      const g = topGroup(a.groupId);
      const entry = map.get(g.id) ?? { label: g.name, rows: [] };
      entry.rows.push({ id: a.id, code: a.code, name: a.id === stockId ? "Closing stock" : a.name, amount });
      map.set(g.id, entry);
    }
    return [...map.entries()].map(([key, v]) => section(key, v.label, v.rows));
  };

  const assets = groupRows("ASSET", 1);
  const partyAssets = section("debtors", "Receivables", [
    { id: "receivables", code: "", name: "Customers (sundry debtors)", amount: receivables },
    { id: "vendorAdvances", code: "", name: "Advances paid to vendors", amount: vendorAdvances },
  ]);
  const liabilities = groupRows("LIABILITY", -1);
  const partyLiabilities = section("creditors", "Payables", [
    { id: "payables", code: "", name: "Vendors (sundry creditors)", amount: payables },
    { id: "customerAdvances", code: "", name: "Advances from customers", amount: customerAdvances },
  ]);
  const equity = groupRows("EQUITY", -1);
  const profitSection = section("profit", "Profit & loss", [
    { id: "pl_earlier", code: "", name: "Earlier periods", amount: earlier },
    { id: "pl_year", code: "", name: "This financial year", amount: thisYear },
  ]);

  const sumSections = (xs: Section[]) => xs.reduce((s, x) => s.plus(dec(x.total)), ZERO());
  const totalAssets = sumSections([...assets, partyAssets]);
  const totalLiabilities = sumSections([...liabilities, partyLiabilities, ...equity, profitSection]);
  return {
    asOf,
    assets: [...assets, partyAssets].filter((s) => s.rows.length),
    liabilities: [...liabilities, partyLiabilities].filter((s) => s.rows.length),
    equity: [...equity, profitSection].filter((s) => s.rows.length),
    totalAssets: f2(totalAssets),
    totalLiabilitiesAndEquity: f2(totalLiabilities),
    balanced: totalAssets.equals(totalLiabilities),
    stockMissingCost: closing.missingCost,
  };
}

// ─── Cash flow (direct method) ───────────────────────────────────────────────

export async function cashFlow(from: string, to: string, scope: OutletScope = null) {
  const { accounts, ancestry } = await chart();
  const moneyIds = accounts.filter((a) => a.kind === "BANK" || a.kind === "CASH").map((a) => a.id);
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const classify = (accountId: string): "operating" | "investing" | "financing" => {
    const a = byId.get(accountId)!;
    const keys = ancestry(a.groupId);
    if (keys.includes("fixed_assets")) return "investing";
    if (a.nature === "EQUITY" || keys.includes("loans")) return "financing";
    return "operating";
  };
  const entries = await prisma.journalEntry.findMany({
    where: { status: { in: ["POSTED", "REVERSED"] }, ...inScope(scope), date: { gte: toDbDate(from), lte: toDbDate(to) }, lines: { some: { accountId: { in: moneyIds } } } },
    include: { lines: true },
  });
  const buckets = { operating: new Map<string, Dec>(), investing: new Map<string, Dec>(), financing: new Map<string, Dec>() };
  for (const e of entries) {
    const moneyNet = e.lines.filter((l) => moneyIds.includes(l.accountId)).reduce((s, l) => s.plus(dec(l.debit.toString())).minus(dec(l.credit.toString())), ZERO());
    const others = e.lines.filter((l) => !moneyIds.includes(l.accountId));
    if (moneyNet.isZero() || !others.length) continue; // contra between bank and cash
    const weight = others.reduce((s, l) => s.plus(dec(l.debit.toString())).plus(dec(l.credit.toString())), ZERO());
    let allocated = ZERO();
    others.forEach((l, i) => {
      const share = i === others.length - 1 ? moneyNet.minus(allocated) : money(moneyNet.times(dec(l.debit.toString()).plus(dec(l.credit.toString()))).div(weight));
      allocated = allocated.plus(share);
      const kind = classify(l.accountId);
      const label = byId.get(l.accountId)!.name;
      buckets[kind].set(label, (buckets[kind].get(label) ?? ZERO()).plus(share));
    });
  }
  const opening = await accountBalances({ asOf: dayBefore(from), scope });
  const closing = await accountBalances({ asOf: to, scope });
  const sumMoney = (m: Awaited<ReturnType<typeof accountBalances>>) => moneyIds.reduce((s, id) => s.plus(m.get(id)?.debit.minus(m.get(id)!.credit) ?? ZERO()), ZERO());
  const toSection = (k: keyof typeof buckets, label: string) => {
    const rows = [...buckets[k].entries()].filter(([, v]) => !v.isZero()).sort((a, b) => b[1].abs().comparedTo(a[1].abs()));
    return { key: k, label, rows: rows.map(([name, v]) => ({ name, amount: f2(v) })), total: f2(rows.reduce((s, [, v]) => s.plus(v), ZERO())) };
  };
  const sections = [toSection("operating", "Operating activities"), toSection("investing", "Investing activities"), toSection("financing", "Financing activities")];
  const openingCash = sumMoney(opening);
  const closingCash = sumMoney(closing);
  const netChange = sections.reduce((s, x) => s.plus(dec(x.total)), ZERO());
  return { from, to, openingCash: f2(openingCash), sections, netChange: f2(netChange), closingCash: f2(closingCash), reconciles: openingCash.plus(netChange).equals(closingCash) };
}

// ─── Day book ────────────────────────────────────────────────────────────────

export async function dayBook(from: string, to: string, scope: OutletScope = null) {
  const entries = await prisma.journalEntry.findMany({
    where: { status: { in: ["POSTED", "REVERSED"] }, ...inScope(scope), date: { gte: toDbDate(from), lte: toDbDate(to) } },
    orderBy: [{ date: "asc" }, { postedAt: "asc" }],
    take: 2000,
    include: { lines: { orderBy: { position: "asc" }, include: { account: { select: { name: true } }, customer: { select: { name: true } }, vendor: { select: { name: true } } } } },
  });
  return {
    from,
    to,
    entries: entries.map((e) => ({
      id: e.id,
      number: e.number,
      date: fromDbDate(e.date),
      voucherType: e.voucherType,
      status: e.status,
      narration: e.narration,
      total: e.totalDebit.toString(),
      lines: e.lines.map((l) => ({ account: l.account.name, party: l.customer?.name ?? l.vendor?.name ?? null, debit: l.debit.toString(), credit: l.credit.toString() })),
    })),
  };
}

// ─── Registers ───────────────────────────────────────────────────────────────

export async function salesRegister(from: string, to: string, scope: OutletScope = null) {
  const docs = await prisma.document.findMany({
    where: { type: { in: ["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"] }, ...inScope(scope), ...issuedDocuments(), issueDate: { gte: new Date(`${from}T00:00:00+05:30`), lte: new Date(`${to}T23:59:59+05:30`) } },
    orderBy: { issueDate: "asc" },
    include: { customer: { select: { name: true, gstin: true } }, outlet: { select: { name: true, code: true } } },
  });
  const sign = (t: string) => (t === "CREDIT_NOTE" ? -1 : 1);
  const rows = docs.map((d) => ({
    id: d.id,
    date: istDate(d.issueDate),
    number: d.number,
    type: d.type,
    party: d.customer.name,
    outlet: d.outlet.name,
    gstin: d.customer.gstin,
    placeOfSupply: d.placeOfSupply,
    taxable: f2(dec(d.taxableTotal.toString()).times(sign(d.type))),
    cgst: f2(dec(d.cgstTotal.toString()).times(sign(d.type))),
    sgst: f2(dec(d.sgstTotal.toString()).times(sign(d.type))),
    igst: f2(dec(d.igstTotal.toString()).times(sign(d.type))),
    total: f2(dec(d.grandTotal.toString()).times(sign(d.type))),
    balance: d.balanceDue.toString(),
  }));
  return { from, to, rows, totals: totalsOf(rows, ["taxable", "cgst", "sgst", "igst", "total"]) };
}

export async function billRegister(from: string, to: string, kinds: Array<"PURCHASE" | "EXPENSE" | "DEBIT_NOTE">, scope: OutletScope = null) {
  const bills = await prisma.purchaseBill.findMany({
    where: { kind: { in: kinds }, ...inScope(scope), status: { notIn: ["DRAFT", "CANCELLED"] }, billDate: { gte: toDbDate(from), lte: toDbDate(to) } },
    orderBy: { billDate: "asc" },
    include: { vendor: { select: { name: true, gstin: true } }, outlet: { select: { name: true } }, items: { take: 1, include: { account: { select: { name: true } } } } },
  });
  const rows = bills.map((b) => {
    const k = b.kind === "DEBIT_NOTE" ? -1 : 1;
    return {
      id: b.id,
      date: fromDbDate(b.billDate),
      number: b.number,
      vendorInvoiceNumber: b.vendorInvoiceNumber,
      type: b.kind,
      party: b.vendor?.name ?? "(no vendor)",
      outlet: b.outlet.name,
      gstin: b.vendor?.gstin ?? null,
      category: b.items[0]?.account?.name ?? null,
      taxable: f2(dec(b.taxableTotal.toString()).times(k)),
      cgst: f2(dec(b.cgstTotal.toString()).times(k)),
      sgst: f2(dec(b.sgstTotal.toString()).times(k)),
      igst: f2(dec(b.igstTotal.toString()).times(k)),
      total: f2(dec(b.grandTotal.toString()).times(k)),
      balance: b.balanceDue.toString(),
    };
  });
  return { from, to, rows, totals: totalsOf(rows, ["taxable", "cgst", "sgst", "igst", "total"]) };
}

function totalsOf<T extends Record<string, unknown>>(rows: T[], keys: string[]) {
  return Object.fromEntries(keys.map((k) => [k, f2(rows.reduce((s, r) => s.plus(dec(String(r[k] ?? "0"))), ZERO()))]));
}

// ─── Ageing ──────────────────────────────────────────────────────────────────

const BUCKETS = ["notDue", "d0_30", "d31_60", "d61_90", "d90plus"] as const;
type Bucket = (typeof BUCKETS)[number];
function bucketFor(dueDate: string | null, asOf: string): Bucket {
  if (!dueDate || dueDate >= asOf) return "notDue";
  const days = Math.round((toDbDate(asOf).getTime() - toDbDate(dueDate).getTime()) / 86_400_000);
  return days <= 30 ? "d0_30" : days <= 60 ? "d31_60" : days <= 90 ? "d61_90" : "d90plus";
}

export async function ageing(kind: "receivables" | "payables", asOf: string, scope: OutletScope = null) {
  const items =
    kind === "receivables"
      ? (
          await prisma.document.findMany({
            where: { type: { in: ["INVOICE", "DEBIT_NOTE"] }, ...inScope(scope), ...issuedDocuments(["PAID"]), balanceDue: { gt: 0 }, issueDate: { lte: new Date(`${asOf}T23:59:59+05:30`) } },
            include: { customer: { select: { id: true, name: true, phone: true } } },
          })
        ).map((d) => ({ id: d.id, number: d.number, partyId: d.customer.id, party: d.customer.name, phone: d.customer.phone, date: istDate(d.issueDate), dueDate: d.dueDate ? istDate(d.dueDate) : null, balance: dec(d.balanceDue.toString()) }))
      : (
          await prisma.purchaseBill.findMany({
            where: { kind: { not: "DEBIT_NOTE" }, ...inScope(scope), status: { in: ["POSTED", "PARTIALLY_PAID"] }, balanceDue: { gt: 0 }, billDate: { lte: toDbDate(asOf) }, vendorId: { not: null } },
            include: { vendor: { select: { id: true, name: true, phone: true } } },
          })
        ).map((b) => ({ id: b.id, number: b.vendorInvoiceNumber ? `${b.number} · ${b.vendorInvoiceNumber}` : b.number, partyId: b.vendor!.id, party: b.vendor!.name, phone: b.vendor!.phone, date: fromDbDate(b.billDate), dueDate: b.dueDate ? fromDbDate(b.dueDate) : null, balance: dec(b.balanceDue.toString()) }));
  const parties = new Map<string, { id: string; name: string; phone: string | null; buckets: Record<Bucket, Dec>; total: Dec; documents: Array<{ id: string; number: string; date: string; dueDate: string | null; balance: string; bucket: Bucket }> }>();
  const totals = Object.fromEntries(BUCKETS.map((b) => [b, ZERO()])) as Record<Bucket, Dec>;
  for (const it of items) {
    const b = bucketFor(it.dueDate, asOf);
    const p = parties.get(it.partyId) ?? { id: it.partyId, name: it.party, phone: it.phone, buckets: Object.fromEntries(BUCKETS.map((x) => [x, ZERO()])) as Record<Bucket, Dec>, total: ZERO(), documents: [] };
    p.buckets[b] = p.buckets[b].plus(it.balance);
    p.total = p.total.plus(it.balance);
    p.documents.push({ id: it.id, number: it.number, date: it.date, dueDate: it.dueDate, balance: f2(it.balance), bucket: b });
    totals[b] = totals[b].plus(it.balance);
    parties.set(it.partyId, p);
  }
  const today = istDate(new Date());
  const weekEnd = fromDbDate(new Date(toDbDate(today).getTime() + 7 * 86_400_000));
  const dueToday = items.filter((i) => i.dueDate === today).reduce((s, i) => s.plus(i.balance), ZERO());
  const dueWeek = items.filter((i) => i.dueDate && i.dueDate >= today && i.dueDate < weekEnd).reduce((s, i) => s.plus(i.balance), ZERO());
  return {
    kind,
    asOf,
    parties: [...parties.values()]
      .sort((a, b) => b.total.comparedTo(a.total))
      .map((p) => ({ ...p, total: f2(p.total), buckets: Object.fromEntries(BUCKETS.map((b) => [b, f2(p.buckets[b])])) })),
    totals: { ...Object.fromEntries(BUCKETS.map((b) => [b, f2(totals[b])])), total: f2(BUCKETS.reduce((s, b) => s.plus(totals[b]), ZERO())), overdue: f2(totals.d0_30.plus(totals.d31_60).plus(totals.d61_90).plus(totals.d90plus)), dueToday: f2(dueToday), dueThisWeek: f2(dueWeek) },
  };
}

// ─── GST ─────────────────────────────────────────────────────────────────────

/**
 * GST is filed once for the GSTIN, so the return-ready figures are for the whole
 * business. An outlet view shows that outlet's share (useful, not a return).
 */
export async function gstSummary(from: string, to: string, scope: OutletScope = null) {
  const ourState = await businessStateCode(prisma);
  const docs = await prisma.document.findMany({
    where: { type: { in: ["INVOICE", "DEBIT_NOTE", "CREDIT_NOTE"] }, ...inScope(scope), ...issuedDocuments(), issueDate: { gte: new Date(`${from}T00:00:00+05:30`), lte: new Date(`${to}T23:59:59+05:30`) } },
    include: { items: { include: { product: { select: { hsnCode: true } } } }, customer: { select: { gstin: true, stateCode: true } } },
  });
  const settings = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { pricesIncludeTax: true } });
  type Row = { rate: string; taxable: Dec; cgst: Dec; sgst: Dec; igst: Dec };
  const out = new Map<string, Row>();
  const hsn = new Map<string, { hsn: string; quantity: Dec; taxable: Dec; tax: Dec }>();
  let b2b = ZERO();
  let b2c = ZERO();
  const addRate = (map: Map<string, Row>, rate: string, taxable: Dec, cgst: Dec, sgst: Dec, igst: Dec) => {
    const r = map.get(rate) ?? { rate, taxable: ZERO(), cgst: ZERO(), sgst: ZERO(), igst: ZERO() };
    r.taxable = r.taxable.plus(taxable);
    r.cgst = r.cgst.plus(cgst);
    r.sgst = r.sgst.plus(sgst);
    r.igst = r.igst.plus(igst);
    map.set(rate, r);
  };
  for (const d of docs) {
    const k = d.type === "CREDIT_NOTE" ? -1 : 1;
    const theirs = d.customer.stateCode ?? stateCodeFromGstin(d.customer.gstin);
    const inter = isInterState(ourState, d.placeOfSupply ?? theirs);
    const itemsTaxable = d.items.reduce((s, i) => s.plus(dec(i.taxableAmount.toString())), ZERO());
    const docTaxable = settings?.pricesIncludeTax ? dec(d.taxableTotal.toString()).minus(dec(d.taxTotal.toString())) : dec(d.taxableTotal.toString());
    const factor = itemsTaxable.gt(0) ? docTaxable.div(itemsTaxable) : new D(1);
    const docTax = dec(d.taxTotal.toString());
    let taxLeft = docTax;
    d.items.forEach((i, idx) => {
      const taxable = money(dec(i.taxableAmount.toString()).times(factor));
      // Allocate the document's GST by rate; the last line takes any rounding paisa.
      const tax = idx === d.items.length - 1 ? taxLeft : money(taxable.times(dec(i.taxRate.toString())).div(100));
      taxLeft = taxLeft.minus(tax);
      const cg = inter ? ZERO() : tax.div(2).toDecimalPlaces(2, D.ROUND_DOWN);
      const sg = inter ? ZERO() : tax.minus(cg);
      const ig = inter ? tax : ZERO();
      addRate(out, dec(i.taxRate.toString()).toString(), taxable.times(k), cg.times(k), sg.times(k), ig.times(k));
      const code = i.hsnCode ?? i.product?.hsnCode ?? (i.attributes as { hsnCode?: string } | null)?.hsnCode ?? "Not set";
      const h = hsn.get(code) ?? { hsn: code, quantity: ZERO(), taxable: ZERO(), tax: ZERO() };
      h.quantity = h.quantity.plus(dec(i.quantity.toString()).times(k));
      h.taxable = h.taxable.plus(taxable.times(k));
      h.tax = h.tax.plus(tax.times(k));
      hsn.set(code, h);
    });
    if (d.customer.gstin) b2b = b2b.plus(docTaxable.times(k));
    else b2c = b2c.plus(docTaxable.times(k));
  }

  const bills = await prisma.purchaseBill.findMany({
    where: { kind: { in: ["PURCHASE", "EXPENSE", "DEBIT_NOTE"] }, ...inScope(scope), status: { notIn: ["DRAFT", "CANCELLED"] }, billDate: { gte: toDbDate(from), lte: toDbDate(to) } },
    include: { items: true },
  });
  const input = new Map<string, Row>();
  let rcm = ZERO();
  for (const b of bills) {
    const k = b.kind === "DEBIT_NOTE" ? -1 : 1;
    for (const i of b.items) addRate(input, dec(i.gstRate.toString()).toString(), dec(i.taxableAmount.toString()).times(k), dec(i.cgst.toString()).times(k), dec(i.sgst.toString()).times(k), dec(i.igst.toString()).times(k));
    if (b.reverseCharge) rcm = rcm.plus(dec(b.cgstTotal.toString()).plus(dec(b.sgstTotal.toString())).plus(dec(b.igstTotal.toString())).times(k));
  }

  const ser = (m: Map<string, Row>) => [...m.values()].sort((a, b) => Number(a.rate) - Number(b.rate)).map((r) => ({ rate: r.rate, taxable: f2(r.taxable), cgst: f2(r.cgst), sgst: f2(r.sgst), igst: f2(r.igst), tax: f2(r.cgst.plus(r.sgst).plus(r.igst)) }));
  const tot = (m: Map<string, Row>) => [...m.values()].reduce((s, r) => ({ taxable: s.taxable.plus(r.taxable), cgst: s.cgst.plus(r.cgst), sgst: s.sgst.plus(r.sgst), igst: s.igst.plus(r.igst) }), { taxable: ZERO(), cgst: ZERO(), sgst: ZERO(), igst: ZERO() });
  const o = tot(out);
  const i = tot(input);

  // Ledger cross-check: GST accounts' movement in the books over the same period.
  const bal = await accountBalances({ from, asOf: to, scope });
  const ledger = async (key: string, credit: boolean) => {
    const b = bal.get(await systemAccountId(key));
    return b ? (credit ? b.credit.minus(b.debit) : b.debit.minus(b.credit)) : ZERO();
  };
  const ledgerOutput = (await ledger("OUTPUT_CGST", true)).plus(await ledger("OUTPUT_SGST", true)).plus(await ledger("OUTPUT_IGST", true));
  const ledgerInput = (await ledger("INPUT_CGST", false)).plus(await ledger("INPUT_SGST", false)).plus(await ledger("INPUT_IGST", false));
  const outputTax = o.cgst.plus(o.sgst).plus(o.igst);
  const inputTax = i.cgst.plus(i.sgst).plus(i.igst);
  const start = await booksFrom(prisma);

  return {
    from,
    to,
    note: scope
      ? "One outlet's share only. GST returns are filed once for the business's GSTIN: use All outlets for return figures."
      : "For preparing GST returns. Check against the GST portal before filing; this report doesn't file anything.",
    consolidated: !scope,
    output: { rows: ser(out), taxable: f2(o.taxable), cgst: f2(o.cgst), sgst: f2(o.sgst), igst: f2(o.igst), tax: f2(outputTax), b2bTaxable: f2(b2b), b2cTaxable: f2(b2c) },
    input: { rows: ser(input), taxable: f2(i.taxable), cgst: f2(i.cgst), sgst: f2(i.sgst), igst: f2(i.igst), tax: f2(inputTax), reverseCharge: f2(rcm) },
    netPayable: f2(outputTax.minus(inputTax).plus(rcm)),
    hsn: [...hsn.values()].sort((a, b) => b.taxable.comparedTo(a.taxable)).map((h) => ({ hsn: h.hsn, quantity: h.quantity.toString(), taxable: f2(h.taxable), tax: f2(h.tax) })),
    ledgerCheck: {
      // Documents before the books start aren't posted, so the ledger only covers the part after it.
      partial: !!start && from < start,
      outputInLedger: f2(ledgerOutput),
      inputInLedger: f2(ledgerInput.minus(rcm)),
      outputMatches: ledgerOutput.equals(outputTax.plus(rcm)) || (!!start && from < start),
      inputMatches: ledgerInput.minus(rcm).equals(inputTax) || (!!start && from < start),
    },
  };
}
