import { Prisma, type VoucherType } from "@prisma/client";
import { D, dec, formatINR, isInterState, money, splitGst, stateCodeFromGstin } from "@organo/shared";
import { prisma as prismaClient, type prisma, type Tx } from "../../lib/prisma";
import { systemAccountId } from "./chart";
import { activeEntryForSource, amendSourceEntry, fromDbDate, postForSource, reverseEntryInTx, type EngineEntry, type EngineLine } from "./engine";

/**
 * Keeps the books in step with business documents. Each sync function builds the
 * entry a document should have right now and compares it with its active posted
 * entry, then does exactly one of: nothing, post, amend (reverse + repost) or
 * reverse. Safe to call after any change, any number of times.
 *
 * Documents dated before the books start are never posted: their effect is in the
 * opening balances.
 */

type Dec = InstanceType<typeof D>;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** Calendar date in India for a timestamp. */
export const istDate = (d: Date) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
const todayIst = () => istDate(new Date());

export async function booksFrom(tx: Tx | typeof prisma): Promise<string | null> {
  const s = await tx.accountingSettings.findUnique({ where: { id: "default" }, select: { booksFrom: true } });
  return s?.booksFrom ? fromDbDate(s.booksFrom) : null;
}

export async function businessStateCode(tx: Tx | typeof prisma): Promise<string | null> {
  const s = await tx.businessSettings.findUnique({ where: { id: "default" }, select: { gstNumber: true } });
  return stateCodeFromGstin(s?.gstNumber);
}

/**
 * Issued sales documents: sent, paid or overdue, or a draft someone finalised.
 * (Finalising keeps the Draft status so "not sent yet" stays visible.)
 */
export function issuedDocuments(alsoExclude: Array<"PAID"> = []): Prisma.DocumentWhereInput {
  return { OR: [{ status: { notIn: ["DRAFT", "CANCELLED", ...alsoExclude] } }, { status: "DRAFT", finalizedAt: { not: null } }] };
}
export const ISSUED_SQL = Prisma.sql`("status" NOT IN ('DRAFT', 'CANCELLED') OR ("status" = 'DRAFT' AND "finalizedAt" IS NOT NULL))`;

/** Within the books: on or after the start date. Without a start date nothing posts automatically. */
export const inBooks = (date: string, start: string | null) => !!start && date >= start;

// ─── Line building ───────────────────────────────────────────────────────────

class Lines {
  private map = new Map<string, EngineLine & { amount: Dec }>();
  constructor(private common: Partial<EngineLine> = {}) {}
  /** Adds a signed amount (positive = debit) to an account (+ party); merges repeats. */
  add(accountId: string, signed: Dec, party: { customerId?: string | null; vendorId?: string | null } = {}) {
    const amount = money(signed);
    if (amount.isZero()) return this;
    const key = `${accountId}|${party.customerId ?? ""}|${party.vendorId ?? ""}`;
    const cur = this.map.get(key);
    if (cur) cur.amount = cur.amount.plus(amount);
    else this.map.set(key, { accountId, customerId: party.customerId ?? null, vendorId: party.vendorId ?? null, ...this.common, amount });
    return this;
  }
  build(): EngineLine[] {
    const out: EngineLine[] = [];
    // Debits first, then credits: reads like a voucher.
    const all = [...this.map.values()].filter((l) => !l.amount.isZero());
    for (const l of [...all.filter((x) => x.amount.isPositive()), ...all.filter((x) => x.amount.isNegative())]) {
      const { amount, ...rest } = l;
      out.push({ ...rest, debit: amount.isPositive() ? amount.toFixed(2) : null, credit: amount.isNegative() ? amount.abs().toFixed(2) : null });
    }
    return out;
  }
}

const signature = (lines: Array<{ accountId: string; customerId?: string | null; vendorId?: string | null; debit?: string | Prisma.Decimal | null; credit?: string | Prisma.Decimal | null }>) =>
  lines
    .map((l) => `${l.accountId}|${l.customerId ?? ""}|${l.vendorId ?? ""}|${money(dec(l.debit?.toString())).toFixed(2)}|${money(dec(l.credit?.toString())).toFixed(2)}`)
    .sort()
    .join("\n");

/**
 * The one reconciler: post, amend, reverse or leave alone. `desired` null means
 * "this source should not be in the books" (draft, cancelled, before books start).
 */
