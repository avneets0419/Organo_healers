import { Prisma, type AccountNature, type VoucherType } from "@prisma/client";
import { D, dec, isDebitNature } from "@organo/shared";
import { prisma } from "../../lib/prisma";
import { scopeSql, type OutletScope } from "../../lib/outlets";
import { fromDbDate, toDbDate } from "./engine";

/**
 * Read side of the ledger. Every figure is summed from lines of entries in the
 * books: POSTED and REVERSED (a reversed entry and its reversal both remain and
 * net to zero, which keeps history honest and running balances correct).
 */

const IN_BOOKS = Prisma.sql`e."status" IN ('POSTED', 'REVERSED')`;

export interface LedgerFilter {
  accountId?: string;
  customerId?: string;
  vendorId?: string;
  from?: string;
  to?: string;
  page: number;
  pageSize: number;
  /** Outlets in view (null: the whole business). Entries carry their outlet. */
  scope?: OutletScope;
}

function filterSql(f: LedgerFilter) {
  const parts: Prisma.Sql[] = [IN_BOOKS, scopeSql(f.scope ?? null, "e")];
  if (f.accountId) parts.push(Prisma.sql`l."accountId" = ${f.accountId}`);
  if (f.customerId) parts.push(Prisma.sql`l."customerId" = ${f.customerId}`);
  if (f.vendorId) parts.push(Prisma.sql`l."vendorId" = ${f.vendorId}`);
  return parts;
}

const where = (parts: Prisma.Sql[]) => Prisma.join(parts, " AND ");

interface LedgerRow {
  lineId: string;
  entryId: string;
  number: string;
  date: Date;
  voucherType: VoucherType;
  status: string;
  narration: string | null;
  lineNarration: string | null;
  reference: string | null;
  sourceType: string | null;
  sourceId: string | null;
  reversalOfId: string | null;
  accountId: string;
  accountName: string;
  customerName: string | null;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  running: Prisma.Decimal;
}

/**
 * Ledger for an account, a customer (their receivable lines) or a vendor, with an
 * opening balance (everything before `from`), a running balance per line and a
 * closing balance. Balances are signed debit − credit; the UI shows Dr/Cr.
 */
export async function ledger(f: LedgerFilter) {
  const base = filterSql(f);
  const before = f.from ? [...base, Prisma.sql`e."date" < ${toDbDate(f.from)}`] : null;
  const inRange = [...base];
  if (f.from) inRange.push(Prisma.sql`e."date" >= ${toDbDate(f.from)}`);
  if (f.to) inRange.push(Prisma.sql`e."date" <= ${toDbDate(f.to)}`);

  const [openingRow, totalsRow] = await Promise.all([
    before
      ? prisma.$queryRaw<Array<{ bal: Prisma.Decimal | null }>>`
          SELECT SUM(l."debit" - l."credit") AS bal FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId" WHERE ${where(before)}`
      : Promise.resolve([{ bal: null }]),
    prisma.$queryRaw<Array<{ debit: Prisma.Decimal | null; credit: Prisma.Decimal | null; n: bigint }>>`
      SELECT SUM(l."debit") AS debit, SUM(l."credit") AS credit, COUNT(*) AS n
      FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId" WHERE ${where(inRange)}`,
  ]);
  const opening = dec(openingRow[0]?.bal?.toString());
  const periodDebit = dec(totalsRow[0]?.debit?.toString());
  const periodCredit = dec(totalsRow[0]?.credit?.toString());
  const total = Number(totalsRow[0]?.n ?? 0);

  // The window runs over the whole range before LIMIT, so every page's running
  // balance continues from the previous page.
  const rows = await prisma.$queryRaw<LedgerRow[]>`
    SELECT * FROM (
      SELECT l."id" AS "lineId", e."id" AS "entryId", e."number", e."date", e."voucherType", e."status",
             e."narration", l."narration" AS "lineNarration", e."reference", e."sourceType", e."sourceId", e."reversalOfId",
             a."id" AS "accountId", a."name" AS "accountName", c."name" AS "customerName",
             l."debit", l."credit",
             SUM(l."debit" - l."credit") OVER (ORDER BY e."date", e."postedAt", e."number", l."position") AS "running",
             ROW_NUMBER() OVER (ORDER BY e."date", e."postedAt", e."number", l."position") AS rn
      FROM "JournalLine" l
      JOIN "JournalEntry" e ON e."id" = l."entryId"
      JOIN "Account" a ON a."id" = l."accountId"
      LEFT JOIN "Customer" c ON c."id" = l."customerId"
      WHERE ${where(inRange)}
    ) x
    ORDER BY rn
    LIMIT ${f.pageSize} OFFSET ${(f.page - 1) * f.pageSize}`;

  // "Particulars": the other side(s) of each entry, the way a ledger is read.
  const entryIds = [...new Set(rows.map((r) => r.entryId))];
  const others = entryIds.length
    ? await prisma.journalLine.findMany({
        where: { entryId: { in: entryIds } },
        select: { id: true, entryId: true, account: { select: { name: true } }, customer: { select: { name: true } } },
        orderBy: { position: "asc" },
      })
    : [];
  const shownLineIds = new Set(rows.map((r) => r.lineId));
  const counterparts = new Map<string, string[]>();
  for (const o of others) {
    if (shownLineIds.has(o.id)) continue;
    const label = o.customer ? `${o.account.name} · ${o.customer.name}` : o.account.name;
    const list = counterparts.get(o.entryId) ?? [];
    if (!list.includes(label)) list.push(label);
    counterparts.set(o.entryId, list);
  }

  return {
    opening: opening.toFixed(2),
    periodDebit: periodDebit.toFixed(2),
    periodCredit: periodCredit.toFixed(2),
    closing: opening.plus(periodDebit).minus(periodCredit).toFixed(2),
    total,
    rows: rows.map((r) => ({
      lineId: r.lineId,
      entryId: r.entryId,
      number: r.number,
      date: fromDbDate(r.date),
      voucherType: r.voucherType,
      status: r.status,
      reversal: !!r.reversalOfId,
      narration: r.lineNarration ?? r.narration,
      reference: r.reference,
      sourceType: r.sourceType,
      sourceId: r.sourceId,
      account: { id: r.accountId, name: r.accountName },
      customerName: r.customerName,
      particulars: counterparts.get(r.entryId) ?? [],
      debit: r.debit.toFixed(2),
      credit: r.credit.toFixed(2),
      balance: opening.plus(dec(r.running.toString())).toFixed(2),
    })),
  };
}

