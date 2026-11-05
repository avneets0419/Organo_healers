import { createHash } from "node:crypto";
import { Router } from "express";
import { Prisma } from "@prisma/client";
import { accountingDate, bankDetailsInput, bankMatchInput, D, dec, money, statementImportInput } from "@organo/shared";
import { z } from "zod";
import { audit } from "../../lib/audit";
import { ApiError, created, handler, ok, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { requirePermission } from "../../middleware/auth";
import { accessibleOutlets, canAccessOutlet, outletParamGuard, requestedOutlet } from "../../lib/outlets";
import { fromDbDate, postForSource, toDbDate } from "../accounting/engine";
import { accountBalances } from "../accounting/queries";

/**
 * Bank & cash. Statement lines are imported from CSV and matched to ledger lines.
 * Matching never changes the ledger: a missing transaction is created as a normal
 * posted journal and then matched.
 */
export const bankingRouter = Router();

// Bank and cash accounts belong to an outlet or are shared. Outlet staff work with
// their own outlet's accounts only; shared ones are for people who see every outlet.
bankingRouter.param(
  "id",
  outletParamGuard(async (id) => {
    const a = await prisma.account.findUnique({ where: { id }, select: { outletId: true } });
    if (a) return a.outletId;
    const line = await prisma.bankStatementLine.findUnique({ where: { id }, select: { account: { select: { outletId: true } } } });
    return line ? line.account.outletId : undefined;
  }, "Account"),
);

const read = requirePermission("banking:read");
const write = requirePermission("banking:write");
const reconcile = requirePermission("banking:reconcile");

async function moneyAccount(id: string) {
  const a = await prisma.account.findUnique({ where: { id } });
  if (!a || (a.kind !== "BANK" && a.kind !== "CASH")) throw ApiError.notFound("Bank or cash account");
  return a;
}

bankingRouter.get(
  "/accounts",
  read,
  handler(async (req, res) => {
    const mine = accessibleOutlets(req.user);
    const picked = requestedOutlet(req);
    if (picked && !canAccessOutlet(req.user, picked)) throw ApiError.forbidden("You don't have access to that outlet");
    // Restricted: own outlets' accounts. Everyone-access with an outlet picked: that outlet's plus shared ones.
    const where: Prisma.AccountWhereInput = mine ? { outletId: { in: mine } } : picked ? { OR: [{ outletId: picked }, { outletId: null }] } : {};
    const [accounts, balances, unmatched, lastLines] = await Promise.all([
      prisma.account.findMany({ where: { kind: { in: ["BANK", "CASH"] }, ...where }, orderBy: [{ kind: "asc" }, { code: "asc" }], include: { outlet: { select: { id: true, name: true, code: true } } } }),
      accountBalances(),
      prisma.bankStatementLine.groupBy({ by: ["accountId"], where: { status: "UNMATCHED" }, _count: true }),
      prisma.bankStatementLine.findMany({ distinct: ["accountId"], orderBy: [{ accountId: "asc" }, { date: "desc" }, { createdAt: "desc" }], select: { accountId: true, date: true, balance: true } }),
    ]);
    const unmatchedMap = new Map(unmatched.map((u) => [u.accountId, u._count]));
    const lastMap = new Map(lastLines.map((l) => [l.accountId, l]));
    ok(
      res,
      accounts.map((a) => {
        const b = balances.get(a.id);
        const last = lastMap.get(a.id);
        return {
          id: a.id,
          code: a.code,
          name: a.name,
          kind: a.kind,
          active: a.active,
          outlet: a.outlet,
          bankName: a.bankName,
          accountHolder: a.accountHolder,
          accountNumber: a.accountNumber,
          ifsc: a.ifsc,
          balance: b ? b.debit.minus(b.credit).toFixed(2) : "0.00",
          unmatched: unmatchedMap.get(a.id) ?? 0,
          lastStatement: last ? { date: fromDbDate(last.date), balance: last.balance?.toString() ?? null } : null,
        };
      }),
    );
  }),
);

bankingRouter.post(
  "/accounts",
  write,
  handler(async (req, res) => {
    const input = parse(
      bankDetailsInput.extend({ name: z.string().trim().min(1).max(120), code: z.string().trim().min(1).max(12), kind: z.enum(["BANK", "CASH"]), outletId: z.string().min(1).nullish() }),
      req.body,
    );
    // An outlet's account (its till, its bank) or a shared one (only for people who see every outlet).
    if (input.outletId ? !canAccessOutlet(req.user, input.outletId) : !req.user?.allOutlets) throw ApiError.forbidden("Choose an outlet you work in");
    const group = await prisma.accountGroup.findUnique({ where: { key: input.kind === "BANK" ? "bank_accounts" : "cash_in_hand" } });
    if (!group) throw ApiError.conflict("Account groups are missing; restart the API");
    const a = await prisma.$transaction(async (tx) => {
      const acc = await tx.account.create({
        data: { code: input.code, name: input.name, groupId: group.id, nature: "ASSET", kind: input.kind, outletId: input.outletId ?? null, bankName: input.bankName, accountHolder: input.accountHolder, accountNumber: input.accountNumber, ifsc: input.ifsc },
      });
      await audit(tx, { action: "account.created", entityType: "account", entityId: acc.id, outletId: acc.outletId, after: { code: acc.code, name: acc.name, kind: acc.kind, outletId: acc.outletId }, userId: req.user?.id });
      return acc;
    });
    created(res, a);
  }),
);

bankingRouter.patch(
  "/accounts/:id",
  write,
  handler(async (req, res) => {
    const a = await moneyAccount(param(req, "id"));
    const input = parse(bankDetailsInput, req.body);
    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.account.update({ where: { id: a.id }, data: input });
      await audit(tx, { action: "account.bank_details_updated", entityType: "account", entityId: a.id, before: { bankName: a.bankName, accountNumber: a.accountNumber, ifsc: a.ifsc }, after: input, userId: req.user?.id });
      return u;
    });
    ok(res, updated);
  }),
);