async function reconcile(
  tx: Tx,
  source: { sourceType: string; sourceId: string },
  desired: (EngineEntry & { lines: EngineLine[] }) | null,
  reason: string,
  userId?: string | null,
) {
  const active = await activeEntryForSource(tx, source.sourceType, source.sourceId);
  const wanted = desired && desired.lines.length >= 2 ? desired : null;
  if (!wanted) {
    if (active) {
      const date = todayIst() < fromDbDate(active.date) ? fromDbDate(active.date) : todayIst();
      await reverseEntryInTx(tx, active.id, { date, reason }, userId);
    }
    return null;
  }
  if (active) {
    const lines = await tx.journalLine.findMany({ where: { entryId: active.id } });
    if (fromDbDate(active.date) === wanted.date && (active.outletId ?? null) === (wanted.outletId ?? null) && signature(lines) === signature(wanted.lines)) return active.id;
    return amendSourceEntry(tx, { ...wanted, ...source }, reason, userId);
  }
  return postForSource(tx, { ...wanted, ...source }, userId);
}

// ─── Sales documents (invoice, sales debit note, sales credit note) ─────────

const VOUCHER_FOR_DOC: Partial<Record<string, VoucherType>> = { INVOICE: "SALES", DEBIT_NOTE: "DEBIT_NOTE", CREDIT_NOTE: "CREDIT_NOTE" };

export async function syncDocumentPosting(tx: Tx, documentId: string, userId?: string | null) {
  const doc = await tx.document.findUnique({
    where: { id: documentId },
    include: { customer: { select: { stateCode: true, gstin: true } }, items: { select: { kind: true, taxableAmount: true } } },
  });
  if (!doc) return;
  const voucherType = VOUCHER_FOR_DOC[doc.type];
  if (!voucherType) return; // proformas and quotations never touch the books

  const start = await booksFrom(tx);
  const date = istDate(doc.issueDate);
  const issued = doc.status !== "CANCELLED" && (doc.status !== "DRAFT" || !!doc.finalizedAt);
  const source = { sourceType: "document", sourceId: doc.id };

  // GST split and place of supply are recorded on the document whatever happens to posting.
  const ourState = await businessStateCode(tx);
  const theirState = doc.customer.stateCode ?? stateCodeFromGstin(doc.customer.gstin);
  const inter = isInterState(ourState, theirState);
  const tax = money(dec(doc.taxTotal.toString()));
  const split = splitGst(tax, inter);
  await tx.document.update({
    where: { id: doc.id },
    data: { placeOfSupply: theirState ?? ourState, cgstTotal: split.cgst.toFixed(2), sgstTotal: split.sgst.toFixed(2), igstTotal: split.igst.toFixed(2) },
  });

  if (!issued || !inBooks(date, start) || dec(doc.grandTotal.toString()).isZero()) {
    await reconcile(tx, source, null, doc.status === "CANCELLED" ? `${doc.number} cancelled` : `${doc.number} no longer in the books`, userId);
    return;
  }

  const settings = await tx.businessSettings.findUnique({ where: { id: "default" }, select: { pricesIncludeTax: true } });
  const taxable = money(dec(doc.taxableTotal.toString()));
  const net = settings?.pricesIncludeTax ? taxable.minus(tax) : taxable; // revenue excluding GST
  const itemsSum = doc.items.reduce((s, i) => s.plus(dec(i.taxableAmount.toString())), new D(0));
  const serviceSum = doc.items.filter((i) => i.kind === "SERVICE").reduce((s, i) => s.plus(dec(i.taxableAmount.toString())), new D(0));
  const service = itemsSum.gt(0) ? money(net.times(serviceSum).div(itemsSum)) : new D(0);
  const goods = net.minus(service);
  const roundOff = money(dec(doc.roundOff.toString()));
  const grand = money(dec(doc.grandTotal.toString()));

  // Sign convention: +1 for invoices and sales debit notes (receivable up), -1 for credit notes.
  const k = doc.type === "CREDIT_NOTE" ? -1 : 1;
  const L = new Lines({ documentId: doc.id });
  L.add(await systemAccountId("AR"), grand.times(k), { customerId: doc.customerId });
  if (doc.type === "CREDIT_NOTE") {
    L.add(await systemAccountId("SALES_RETURNS"), net);
  } else {
    L.add(await systemAccountId("SALES"), goods.neg());
    L.add(await systemAccountId("SALES_SERVICE"), service.neg());
  }
  L.add(await systemAccountId("OUTPUT_CGST"), split.cgst.times(-k));
  L.add(await systemAccountId("OUTPUT_SGST"), split.sgst.times(-k));
  L.add(await systemAccountId("OUTPUT_IGST"), split.igst.times(-k));
  L.add(await systemAccountId("ROUND_OFF"), roundOff.times(-k));

  await reconcile(
    tx,
    source,
    { voucherType, date, outletId: doc.outletId, narration: `${doc.number}${doc.title ? ` · ${doc.title}` : ""}`, reference: doc.number, lines: L.build() },
    `${doc.number} edited`,
    userId,
  );
}

