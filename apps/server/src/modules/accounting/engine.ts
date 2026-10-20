import { randomUUID } from "node:crypto";
import type { Prisma, VoucherType } from "@prisma/client";
import { REVERSAL_SERIES, VOUCHER_SERIES, dec, fyStartYear, money, moneyStr, sumLines, voucherNumber } from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { prisma, type Tx } from "../../lib/prisma";

/**
 * The accounting engine. Every journal entry, manual or generated from an invoice,
 * bill or payment, is created, posted and reversed here and nowhere else.
 *
 * Rules (the database enforces the same ones as a backstop, see the migration):
 * - lines are positive, one-sided, rounded to paise; debits = credits; ≥ 2 lines
 * - receivable lines name a customer, payable lines name a vendor
 * - nothing posts or reverses on or before the lock date
 * - posted entries are never edited: a reversal entry undoes one
 * - one active posted entry per business source (sourceType + sourceId)
 */

export interface EngineLine {
  accountId: string;
  debit?: string | null;
  credit?: string | null;
  customerId?: string | null;
  vendorId?: string | null;
  documentId?: string | null;
  purchaseBillId?: string | null;
  paymentId?: string | null;
  narration?: string | null;
}

export interface EngineEntry {
  voucherType: VoucherType;
  date: string; // YYYY-MM-DD
  narration?: string | null;
  reference?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  /** Outlet dimension (cost centre); null for organisation-level entries. */
  outletId?: string | null;
  lines: EngineLine[];
}

export const toDbDate = (date: string) => new Date(`${date}T00:00:00Z`);
export const fromDbDate = (d: Date) => d.toISOString().slice(0, 10);

const entryInclude = {
  lines: {
    orderBy: { position: "asc" },
    include: {
      account: { select: { id: true, code: true, name: true, kind: true, nature: true } },
      customer: { select: { id: true, name: true } },
    },
  },
  createdBy: { select: { id: true, name: true } },
  postedBy: { select: { id: true, name: true } },
  reversalOf: { select: { id: true, number: true } },
  reversedBy: { select: { id: true, number: true, date: true } },
} satisfies Prisma.JournalEntryInclude;

export type FullJournalEntry = Prisma.JournalEntryGetPayload<{ include: typeof entryInclude }>;

export function getJournal(id: string, db: Tx | typeof prisma = prisma) {
  return db.journalEntry.findUnique({ where: { id }, include: entryInclude });
}

// ─── Validation ──────────────────────────────────────────────────────────────

export function dayBefore(date: string): string {
  const d = toDbDate(date);
  d.setUTCDate(d.getUTCDate() - 1);
  return fromDbDate(d);
}

/**
 * Dates the books accept: nothing on or before the lock date; nothing before the
 * books start, except opening balances, which are dated the day before.
 */
async function assertOpenPeriod(tx: Tx, date: string, action: string, voucherType?: VoucherType) {
  const s = await tx.accountingSettings.findUnique({ where: { id: "default" } });
  if (s?.lockedThrough && date <= fromDbDate(s.lockedThrough)) {
    throw ApiError.conflict(`The books are locked through ${fromDbDate(s.lockedThrough)}. Choose a later date to ${action}, or change the lock date in accounting settings.`);
  }
  if (s?.booksFrom) {
    const start = fromDbDate(s.booksFrom);
    if (voucherType === "OPENING") {
      if (date !== dayBefore(start)) throw ApiError.badRequest(`Opening balances are dated ${dayBefore(start)}, the day before the books start`);
    } else if (date < start) {
      throw ApiError.conflict(`The books start on ${start}. Entries before that belong in the opening balances.`);
    }
  }
}

interface NormalizedLine extends EngineLine {
  debit: string;
  credit: string;
}