/** Import parsed CSV rows. Rows seen before (same date, amount, description, reference) are skipped. */
bankingRouter.post(
  "/accounts/:id/statements",
  write,
  handler(async (req, res) => {
    const a = await moneyAccount(param(req, "id"));
    const input = parse(statementImportInput, req.body);
    const seen = new Map<string, number>();
    const rows = input.rows
      .filter((r) => !money(dec(r.debit)).isZero() || !money(dec(r.credit)).isZero())
      .map((r) => {
        const base = `${r.date}|${money(dec(r.debit)).toFixed(2)}|${money(dec(r.credit)).toFixed(2)}|${r.description.toLowerCase().replace(/\s+/g, " ")}|${r.reference ?? ""}`;
        const n = (seen.get(base) ?? 0) + 1; // identical rows on one statement stay distinct
        seen.set(base, n);
        return { ...r, hash: createHash("sha256").update(`${base}|${n}`).digest("hex") };
      });
    if (rows.some((r) => !money(dec(r.debit)).isZero() && !money(dec(r.credit)).isZero())) throw ApiError.badRequest("A statement row is either money in or money out, not both");
    const result = await prisma.$transaction(async (tx) => {
      const existing = new Set((await tx.bankStatementLine.findMany({ where: { accountId: a.id, hash: { in: rows.map((r) => r.hash) } }, select: { hash: true } })).map((r) => r.hash));
      const fresh = rows.filter((r) => !existing.has(r.hash));
      const imp = await tx.bankStatementImport.create({ data: { accountId: a.id, fileName: input.fileName, fileHash: input.fileHash, rows: fresh.length, skipped: rows.length - fresh.length, importedById: req.user?.id ?? null } });
      await tx.bankStatementLine.createMany({
        data: fresh.map((r) => ({
          importId: imp.id,
          accountId: a.id,
          date: toDbDate(r.date),
          description: r.description,
          reference: r.reference,
          debit: money(dec(r.debit)).toFixed(2),
          credit: money(dec(r.credit)).toFixed(2),
          balance: r.balance ? money(dec(r.balance)).toFixed(2) : null,
          hash: r.hash,
        })),
      });
      await audit(tx, { action: "bank.statement_imported", entityType: "account", entityId: a.id, after: { fileName: input.fileName, imported: fresh.length, skipped: rows.length - fresh.length }, userId: req.user?.id });
      return { imported: fresh.length, skipped: rows.length - fresh.length };
    });
    created(res, result);
  }),
);

