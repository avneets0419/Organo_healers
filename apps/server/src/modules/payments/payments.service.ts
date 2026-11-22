import type { PaymentMethod, Prisma } from "@prisma/client";
import { D, dec, formatINR, money, PAYMENT_METHOD_LABEL, type MoneyMovementInput } from "@organo/shared";
import { logActivity } from "../../lib/activity";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { defaultOutlet, type OutletScope } from "../../lib/outlets";
import { prisma, type Tx } from "../../lib/prisma";
import { fromDbDate, reserveVoucherNumber } from "../accounting/engine";
import { defaultAccountFor, issuedDocuments, istDate, syncPaymentPosting } from "../accounting/posting";
import { syncCustomerStatus } from "../customers/customer-status";
import { refreshPaymentStatus } from "../documents/documents.service";
import { refreshBillStatus } from "../purchases/bills.service";
import { notificationSelect, queuePaymentReceipt } from "../notifications/payment-notifications";

/** Payments are stored at noon India time on their date, so the date never shifts with time zones. */
export const paidAtFromDate = (date: string) => new Date(`${date}T12:00:00+05:30`);

export const paymentInclude = {
  customer: { select: { id: true, name: true } },
  vendor: { select: { id: true, name: true } },
  account: { select: { id: true, code: true, name: true, kind: true } },
  recordedBy: { select: { name: true } },
  allocations: {
    include: {
      document: { select: { id: true, number: true, type: true, grandTotal: true, balanceDue: true, status: true, outletId: true } },
      purchaseBill: { select: { id: true, number: true, vendorInvoiceNumber: true, grandTotal: true } },
    },
  },
  notifications: { select: notificationSelect, orderBy: { channel: "asc" } },
} satisfies Prisma.PaymentInclude;

export interface RecordOptions {
  /** Same key again (a retried or double-clicked submission) returns the first payment. */
  idempotencyKey?: string | null;
}

/** The payment already recorded under this key, if any. */
export async function paymentForKey(key: string | null | undefined, db: Tx | typeof prisma = prisma) {
  if (!key) return null;
  return db.payment.findUnique({ where: { idempotencyKey: key }, include: paymentInclude });
}

async function assertMoneyAccount(tx: Tx, accountId: string, outletId: string) {
  const a = await tx.account.findUnique({ where: { id: accountId } });
  if (!a || (a.kind !== "BANK" && a.kind !== "CASH")) throw ApiError.badRequest("Choose a bank or cash account");
  if (!a.active) throw ApiError.badRequest(`${a.name} is inactive`);
  // An outlet's till or bank account only takes that outlet's money; shared accounts take anyone's.
  if (a.outletId && a.outletId !== outletId) throw ApiError.badRequest(`${a.name} belongs to another outlet`);
}

/** Outlet a payment belongs to when the caller didn't say: its first invoice's or bill's. */
async function outletFor(tx: Tx, input: Pick<MoneyMovementInput, "outletId" | "allocations">): Promise<string> {
  if (input.outletId) return input.outletId;
  const first = input.allocations[0];
  if (first?.documentId) return (await tx.document.findUniqueOrThrow({ where: { id: first.documentId }, select: { outletId: true } })).outletId;
  if (first?.purchaseBillId) return (await tx.purchaseBill.findUniqueOrThrow({ where: { id: first.purchaseBillId }, select: { outletId: true } })).outletId;
  return (await defaultOutlet(tx)).id;
}

/**
 * Row-locks the invoices and bills a payment is about to settle, until the
 * transaction ends. Two cashiers paying the same invoice at once queue here, and
 * the second one's balance check sees the first one's payment. Ids are locked in
 * a fixed order so two multi-invoice payments can't deadlock each other.
 */