/** Validates lines against the chart and returns them rounded, with their totals. */
async function validateLines(tx: Tx, entry: EngineEntry, opts: { allowInactive?: boolean } = {}) {
  if (entry.lines.length < 2) throw ApiError.badRequest("A journal entry needs at least two lines");

  const lines: NormalizedLine[] = entry.lines.map((l) => {
    const debit = money(dec(l.debit));
    const credit = money(dec(l.credit));
    if (debit.isNegative() || credit.isNegative()) throw ApiError.badRequest("Amounts can't be negative");
    if (debit.isZero() === credit.isZero()) throw ApiError.badRequest("Each line needs either a debit or a credit amount");
    return { ...l, debit: debit.toFixed(2), credit: credit.toFixed(2) };
  });

  const { debit, credit, difference } = sumLines(lines);
  if (!difference.isZero()) {
    throw ApiError.badRequest(`Debits (${debit.toFixed(2)}) and credits (${credit.toFixed(2)}) must be equal. Difference: ${difference.abs().toFixed(2)}`);
  }

  const accountIds = [...new Set(lines.map((l) => l.accountId))];
  const accounts = new Map((await tx.account.findMany({ where: { id: { in: accountIds } } })).map((a) => [a.id, a]));
  const customerIds = [...new Set(lines.map((l) => l.customerId).filter((v): v is string => !!v))];
  const customers = new Set((await tx.customer.findMany({ where: { id: { in: customerIds } }, select: { id: true } })).map((c) => c.id));

  lines.forEach((l, i) => {
    const n = i + 1;
    const account = accounts.get(l.accountId);
    if (!account) throw ApiError.badRequest(`Line ${n}: account not found`);
    if (!account.active && !opts.allowInactive) throw ApiError.badRequest(`Line ${n}: ${account.name} is inactive`);
    if (account.kind === "RECEIVABLE" && !l.customerId) throw ApiError.badRequest(`Line ${n}: choose the customer for ${account.name}`);
    if (account.kind !== "RECEIVABLE" && l.customerId) throw ApiError.badRequest(`Line ${n}: a customer can only be set on a receivables account`);
    if (account.kind === "PAYABLE" && !l.vendorId) throw ApiError.badRequest(`Line ${n}: choose the vendor for ${account.name}`);
    if (account.kind !== "PAYABLE" && l.vendorId) throw ApiError.badRequest(`Line ${n}: a vendor can only be set on a payables account`);
    if (l.customerId && !customers.has(l.customerId)) throw ApiError.badRequest(`Line ${n}: customer not found`);
    if (entry.voucherType === "CONTRA" && account.kind !== "BANK" && account.kind !== "CASH") {
      throw ApiError.badRequest(`Line ${n}: a contra voucher only moves money between bank and cash accounts`);
    }
  });

  return { lines, total: debit };
}

function lineRows(entryId: string, lines: NormalizedLine[]): Prisma.JournalLineCreateManyInput[] {
  return lines.map((l, position) => ({
    entryId,
    position,
    accountId: l.accountId,
    debit: l.debit,
    credit: l.credit,
    customerId: l.customerId ?? null,
    vendorId: l.vendorId ?? null,
    documentId: l.documentId ?? null,
    purchaseBillId: l.purchaseBillId ?? null,
    paymentId: l.paymentId ?? null,
    narration: l.narration ?? null,
  }));
}

// ─── Numbering ───────────────────────────────────────────────────────────────

/** Same race-free pattern as invoice numbers: the upsert row-locks the counter. */
export async function reserveVoucherNumber(tx: Tx, series: string, date: string): Promise<string> {
  const s = await tx.accountingSettings.findUnique({ where: { id: "default" }, select: { fyStartMonth: true } });
  const fy = fyStartYear(date, s?.fyStartMonth ?? 4);
  const rows = await tx.$queryRaw<Array<{ lastValue: number }>>`
    INSERT INTO "VoucherSequence" ("series", "fyStart", "lastValue", "updatedAt")
    VALUES (${series}, ${fy}, 1, NOW())
    ON CONFLICT ("series", "fyStart")
    DO UPDATE SET "lastValue" = "VoucherSequence"."lastValue" + 1, "updatedAt" = NOW()
    RETURNING "lastValue"`;
  const value = rows[0]?.lastValue;
  if (typeof value !== "number") throw new Error("Failed to reserve voucher number");
  return voucherNumber(series, fy, value);
}

// ─── Drafts (manual journals and contra vouchers) ────────────────────────────

export async function createDraft(entry: EngineEntry, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const { lines, total } = await validateLines(tx, entry);
    const id = randomUUID();
    await tx.journalEntry.create({
      data: {
        id,
        voucherType: entry.voucherType,
        date: toDbDate(entry.date),
        narration: entry.narration ?? null,
        reference: entry.reference ?? null,
        sourceType: entry.sourceType ?? null,
        sourceId: entry.sourceId ?? null,
        outletId: entry.outletId ?? null,
        totalDebit: total.toFixed(2),
        totalCredit: total.toFixed(2),
        createdById: userId ?? null,
      },
    });
    await tx.journalLine.createMany({ data: lineRows(id, lines) });
    await audit(tx, { action: "journal.draft_created", entityType: "journalEntry", entityId: id, after: snapshot(entry, lines), userId });
    return (await getJournal(id, tx))!;
  });
}

async function lockEntry(tx: Tx, id: string) {
  // Row lock: two people pressing Post (or Reverse) at once are serialised here.
  await tx.$queryRaw`SELECT 1 FROM "JournalEntry" WHERE "id" = ${id} FOR UPDATE`;
  const entry = await tx.journalEntry.findUnique({ where: { id }, include: { lines: { orderBy: { position: "asc" } } } });
  if (!entry) throw ApiError.notFound("Journal entry");
  return entry;
}