interface LedgerSide {
  lineId: string;
  entryId: string;
  number: string;
  date: Date;
  narration: string | null;
  reference: string | null;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  matched: boolean;
  counterpart: string | null;
}

/** Both sides of reconciliation for a period, with suggested matches and the summary. */
bankingRouter.get(
  "/accounts/:id/reconcile",
  read,
  handler(async (req, res) => {
    const a = await moneyAccount(param(req, "id"));
    const q = parse(z.object({ from: accountingDate.optional(), to: accountingDate.optional() }), req.query);
    const to = q.to ?? new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    const from = q.from ?? `${to.slice(0, 8)}01`;
    const [statement, ledger, bookBal] = await Promise.all([
      prisma.bankStatementLine.findMany({
        where: { accountId: a.id, date: { gte: toDbDate(from), lte: toDbDate(to) } },
        orderBy: [{ date: "asc" }, { createdAt: "asc" }],
        include: { matches: true },
      }),
      prisma.$queryRaw<LedgerSide[]>`
        SELECT l."id" AS "lineId", e."id" AS "entryId", e."number", e."date", e."narration", e."reference", l."debit", l."credit",
               EXISTS (SELECT 1 FROM "BankMatch" m WHERE m."journalLineId" = l."id") AS matched,
               (SELECT string_agg(DISTINCT acc."name", ', ') FROM "JournalLine" o JOIN "Account" acc ON acc."id" = o."accountId" WHERE o."entryId" = e."id" AND o."id" <> l."id") AS counterpart
        FROM "JournalLine" l JOIN "JournalEntry" e ON e."id" = l."entryId"
        WHERE l."accountId" = ${a.id} AND e."status" IN ('POSTED', 'REVERSED') AND e."date" BETWEEN ${toDbDate(from)} AND ${toDbDate(to)}
        ORDER BY e."date", e."postedAt"`,
      accountBalances({ asOf: to }),
    ]);
    const unmatchedLedger = ledger.filter((l) => !l.matched);
    // Statement credit (money in) pairs with a ledger debit to the bank, and vice versa.
    const suggestions: Record<string, string[]> = {};
    for (const s of statement.filter((x) => x.status === "UNMATCHED")) {
      const amount = s.credit.gt(0) ? s.credit : s.debit;
      const side = s.credit.gt(0) ? "debit" : "credit";
      const near = unmatchedLedger
        .filter((l) => l[side].equals(amount) && Math.abs(l.date.getTime() - s.date.getTime()) <= 7 * 86_400_000)
        .sort((x, y) => Math.abs(x.date.getTime() - s.date.getTime()) - Math.abs(y.date.getTime() - s.date.getTime()));
      if (near.length) suggestions[s.id] = near.slice(0, 3).map((l) => l.lineId);
    }
    const b = bookBal.get(a.id);
    const lastWithBalance = [...statement].reverse().find((s) => s.balance);
    const sum = (xs: Array<{ debit: Prisma.Decimal; credit: Prisma.Decimal }>, k: "debit" | "credit") => xs.reduce((t, x) => t.plus(dec(x[k].toString())), new D(0)).toFixed(2);
    const unmatchedStatement = statement.filter((s) => s.status === "UNMATCHED" || s.status === "PARTIAL");
    ok(res, {
      account: { id: a.id, name: a.name, kind: a.kind },
      from,
      to,
      statement: statement.map((s) => ({
        id: s.id,
        date: fromDbDate(s.date),
        description: s.description,
        reference: s.reference,
        debit: s.debit.toString(),
        credit: s.credit.toString(),
        balance: s.balance?.toString() ?? null,
        status: s.status,
        note: s.note,
        matchedLineIds: s.matches.map((m) => m.journalLineId),
        suggestions: suggestions[s.id] ?? [],
      })),
      ledger: ledger.map((l) => ({ lineId: l.lineId, entryId: l.entryId, number: l.number, date: fromDbDate(l.date), narration: l.narration, reference: l.reference, counterpart: l.counterpart, debit: l.debit.toString(), credit: l.credit.toString(), matched: l.matched })),
      summary: {
        bookBalance: b ? b.debit.minus(b.credit).toFixed(2) : "0.00",
        statementBalance: lastWithBalance?.balance?.toString() ?? null,
        statementBalanceDate: lastWithBalance ? fromDbDate(lastWithBalance.date) : null,
        unmatchedStatement: { count: unmatchedStatement.length, moneyIn: sum(unmatchedStatement, "credit"), moneyOut: sum(unmatchedStatement, "debit") },
        unmatchedLedger: { count: unmatchedLedger.length, moneyIn: sum(unmatchedLedger, "debit"), moneyOut: sum(unmatchedLedger, "credit") },
      },
    });
  }),
);