// ─── Payments and receipts ───────────────────────────────────────────────────

export async function syncPaymentPosting(tx: Tx, paymentId: string, userId?: string | null) {
  const p = await tx.payment.findUnique({
    where: { id: paymentId },
    include: { allocations: { select: { amount: true, document: { select: { number: true } }, purchaseBill: { select: { number: true } } }, orderBy: { createdAt: "asc" } } },
  });
  if (!p) return;
  const start = await booksFrom(tx);
  const date = istDate(p.paidAt);
  const source = { sourceType: "payment", sourceId: p.id };
  // The ledger shows one credit for the whole payment (never once per invoice), with where it went.
  const against = p.allocations
    .map((a) => ({ n: a.document?.number ?? a.purchaseBill?.number, amount: a.amount.toString() }))
    .filter((a) => !!a.n)
    .map((a) => `${a.n} ${formatINR(a.amount)}`)
    .join(" · ");
  if (p.voidedAt || !p.accountId || !inBooks(date, start)) {
    await reconcile(tx, source, null, p.voidedAt ? "Payment voided" : "Payment no longer in the books", userId);
    return;
  }
  const amount = money(dec(p.amount.toString()));
  const k = p.direction === "RECEIVED" ? 1 : -1; // money into the bank/cash account
  const L = new Lines({ paymentId: p.id });
  L.add(p.accountId, amount.times(k));
  if (p.customerId) L.add(await systemAccountId("AR"), amount.times(-k), { customerId: p.customerId });
  else if (p.vendorId) L.add(await systemAccountId("AP"), amount.times(-k), { vendorId: p.vendorId });
  await reconcile(
    tx,
    source,
    {
      voucherType: p.direction === "RECEIVED" ? "RECEIPT" : "PAYMENT",
      date,
      outletId: p.outletId,
      narration: p.notes?.split("\n")[0] || (against ? `Against ${against}` : null),
      reference: p.reference ?? p.number,
      lines: L.build(),
    },
    "Payment edited",
    userId,
  );
}

/**
 * Default bank/cash account for a payment method: cash to the outlet's own till
 * (or the main cash account), the rest to the outlet's bank account (or the main bank).
 */
export async function defaultAccountFor(method: string, outletId?: string | null, db: Tx | typeof prisma = prismaClient): Promise<string> {
  const kind = method === "CASH" ? "CASH" : "BANK";
  if (outletId) {
    const own = await db.account.findFirst({ where: { outletId, kind, active: true }, orderBy: { code: "asc" }, select: { id: true } });
    if (own) return own.id;
  }
  return systemAccountId(method === "CASH" ? "CASH" : "BANK_DEFAULT");
}

// ─── Purchase bills, expenses and purchase debit notes ──────────────────────

const VOUCHER_FOR_BILL: Record<string, VoucherType> = { PURCHASE: "PURCHASE", EXPENSE: "EXPENSE", DEBIT_NOTE: "DEBIT_NOTE" };