async function lockTargets(tx: Tx, allocations: Array<{ documentId?: string | null; purchaseBillId?: string | null }>) {
  const docs = [...new Set(allocations.map((a) => a.documentId).filter((v): v is string => !!v))].sort();
  const bills = [...new Set(allocations.map((a) => a.purchaseBillId).filter((v): v is string => !!v))].sort();
  if (docs.length) await tx.$queryRaw`SELECT "id" FROM "Document" WHERE "id" = ANY(${docs}) ORDER BY "id" FOR UPDATE`;
  if (bills.length) await tx.$queryRaw`SELECT "id" FROM "PurchaseBill" WHERE "id" = ANY(${bills}) ORDER BY "id" FOR UPDATE`;
}

/** Checks each allocation targets an open document of this party and doesn't exceed its balance. */
async function validateAllocations(tx: Tx, input: Pick<MoneyMovementInput, "direction" | "customerId" | "vendorId" | "allocations">, excludePaymentId?: string) {
  const keys = input.allocations.map((a) => a.documentId ?? `bill:${a.purchaseBillId}`);
  if (new Set(keys).size !== keys.length) throw ApiError.badRequest("An invoice appears twice in this payment");
  await lockTargets(tx, input.allocations);
  for (const a of input.allocations) {
    if (!!a.documentId === !!a.purchaseBillId) throw ApiError.badRequest("Each allocation is to one invoice or one bill");
    if (a.documentId) {
      if (input.direction !== "RECEIVED" || !input.customerId) throw ApiError.badRequest("Invoices are settled by money received from the customer");
      const d = await tx.document.findUnique({ where: { id: a.documentId } });
      if (!d || d.customerId !== input.customerId) throw ApiError.badRequest("Invoice not found for this customer");
      if (d.type !== "INVOICE" && d.type !== "DEBIT_NOTE") throw ApiError.badRequest(`${d.number} doesn't take payments`);
      if (d.status === "CANCELLED") throw ApiError.badRequest(`${d.number} is cancelled`);
      const already = await tx.paymentAllocation.aggregate({ where: { documentId: d.id, payment: { voidedAt: null }, ...(excludePaymentId ? { paymentId: { not: excludePaymentId } } : {}) }, _sum: { amount: true } });
      const open = d.grandTotal.minus(d.creditedTotal).minus(already._sum.amount ?? 0);
      if (dec(a.amount).gt(dec(open.toString()))) throw ApiError.badRequest(`${formatINR(a.amount)} is more than ${d.number}'s balance of ${formatINR(open.toString())}`);
    } else if (a.purchaseBillId) {
      if (input.direction !== "PAID" || !input.vendorId) throw ApiError.badRequest("Bills are settled by money paid to the vendor");
      const b = await tx.purchaseBill.findUnique({ where: { id: a.purchaseBillId } });
      if (!b || b.vendorId !== input.vendorId) throw ApiError.badRequest("Bill not found for this vendor");
      if (b.status === "DRAFT" || b.status === "CANCELLED" || b.kind === "DEBIT_NOTE") throw ApiError.badRequest(`${b.number} isn't an approved bill`);
      const already = await tx.paymentAllocation.aggregate({ where: { purchaseBillId: b.id, payment: { voidedAt: null }, ...(excludePaymentId ? { paymentId: { not: excludePaymentId } } : {}) }, _sum: { amount: true } });
      const open = b.grandTotal.minus(b.debitedTotal).minus(already._sum.amount ?? 0);
      if (dec(a.amount).gt(dec(open.toString()))) throw ApiError.badRequest(`${formatINR(a.amount)} is more than ${b.number}'s balance of ${formatINR(open.toString())}`);
    }
  }
}

async function refreshTargets(tx: Tx, allocations: Array<{ documentId: string | null; purchaseBillId: string | null }>, userId?: string | null) {
  for (const a of allocations) {
    if (a.documentId) await refreshPaymentStatus(tx, a.documentId, userId);
    if (a.purchaseBillId) await refreshBillStatus(tx, a.purchaseBillId, userId);
  }
}