bankingRouter.post(
  "/match",
  reconcile,
  handler(async (req, res) => {
    const input = parse(bankMatchInput, req.body);
    const result = await prisma.$transaction(async (tx) => {
      const line = await tx.bankStatementLine.findUnique({ where: { id: input.statementLineId }, include: { matches: true } });
      if (!line) throw ApiError.notFound("Statement line");
      if (line.status === "IGNORED") throw ApiError.conflict("This statement line is ignored; restore it first");
      const jl = await tx.journalLine.findMany({ where: { id: { in: input.journalLineIds } }, include: { entry: { select: { status: true } } } });
      if (jl.length !== input.journalLineIds.length) throw ApiError.badRequest("Ledger line not found");
      for (const l of jl) {
        if (l.accountId !== line.accountId) throw ApiError.badRequest("A ledger line from another account can't match this statement");
        if (l.entry.status === "DRAFT") throw ApiError.badRequest("Only posted entries can be matched");
      }
      const moneyIn = line.credit.gt(0);
      const target = moneyIn ? line.credit : line.debit;
      const already = line.matches.reduce((s, m) => s.plus(m.amount), new Prisma.Decimal(0));
      const adding = jl.reduce((s, l) => s.plus(moneyIn ? l.debit : l.credit), new Prisma.Decimal(0));
      if (jl.some((l) => (moneyIn ? l.debit : l.credit).isZero())) throw ApiError.badRequest(moneyIn ? "Money in matches entries that put money into this account" : "Money out matches entries that take money out of this account");
      if (already.plus(adding).gt(target)) throw ApiError.badRequest("These entries add up to more than the statement line");
      await tx.bankMatch.createMany({ data: jl.map((l) => ({ statementLineId: line.id, journalLineId: l.id, amount: moneyIn ? l.debit : l.credit, matchedById: req.user?.id ?? null, note: input.note })) });
      const status = already.plus(adding).equals(target) ? "MATCHED" : "PARTIAL";
      await tx.bankStatementLine.update({ where: { id: line.id }, data: { status, note: input.note ?? line.note } });
      await audit(tx, { action: "bank.matched", entityType: "bankStatementLine", entityId: line.id, after: { journalLineIds: input.journalLineIds, status }, userId: req.user?.id });
      return { status };
    });
    ok(res, result);
  }),
);