export async function syncBillPosting(tx: Tx, billId: string, userId?: string | null) {
  const bill = await tx.purchaseBill.findUnique({ where: { id: billId }, include: { items: true } });
  if (!bill) return;
  const start = await booksFrom(tx);
  const date = fromDbDate(bill.billDate);
  const source = { sourceType: "purchaseBill", sourceId: bill.id };
  const live = bill.status !== "DRAFT" && bill.status !== "CANCELLED";
  if (!live || !inBooks(date, start) || dec(bill.grandTotal.toString()).isZero()) {
    await reconcile(tx, source, null, bill.status === "CANCELLED" ? `${bill.number} cancelled` : `${bill.number} no longer in the books`, userId);
    return;
  }

  const k = bill.kind === "DEBIT_NOTE" ? -1 : 1; // +1: expense/asset up, payable up
  const L = new Lines({ purchaseBillId: bill.id });
  const purchases = await systemAccountId(bill.kind === "DEBIT_NOTE" ? "PURCHASE_RETURNS" : "PURCHASES");
  for (const it of bill.items) {
    // Debit notes return goods to "Purchase returns"; expense lines go back to their own account.
    const account = it.accountId ?? purchases;
    L.add(account, money(dec(it.taxableAmount.toString())).times(k));
  }
  const cgst = money(dec(bill.cgstTotal.toString()));
  const sgst = money(dec(bill.sgstTotal.toString()));
  const igst = money(dec(bill.igstTotal.toString()));
  L.add(await systemAccountId("INPUT_CGST"), cgst.times(k));
  L.add(await systemAccountId("INPUT_SGST"), sgst.times(k));
  L.add(await systemAccountId("INPUT_IGST"), igst.times(k));
  if (bill.reverseCharge) {
    // Reverse charge: we owe the GST to the government, not to the vendor; input credit and output liability.
    L.add(await systemAccountId("OUTPUT_CGST"), cgst.times(-k));
    L.add(await systemAccountId("OUTPUT_SGST"), sgst.times(-k));
    L.add(await systemAccountId("OUTPUT_IGST"), igst.times(-k));
  }
  L.add(await systemAccountId("ROUND_OFF"), money(dec(bill.roundOff.toString())).times(k));
  const grand = money(dec(bill.grandTotal.toString()));
  if (bill.vendorId) L.add(await systemAccountId("AP"), grand.times(-k), { vendorId: bill.vendorId });
  else if (bill.paidFromAccountId) L.add(bill.paidFromAccountId, grand.times(-k));
  else return; // validated on approval: a bill without a vendor must say where it was paid from

  await reconcile(
    tx,
    source,
    {
      voucherType: VOUCHER_FOR_BILL[bill.kind]!,
      date,
      outletId: bill.outletId,
      narration: `${bill.number}${bill.vendorInvoiceNumber ? ` · vendor invoice ${bill.vendorInvoiceNumber}` : ""}`,
      reference: bill.vendorInvoiceNumber ?? bill.number,
      lines: L.build(),
    },
    `${bill.number} edited`,
    userId,
  );
}

// ─── Opening balances ────────────────────────────────────────────────────────

export type OpeningKind = "account" | "customer" | "vendor" | "stock";

/**
 * Sets one opening balance (signed: + debit / − credit) against Opening Balance
 * Adjustment. Outlet dimension: an outlet's own till or bank account carries that
 * outlet; stock is entered per outlet ("stock", id = outlet id); customers, vendors
 * and shared accounts stay at organisation level, so nothing is counted twice when
 * outlets are added up.
 */
export async function setOpeningBalance(tx: Tx, kind: OpeningKind, id: string, signed: string, openingDate: string, userId?: string | null) {
  const amount = money(dec(signed));
  const source = { sourceType: "opening", sourceId: `${kind}:${id}` };
  if (amount.isZero()) {
    await reconcile(tx, source, null, "Opening balance cleared", userId);
    return;
  }
  const L = new Lines();
  let outletId: string | null = null;
  if (kind === "customer") L.add(await systemAccountId("AR"), amount, { customerId: id });
  else if (kind === "vendor") L.add(await systemAccountId("AP"), amount, { vendorId: id });
  else if (kind === "stock") {
    L.add(await systemAccountId("STOCK"), amount);
    outletId = id;
  } else {
    L.add(id, amount);
    outletId = (await tx.account.findUnique({ where: { id }, select: { outletId: true } }))?.outletId ?? null;
  }
  L.add(await systemAccountId("OPENING_BALANCE"), amount.neg());
  await reconcile(tx, source, { voucherType: "OPENING", date: openingDate, outletId, narration: kind === "stock" ? "Opening stock" : "Opening balance", lines: L.build() }, "Opening balance changed", userId);
}

// ─── Labour ──────────────────────────────────────────────────────────────────
//
// Approved payroll:      Dr Wages: Regular Labour (outlet)  Cr Wages Payable
// Completed job:         Dr Contract Labour (outlet)        Cr Wages Payable
// Wage payment:          Dr Wages Payable                   Cr cash/bank
// Advance:               Dr Advances to Labour              Cr cash/bank
// Advance recovered:     Dr Wages Payable                   Cr Advances to Labour
// Each is one entry per source record, reversed when cancelled or voided.