/** Receipt from a customer, payment to a vendor, or a refund either way. */
export async function recordMoney(input: MoneyMovementInput, userId?: string | null, tx0?: Tx, opts: RecordOptions = {}) {
  const run = async (tx: Tx) => {
    const outletId = await outletFor(tx, input);
    await assertMoneyAccount(tx, input.accountId, outletId);
    if (input.customerId && !(await tx.customer.findUnique({ where: { id: input.customerId } }))) throw ApiError.badRequest("Customer not found");
    if (input.vendorId && !(await tx.vendor.findUnique({ where: { id: input.vendorId } }))) throw ApiError.badRequest("Vendor not found");
    await validateAllocations(tx, input);
    const number = await reserveVoucherNumber(tx, input.direction === "RECEIVED" ? "RCT" : "PAY", input.paidAt);
    const payment = await tx.payment.create({
      data: {
        number,
        outletId,
        direction: input.direction,
        customerId: input.customerId ?? null,
        vendorId: input.vendorId ?? null,
        accountId: input.accountId,
        amount: input.amount,
        method: input.method as PaymentMethod,
        reference: input.reference,
        notes: input.notes,
        paidAt: paidAtFromDate(input.paidAt),
        recordedById: userId ?? null,
        idempotencyKey: opts.idempotencyKey ?? null,
        // Older screens read the single invoice from documentId.
        documentId: input.allocations.length === 1 && input.allocations[0]!.documentId ? input.allocations[0]!.documentId : null,
        allocations: { create: input.allocations.map((a) => ({ documentId: a.documentId ?? null, purchaseBillId: a.purchaseBillId ?? null, amount: a.amount })) },
      },
      include: { allocations: true },
    });
    await refreshTargets(tx, payment.allocations, userId);
    await syncPaymentPosting(tx, payment.id, userId);
    const allocated = payment.allocations.reduce((s, a) => s.plus(dec(a.amount.toString())), new D(0));
    const advance = money(dec(input.amount)).minus(allocated);
    if (input.customerId) {
      await logActivity(tx, {
        type: input.direction === "RECEIVED" ? "PAYMENT_RECEIVED" : "NOTE",
        description:
          input.direction === "RECEIVED"
            ? `${formatINR(input.amount)} received by ${PAYMENT_METHOD_LABEL[input.method]} (${number})${advance.gt(0) ? `, ${formatINR(advance.toFixed(2))} kept as advance` : ""}`
            : `${formatINR(input.amount)} refunded by ${PAYMENT_METHOD_LABEL[input.method]} (${number})`,
        customerId: input.customerId,
        entityType: "payment",
        entityId: payment.id,
        metadata: { amount: input.amount, number },
        userId,
      });
      await syncCustomerStatus(tx, input.customerId);
    }
    // Receipt rows commit (or roll back) with the payment; they are sent after the commit.
    if (input.direction === "RECEIVED" && input.customerId && input.notifyCustomer !== false) await queuePaymentReceipt(tx, payment.id);
    await audit(tx, {
      action: "payment.recorded",
      entityType: "payment",
      entityId: payment.id,
      after: { number, direction: input.direction, amount: input.amount, accountId: input.accountId, allocations: input.allocations },
      userId,
    });
    return payment;
  };
  const payment = tx0 ? await run(tx0) : await prisma.$transaction(run, { timeout: 20_000 });
  return (tx0 ?? prisma).payment.findUniqueOrThrow({ where: { id: payment.id }, include: paymentInclude });
}