bankingRouter.post(
  "/statement-lines/:id/unmatch",
  reconcile,
  handler(async (req, res) => {
    const id = param(req, "id");
    await prisma.$transaction(async (tx) => {
      const removed = await tx.bankMatch.deleteMany({ where: { statementLineId: id } });
      await tx.bankStatementLine.update({ where: { id }, data: { status: "UNMATCHED" } });
      await audit(tx, { action: "bank.unmatched", entityType: "bankStatementLine", entityId: id, after: { removed: removed.count }, userId: req.user?.id });
    });
    ok(res, { status: "UNMATCHED" });
  }),
);

bankingRouter.post(
  "/statement-lines/:id/ignore",
  reconcile,
  handler(async (req, res) => {
    const id = param(req, "id");
    const { note, restore } = parse(z.object({ note: z.string().trim().max(300).nullish(), restore: z.boolean().default(false) }), req.body ?? {});
    await prisma.$transaction(async (tx) => {
      if (!restore && (await tx.bankMatch.count({ where: { statementLineId: id } }))) throw ApiError.conflict("Unmatch it first");
      await tx.bankStatementLine.update({ where: { id }, data: { status: restore ? "UNMATCHED" : "IGNORED", note: note ?? null } });
      await audit(tx, { action: restore ? "bank.restored" : "bank.ignored", entityType: "bankStatementLine", entityId: id, after: { note }, userId: req.user?.id });
    });
    ok(res, { status: restore ? "UNMATCHED" : "IGNORED" });
  }),
);

/** A transaction that's on the statement but not in the books: post it (bank vs another account), then match. */
bankingRouter.post(
  "/statement-lines/:id/create-entry",
  requirePermission("accounting:post"),
  handler(async (req, res) => {
    const id = param(req, "id");
    const input = parse(
      z.object({ accountId: z.string().min(1, "Choose the other account"), customerId: z.string().min(1).nullish(), vendorId: z.string().min(1).nullish(), narration: z.string().trim().max(300).nullish() }),
      req.body,
    );
    const entryId = await prisma.$transaction(async (tx) => {
      const line = await tx.bankStatementLine.findUnique({ where: { id }, include: { matches: true } });
      if (!line) throw ApiError.notFound("Statement line");
      if (line.matches.length) throw ApiError.conflict("This line is already matched");
      const moneyIn = line.credit.gt(0);
      const amount = (moneyIn ? line.credit : line.debit).toFixed(2);
      const other = await tx.account.findUnique({ where: { id: input.accountId } });
      if (!other) throw ApiError.badRequest("Account not found");
      const contra = other.kind === "BANK" || other.kind === "CASH";
      const eid = await postForSource(
        tx,
        {
          voucherType: contra ? "CONTRA" : moneyIn ? "RECEIPT" : "PAYMENT",
          date: fromDbDate(line.date),
          narration: input.narration ?? line.description,
          reference: line.reference,
          sourceType: "bankLine",
          sourceId: line.id,
          // Charges and interest on an outlet's account belong to that outlet.
          outletId: (await tx.account.findUnique({ where: { id: line.accountId }, select: { outletId: true } }))?.outletId ?? null,
          lines: [
            { accountId: line.accountId, debit: moneyIn ? amount : null, credit: moneyIn ? null : amount },
            { accountId: input.accountId, debit: moneyIn ? null : amount, credit: moneyIn ? amount : null, customerId: input.customerId ?? null, vendorId: input.vendorId ?? null },
          ],
        },
        req.user?.id,
      );
      const bankLine = await tx.journalLine.findFirstOrThrow({ where: { entryId: eid, accountId: line.accountId } });
      await tx.bankMatch.create({ data: { statementLineId: line.id, journalLineId: bankLine.id, amount, matchedById: req.user?.id ?? null } });
      await tx.bankStatementLine.update({ where: { id: line.id }, data: { status: "MATCHED" } });
      await audit(tx, { action: "bank.entry_created", entityType: "bankStatementLine", entityId: line.id, after: { entryId: eid }, userId: req.user?.id });
      return eid;
    });
    created(res, { entryId });
  }),
);