export async function syncPayrollPosting(tx: Tx, payrollId: string, userId?: string | null) {
  const p = await tx.labourPayroll.findUnique({ where: { id: payrollId }, include: { worker: { select: { name: true, code: true } } } });
  if (!p) return;
  const date = fromDbDate(p.periodTo);
  const source = { sourceType: "labourPayroll", sourceId: p.id };
  const total = money(dec(p.total.toString()));
  if (p.status !== "APPROVED" || total.isZero() || !inBooks(date, await booksFrom(tx))) {
    await reconcile(tx, source, null, p.status === "CANCELLED" ? `Payroll ${p.number} cancelled` : `Payroll ${p.number} not in the books`, userId);
    return;
  }
  const L = new Lines();
  L.add(await systemAccountId("LABOUR_WAGES"), total);
  L.add(await systemAccountId("WAGES_PAYABLE"), total.neg());
  await reconcile(
    tx,
    source,
    { voucherType: "JOURNAL", date, outletId: p.outletId, narration: `Wages ${p.number} · ${p.worker.code} ${p.worker.name}, ${fromDbDate(p.periodFrom)} to ${date}`, reference: p.number, lines: L.build() },
    "Payroll changed",
    userId,
  );
}

export async function syncLabourJobPosting(tx: Tx, jobId: string, userId?: string | null) {
  const j = await tx.labourJob.findUnique({ where: { id: jobId }, include: { workers: { select: { amount: true } } } });
  if (!j) return;
  const date = fromDbDate(j.date);
  const source = { sourceType: "labourJob", sourceId: j.id };
  const total = money(j.workers.reduce((s, w) => s.plus(dec(w.amount.toString())), new D(0)));
  if (j.status !== "COMPLETED" || total.isZero() || !inBooks(date, await booksFrom(tx))) {
    await reconcile(tx, source, null, j.status === "CANCELLED" ? `Job ${j.number} cancelled` : `Job ${j.number} not in the books`, userId);
    return;
  }
  const L = new Lines();
  L.add(await systemAccountId("LABOUR_CONTRACT"), total);
  L.add(await systemAccountId("WAGES_PAYABLE"), total.neg());
  await reconcile(tx, source, { voucherType: "JOURNAL", date, outletId: j.outletId, narration: `Labour job ${j.number} · ${j.title}`, reference: j.number, lines: L.build() }, "Job changed", userId);
}

export async function syncLabourPaymentPosting(tx: Tx, paymentId: string, userId?: string | null) {
  const p = await tx.labourPayment.findUnique({ where: { id: paymentId }, include: { worker: { select: { name: true, code: true } } } });
  if (!p) return;
  const date = fromDbDate(p.paidAt);
  const source = { sourceType: "labourPayment", sourceId: p.id };
  if (p.voidedAt || !inBooks(date, await booksFrom(tx))) {
    await reconcile(tx, source, null, p.voidedAt ? `Labour payment ${p.number} voided` : "Labour payment not in the books", userId);
    return;
  }
  const amount = money(dec(p.amount.toString()));
  const L = new Lines();
  L.add(await systemAccountId(p.kind === "ADVANCE" ? "LABOUR_ADVANCE" : "WAGES_PAYABLE"), amount);
  L.add(p.accountId, amount.neg());
  await reconcile(
    tx,
    source,
    { voucherType: "PAYMENT", date, outletId: p.outletId, narration: `${p.kind === "ADVANCE" ? "Advance to" : "Wages paid to"} ${p.worker.code} ${p.worker.name}`, reference: p.reference ?? p.number, lines: L.build() },
    "Labour payment changed",
    userId,
  );
}

/** An advance recovered from wages (an allocation on an advance payment), dated when recovered. */
export async function syncAdvanceRecoveryPosting(tx: Tx, allocationId: string, userId?: string | null) {
  const a = await tx.labourPaymentAllocation.findUnique({ where: { id: allocationId }, include: { payment: { include: { worker: { select: { name: true, code: true } } } } } });
  if (!a) return;
  const source = { sourceType: "labourAdvanceRecovery", sourceId: a.id };
  const date = istDate(a.createdAt);
  if (a.payment.kind !== "ADVANCE" || a.payment.voidedAt || !inBooks(date, await booksFrom(tx))) {
    await reconcile(tx, source, null, "Advance recovery undone", userId);
    return;
  }
  const amount = money(dec(a.amount.toString()));
  const L = new Lines();
  L.add(await systemAccountId("WAGES_PAYABLE"), amount);
  L.add(await systemAccountId("LABOUR_ADVANCE"), amount.neg());
  await reconcile(
    tx,
    source,
    { voucherType: "JOURNAL", date, outletId: a.payment.outletId, narration: `Advance ${a.payment.number} recovered from wages · ${a.payment.worker.code} ${a.payment.worker.name}`, reference: a.payment.number, lines: L.build() },
    "Advance recovery changed",
    userId,
  );
}