/** The older "record payment on this invoice" flow: a receipt fully allocated to one invoice. */
export async function recordInvoicePayment(
  documentId: string,
  data: { amount: string; method: string; reference?: string | null; notes?: string | null; paidAt: Date; accountId?: string | null; notifyCustomer?: boolean },
  userId?: string | null,
  opts: RecordOptions = {},
) {
  return prisma.$transaction(
    async (tx) => {
      const doc = await tx.document.findUnique({ where: { id: documentId } });
      if (!doc) throw ApiError.notFound("Invoice");
      if (doc.type !== "INVOICE" && doc.type !== "DEBIT_NOTE") throw ApiError.badRequest("Payments are recorded against invoices. Convert the proforma first.");
      if (doc.status === "CANCELLED") throw ApiError.conflict("This invoice is cancelled");
      if (dec(data.amount).gt(dec(doc.balanceDue.toString()))) throw ApiError.badRequest(`Amount is more than the balance due (${formatINR(doc.balanceDue.toString())})`);
      // Money for an invoice is taken in at the invoice's outlet (its till by default).
      const accountId = data.accountId ?? (await defaultAccountFor(data.method, doc.outletId));
      const p = await recordMoney(
        {
          direction: "RECEIVED",
          outletId: doc.outletId,
          customerId: doc.customerId,
          vendorId: null,
          accountId,
          amount: data.amount,
          method: data.method as MoneyMovementInput["method"],
          reference: data.reference ?? null,
          notes: data.notes ?? null,
          paidAt: istDate(data.paidAt),
          allocations: [{ documentId, purchaseBillId: null, amount: data.amount }],
          notifyCustomer: data.notifyCustomer ?? true,
          keepAdvance: false,
        },
        userId,
        tx,
        opts,
      );
      await tx.payment.update({ where: { id: p.id }, data: { documentId } });
      return p;
    },
    { timeout: 20_000 },
  );
}