/** Signed (debit − credit) balance per account up to and including `asOf`. */
export async function accountBalances(opts: { asOf?: string; from?: string; scope?: OutletScope } = {}) {
  const parts = [IN_BOOKS, scopeSql(opts.scope ?? null, "e")];
  if (opts.asOf) parts.push(Prisma.sql`e."date" <= ${toDbDate(opts.asOf)}`);
  if (opts.from) parts.push(Prisma.sql`e."date" >= ${toDbDate(opts.from)}`);
  const rows = await prisma.$queryRaw<Array<{ accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal }>>`
    SELECT l."accountId", SUM(l."debit") AS debit, SUM(l."credit") AS credit
    FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId"
    WHERE ${where(parts)}
    GROUP BY l."accountId"`;
  return new Map(rows.map((r) => [r.accountId, { debit: dec(r.debit.toString()), credit: dec(r.credit.toString()) }]));
}

/**
 * Trial balance as of a date: every account with a balance, in debit or credit
 * column by its sign. Total debits must equal total credits; `balanced` says so.
 */
export async function trialBalance(asOf?: string, scope: OutletScope = null) {
  const [balances, accounts] = await Promise.all([
    accountBalances({ asOf, scope }),
    prisma.account.findMany({ include: { group: { select: { id: true, name: true } } }, orderBy: { code: "asc" } }),
  ]);
  let totalDebit = new D(0);
  let totalCredit = new D(0);
  const rows = [];
  for (const a of accounts) {
    const b = balances.get(a.id);
    if (!b) continue;
    const net = b.debit.minus(b.credit);
    if (net.isZero()) continue;
    const debit = net.isPositive() ? net : new D(0);
    const credit = net.isNegative() ? net.abs() : new D(0);
    totalDebit = totalDebit.plus(debit);
    totalCredit = totalCredit.plus(credit);
    rows.push({
      account: { id: a.id, code: a.code, name: a.name, nature: a.nature as AccountNature, kind: a.kind },
      group: a.group,
      debit: debit.toFixed(2),
      credit: credit.toFixed(2),
      // Flag balances on the "wrong" side for the nature (e.g. a credit bank balance = overdraft).
      unusualSide: isDebitNature(a.nature as AccountNature) ? net.isNegative() : net.isPositive(),
    });
  }
  return {
    asOf: asOf ?? null,
    rows,
    totalDebit: totalDebit.toFixed(2),
    totalCredit: totalCredit.toFixed(2),
    balanced: totalDebit.equals(totalCredit),
  };
}
