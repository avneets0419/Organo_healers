import { Prisma } from "@prisma/client";
import { D, dec } from "@organo/shared";
import { scopeSql, type OutletScope } from "../../lib/outlets";
import { prisma } from "../../lib/prisma";
import { systemAccountId } from "./chart";
import { fromDbDate } from "./engine";

type Dec = InstanceType<typeof D>;

/**
 * Signed ledger balance (debit − credit) per customer on Accounts Receivable, or per
 * vendor on Accounts Payable, from lines in the books. Customers: + means they owe us.
 * Vendors: − means we owe them.
 */
export async function partyBalances(kind: "customer" | "vendor", ids?: string[], scope: OutletScope = null): Promise<Map<string, Dec>> {
  const accountId = await systemAccountId(kind === "customer" ? "AR" : "AP");
  const col = Prisma.raw(kind === "customer" ? `l."customerId"` : `l."vendorId"`);
  const filter = ids ? (ids.length ? Prisma.sql`AND ${col} IN (${Prisma.join(ids)})` : Prisma.sql`AND FALSE`) : Prisma.empty;
  const rows = await prisma.$queryRaw<Array<{ id: string; bal: Prisma.Decimal }>>`
    SELECT ${col} AS id, SUM(l."debit" - l."credit") AS bal
    FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId"
    WHERE e."status" IN ('POSTED', 'REVERSED') AND ${scopeSql(scope, "e")} AND l."accountId" = ${accountId} AND ${col} IS NOT NULL ${filter}
    GROUP BY ${col}`;
  return new Map(rows.map((r) => [r.id, dec(r.bal.toString())]));
}

/** Opening balance (signed) of a party, from its OPENING entry. */
/** Opening balances are kept at organisation level, so an outlet's view has none. */
export async function partyOpening(kind: "customer" | "vendor", id: string, scope: OutletScope = null): Promise<Dec> {
  if (scope) return new D(0);
  const e = await prisma.journalEntry.findFirst({
    where: { sourceType: "opening", sourceId: `${kind}:${id}`, status: "POSTED", reversalOfId: null },
    include: { lines: true },
  });
  if (!e) return new D(0);
  const col = kind === "customer" ? "customerId" : "vendorId";
  return e.lines.filter((l) => l[col] === id).reduce((s, l) => s.plus(dec(l.debit.toString())).minus(dec(l.credit.toString())), new D(0));
}

export async function lastLedgerDate(kind: "customer" | "vendor", id: string): Promise<string | null> {
  const line = await prisma.journalLine.findFirst({
    where: { [kind === "customer" ? "customerId" : "vendorId"]: id, entry: { status: { in: ["POSTED", "REVERSED"] } } },
    orderBy: { entry: { date: "desc" } },
    include: { entry: { select: { date: true } } },
  });
  return line ? fromDbDate(line.entry.date) : null;
}