/** Allocates an advance (unallocated part of a payment) to open invoices or bills. No journal change. */
export async function allocatePayment(id: string, allocations: MoneyMovementInput["allocations"], userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    // Two people applying the same advance at once: the second waits and sees what's left.
    await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${id} FOR UPDATE`;
    const p = await tx.payment.findUnique({ where: { id }, include: { allocations: true } });
    if (!p) throw ApiError.notFound("Payment");
    if (p.voidedAt) throw ApiError.conflict("This payment was voided");
    const used = p.allocations.reduce((s, a) => s.plus(dec(a.amount.toString())), new D(0));
    const adding = allocations.reduce((s, a) => s.plus(dec(a.amount)), new D(0));
    if (used.plus(adding).gt(dec(p.amount.toString()))) throw ApiError.badRequest(`Only ${formatINR(dec(p.amount.toString()).minus(used).toFixed(2))} of this payment is unallocated`);
    await validateAllocations(tx, { direction: p.direction, customerId: p.customerId, vendorId: p.vendorId, allocations });
    await tx.paymentAllocation.createMany({ data: allocations.map((a) => ({ paymentId: id, documentId: a.documentId ?? null, purchaseBillId: a.purchaseBillId ?? null, amount: a.amount })) });
    await refreshTargets(tx, allocations.map((a) => ({ documentId: a.documentId ?? null, purchaseBillId: a.purchaseBillId ?? null })), userId);
    await audit(tx, { action: "payment.allocated", entityType: "payment", entityId: id, after: { allocations }, userId });
    return tx.payment.findUniqueOrThrow({ where: { id }, include: paymentInclude });
  });
}

export async function voidPayment(id: string, reason: string, userId?: string | null) {
  return prisma.$transaction(
    async (tx) => {
      const pay = await tx.payment.findUnique({ where: { id }, include: { allocations: { include: { document: { select: { number: true } } } } } });
      if (!pay) throw ApiError.notFound("Payment");
      if (pay.voidedAt) throw ApiError.conflict("Payment already voided");
      const v = await tx.payment.update({ where: { id }, data: { voidedAt: new Date(), notes: [pay.notes, `Voided: ${reason}`].filter(Boolean).join("\n") } });
      // A receipt not yet sent is dropped; one already sent stays as it was (no reversal message).
      await tx.paymentNotification.updateMany({ where: { paymentId: id, status: { in: ["PENDING", "FAILED"] } }, data: { status: "SKIPPED", errorMessage: "Payment voided before the receipt was sent", nextAttemptAt: null } });
      await refreshTargets(tx, pay.allocations, userId);
      await syncPaymentPosting(tx, id, userId);
      if (pay.customerId) {
        const docs = pay.allocations.map((a) => a.document?.number).filter(Boolean).join(", ");
        await logActivity(tx, {
          type: "PAYMENT_VOIDED",
          description: `Payment of ${formatINR(pay.amount.toString())}${docs ? ` on ${docs}` : ""} voided: ${reason}`,
          customerId: pay.customerId,
          documentId: pay.allocations[0]?.documentId ?? pay.documentId,
          entityType: "payment",
          entityId: id,
          userId,
          touchCustomer: false,
        });
        await syncCustomerStatus(tx, pay.customerId);
      }
      await audit(tx, { action: "payment.voided", entityType: "payment", entityId: id, before: { voided: false }, after: { voided: true, reason }, userId });
      return v;
    },
    { timeout: 20_000 },
  );
}

/** What a party owes or is owed, document by document, plus unallocated advances. */
/** Open invoices/bills and unused advances of one party, within the outlets the caller may see. */
export async function openItems(party: { customerId?: string; vendorId?: string; excludeDocumentId?: string }, scope: OutletScope = null) {
  const inScope = scope ? { outletId: { in: scope } } : {};
  if (party.customerId) {
    const [docs, advances] = await Promise.all([
      prisma.document.findMany({
        // Issued invoices and debit notes only: proformas and quotations are not receivables,
        // and an unfinalised draft isn't owed yet. The invoice being billed now is left out.
        where: {
          customerId: party.customerId,
          ...inScope,
          type: { in: ["INVOICE", "DEBIT_NOTE"] },
          ...issuedDocuments(["PAID"]),
          balanceDue: { gt: 0 },
          ...(party.excludeDocumentId ? { id: { not: party.excludeDocumentId } } : {}),
        },
        orderBy: [{ issueDate: "asc" }, { number: "asc" }],
        select: { id: true, number: true, type: true, issueDate: true, dueDate: true, grandTotal: true, amountPaid: true, creditedTotal: true, balanceDue: true, status: true, outletId: true, outlet: { select: { name: true } } },
      }),
      unallocated({ customerId: party.customerId }, scope),
    ]);
    return {
      items: docs.map((d) => ({
        kind: "document" as const,
        id: d.id,
        number: d.number,
        date: istDate(d.issueDate),
        dueDate: d.dueDate ? istDate(d.dueDate) : null,
        total: d.grandTotal.toString(),
        paid: d.amountPaid.toString(),
        credited: d.creditedTotal.toString(),
        balance: d.balanceDue.toString(),
        status: d.status,
        outletId: d.outletId,
        outletName: d.outlet.name,
      })),
      advances,
    };
  }
  const [bills, advances] = await Promise.all([
    prisma.purchaseBill.findMany({
      where: { vendorId: party.vendorId, ...inScope, kind: { not: "DEBIT_NOTE" }, status: { in: ["POSTED", "PARTIALLY_PAID"] }, balanceDue: { gt: 0 } },
      orderBy: { billDate: "asc" },
      select: { id: true, number: true, vendorInvoiceNumber: true, billDate: true, dueDate: true, grandTotal: true, balanceDue: true, status: true },
    }),
    unallocated({ vendorId: party.vendorId }, scope),
  ]);
  return {
    items: bills.map((b) => ({ kind: "bill" as const, id: b.id, number: b.vendorInvoiceNumber ? `${b.number} · ${b.vendorInvoiceNumber}` : b.number, date: fromDbDate(b.billDate), dueDate: b.dueDate ? fromDbDate(b.dueDate) : null, total: b.grandTotal.toString(), balance: b.balanceDue.toString(), status: b.status })),
    advances,
  };
}

async function unallocated(party: { customerId?: string; vendorId?: string }, scope: OutletScope = null) {
  const pays = await prisma.payment.findMany({
    where: { ...party, ...(scope ? { outletId: { in: scope } } : {}), voidedAt: null, direction: party.customerId ? "RECEIVED" : "PAID" },
    include: { allocations: { select: { amount: true } } },
    orderBy: { paidAt: "asc" },
  });
  return pays
    .map((p) => ({ id: p.id, number: p.number, date: istDate(p.paidAt), amount: p.amount.toString(), unallocated: dec(p.amount.toString()).minus(p.allocations.reduce((s, a) => s.plus(dec(a.amount.toString())), new D(0))).toFixed(2) }))
    .filter((p) => dec(p.unallocated).gt(0));
}