export async function updateDraft(id: string, entry: EngineEntry, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const current = await lockEntry(tx, id);
    if (current.status !== "DRAFT") throw ApiError.conflict("Only draft entries can be edited. Reverse a posted entry instead.");
    if (current.sourceType) throw ApiError.conflict("This entry belongs to a document and changes with it");
    const { lines, total } = await validateLines(tx, entry);
    await tx.journalLine.deleteMany({ where: { entryId: id } });
    await tx.journalEntry.update({
      where: { id },
      data: {
        voucherType: entry.voucherType,
        date: toDbDate(entry.date),
        narration: entry.narration ?? null,
        reference: entry.reference ?? null,
        outletId: entry.outletId ?? null,
        totalDebit: total.toFixed(2),
        totalCredit: total.toFixed(2),
      },
    });
    await tx.journalLine.createMany({ data: lineRows(id, lines) });
    await audit(tx, {
      action: "journal.draft_updated",
      entityType: "journalEntry",
      entityId: id,
      before: snapshotFromDb(current),
      after: snapshot(entry, lines),
      userId,
    });
    return (await getJournal(id, tx))!;
  });
}

export async function deleteDraft(id: string, userId?: string | null) {
  await prisma.$transaction(async (tx) => {
    const current = await lockEntry(tx, id);
    if (current.status !== "DRAFT") throw ApiError.conflict("Posted entries can't be deleted. Reverse it instead.");
    await tx.journalEntry.delete({ where: { id } });
    await audit(tx, { action: "journal.draft_deleted", entityType: "journalEntry", entityId: id, before: snapshotFromDb(current), userId });
  });
}

// ─── Posting ─────────────────────────────────────────────────────────────────

async function postLocked(tx: Tx, id: string, userId?: string | null, series?: string) {
  const entry = await lockEntry(tx, id);
  if (entry.status !== "DRAFT") throw ApiError.conflict(entry.status === "POSTED" ? `Already posted as ${entry.number}` : "This entry was reversed");
  const date = fromDbDate(entry.date);
  await assertOpenPeriod(tx, date, "post", entry.voucherType);
  // Re-validate against the chart as it is now (an account may have been deactivated since the draft).
  await validateLines(tx, entryFromDb(entry), { allowInactive: !!entry.reversalOfId });
  if (entry.sourceType && entry.sourceId) {
    const active = await activeEntryForSource(tx, entry.sourceType, entry.sourceId);
    if (active && !entry.reversalOfId) throw ApiError.conflict(`This ${entry.sourceType} is already posted as ${active.number}`);
  }
  const number = await reserveVoucherNumber(tx, series ?? VOUCHER_SERIES[entry.voucherType], date);
  await tx.journalEntry.update({ where: { id }, data: { status: "POSTED", number, postedAt: new Date(), postedById: userId ?? null } });
  await audit(tx, { action: "journal.posted", entityType: "journalEntry", entityId: id, after: { number, entry: snapshotFromDb(entry) }, userId });
  return number;
}

/** Posts a draft. */
export async function postDraft(id: string, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    await postLocked(tx, id, userId);
    return (await getJournal(id, tx))!;
  });
}

/**
 * Creates and posts an entry for a business source (invoice, bill, payment) inside
 * the caller's transaction, so the document change and its accounting commit
 * together. Throws if the source already has an active posted entry; amend by
 * reversing that one first (see amendSourceEntry).
 */
export async function postForSource(tx: Tx, entry: EngineEntry & { sourceType: string; sourceId: string }, userId?: string | null) {
  const { lines, total } = await validateLines(tx, entry);
  const id = randomUUID();
  await tx.journalEntry.create({
    data: {
      id,
      voucherType: entry.voucherType,
      date: toDbDate(entry.date),
      narration: entry.narration ?? null,
      reference: entry.reference ?? null,
      sourceType: entry.sourceType,
      sourceId: entry.sourceId,
      outletId: entry.outletId ?? null,
      totalDebit: total.toFixed(2),
      totalCredit: total.toFixed(2),
      createdById: userId ?? null,
    },
  });
  await tx.journalLine.createMany({ data: lineRows(id, lines) });
  await postLocked(tx, id, userId);
  return id;
}

export function activeEntryForSource(db: Tx | typeof prisma, sourceType: string, sourceId: string) {
  return db.journalEntry.findFirst({ where: { sourceType, sourceId, status: "POSTED", reversalOfId: null } });
}

// ─── Reversal ────────────────────────────────────────────────────────────────

async function reverseLocked(tx: Tx, id: string, input: { date: string; reason: string }, userId?: string | null) {
  const original = await lockEntry(tx, id);
  if (original.status === "DRAFT") throw ApiError.conflict("Drafts aren't in the books. Delete the draft instead.");
  if (original.status === "REVERSED") throw ApiError.conflict("This entry has already been reversed");
  if (original.reversalOfId) throw ApiError.conflict("This entry is itself a reversal. Post a new entry to correct it.");
  const originalDate = fromDbDate(original.date);
  if (input.date < originalDate) throw ApiError.badRequest(`The reversal date can't be before the entry's date (${originalDate})`);
  await assertOpenPeriod(tx, input.date, "reverse", original.voucherType);

  const reversalId = randomUUID();
  await tx.journalEntry.create({
    data: {
      id: reversalId,
      voucherType: original.voucherType,
      date: toDbDate(input.date),
      narration: `Reversal of ${original.number}: ${input.reason}`,
      reference: original.reference,
      sourceType: original.sourceType,
      sourceId: original.sourceId,
      // A reversal belongs to the same outlet as what it reverses, so outlet figures net to zero too.
      outletId: original.outletId,
      reversalOfId: original.id,
      totalDebit: original.totalCredit,
      totalCredit: original.totalDebit,
      createdById: userId ?? null,
    },
  });
  await tx.journalLine.createMany({
    data: original.lines.map((l) => ({
      entryId: reversalId,
      position: l.position,
      accountId: l.accountId,
      debit: l.credit,
      credit: l.debit,
      customerId: l.customerId,
      vendorId: l.vendorId,
      documentId: l.documentId,
      purchaseBillId: l.purchaseBillId,
      paymentId: l.paymentId,
      narration: l.narration,
    })),
  });
  const number = await postLocked(tx, reversalId, userId, REVERSAL_SERIES);
  await tx.journalEntry.update({ where: { id: original.id }, data: { status: "REVERSED", reversedAt: new Date() } });
  await audit(tx, {
    action: "journal.reversed",
    entityType: "journalEntry",
    entityId: original.id,
    before: { status: "POSTED" },
    after: { status: "REVERSED", reversalId, reversalNumber: number, date: input.date, reason: input.reason },
    userId,
  });
  return reversalId;
}

/** Reversal inside the caller's transaction (used by automatic postings). */
export function reverseEntryInTx(tx: Tx, id: string, input: { date: string; reason: string }, userId?: string | null) {
  return reverseLocked(tx, id, input, userId);
}

/** Reverses a posted entry with a new, opposite entry. The original stays in the books as REVERSED. */
export async function reverseEntry(id: string, input: { date: string; reason: string }, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const reversalId = await reverseLocked(tx, id, input, userId);
    return (await getJournal(reversalId, tx))!;
  });
}

/**
 * For an edited source document: reverse its active entry (if any) and post the
 * new one, in the caller's transaction. Used when a posted invoice or bill changes.
 */
export async function amendSourceEntry(
  tx: Tx,
  entry: EngineEntry & { sourceType: string; sourceId: string },
  reason: string,
  userId?: string | null,
) {
  const active = await activeEntryForSource(tx, entry.sourceType, entry.sourceId);
  if (active) await reverseLocked(tx, active.id, { date: entry.date < fromDbDate(active.date) ? fromDbDate(active.date) : entry.date, reason }, userId);
  return postForSource(tx, entry, userId);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function entryFromDb(e: { voucherType: VoucherType; date: Date; lines: Array<{ accountId: string; debit: Prisma.Decimal; credit: Prisma.Decimal; customerId: string | null; vendorId: string | null }> }): EngineEntry {
  return {
    voucherType: e.voucherType,
    date: fromDbDate(e.date),
    lines: e.lines.map((l) => ({ accountId: l.accountId, debit: l.debit.toString(), credit: l.credit.toString(), customerId: l.customerId, vendorId: l.vendorId })),
  };
}

function snapshot(entry: EngineEntry, lines: NormalizedLine[]): Prisma.InputJsonValue {
  return {
    voucherType: entry.voucherType,
    date: entry.date,
    narration: entry.narration ?? null,
    reference: entry.reference ?? null,
    lines: lines.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit, customerId: l.customerId ?? null, vendorId: l.vendorId ?? null })),
  };
}

function snapshotFromDb(e: Parameters<typeof entryFromDb>[0] & { narration: string | null; reference: string | null }): Prisma.InputJsonValue {
  const base = entryFromDb(e);
  return {
    voucherType: base.voucherType,
    date: base.date,
    narration: e.narration,
    reference: e.reference,
    lines: base.lines.map((l) => ({ accountId: l.accountId, debit: moneyStr(dec(l.debit)), credit: moneyStr(dec(l.credit)), customerId: l.customerId ?? null, vendorId: l.vendorId ?? null })),
  };
}
