import { PAYMENT_METHOD_LABEL, type PaymentMethod } from "./enums";
import { dec, formatINR } from "./money";
import { formatDisplayDate } from "./templates";

/**
 * Payment receipt sent to a customer after a payment is recorded. The data is
 * frozen inside the payment's transaction (balances before and after), so the
 * message says exactly what the books say, and a retry sends the same thing.
 */
export interface PaymentReceiptAllocation {
  documentId: string;
  number: string;
  /** Invoice total. */
  total: string;
  /** Still owed on this invoice just before this payment. */
  before: string;
  /** Part of this payment applied to this invoice. */
  amount: string;
  /** Still owed after this payment. */
  after: string;
}

export interface PaymentReceiptData {
  businessName: string;
  customerName: string;
  paymentNumber: string | null;
  amount: string;
  method: PaymentMethod;
  /** ISO timestamp of the payment date. */
  paidAt: string;
  reference: string | null;
  allocations: PaymentReceiptAllocation[];
  /** Part of the payment not applied to any invoice (kept as an advance). */
  advance: string;
  /** Public link to the invoice, when the payment settles exactly one. */
  link?: string | null;
  /** Everything the customer still owes across all their invoices after this payment (older receipts: absent). */
  customerOutstanding?: string | null;
}

export type ReceiptKind = "FULL" | "PARTIAL" | "MULTIPLE" | "ADVANCE";

export function receiptKind(r: PaymentReceiptData): ReceiptKind {
  if (r.allocations.length === 0) return "ADVANCE";
  if (r.allocations.length > 1) return "MULTIPLE";
  return dec(r.allocations[0]!.after).lte(0) ? "FULL" : "PARTIAL";
}

const inr = (v: string) => formatINR(v, { alwaysPaise: !dec(v).isInteger() });

/** Total still owed across the invoices this payment touched. */
export function receiptRemaining(r: PaymentReceiptData): string {
  return r.allocations.reduce((s, a) => s.plus(dec(a.after)), dec(0)).toFixed(2);
}

/** "INV-2026-0012" or "INV-2026-0012, INV-2026-0013"; empty for an advance. */
/**
 * The customer's total still owed, when it says more than the invoice-wise
 * balances already do (other open invoices exist). Null otherwise.
 */
export function receiptAccountOutstanding(r: PaymentReceiptData): string | null {
  if (r.customerOutstanding == null) return null;
  return dec(r.customerOutstanding).eq(dec(receiptRemaining(r))) ? null : dec(r.customerOutstanding).toFixed(2);
}

export function receiptInvoiceList(r: PaymentReceiptData): string {
  return r.allocations.map((a) => a.number).join(", ");
}

/**
 * One line about where the money went. Never says "fully paid" unless the
 * invoice's balance after this payment is zero.
 */
export function receiptStatusLine(r: PaymentReceiptData): string {
  const kind = receiptKind(r);
  const adv = dec(r.advance).gt(0) ? ` ${inr(r.advance)} is kept as an advance on your account.` : "";
  if (kind === "ADVANCE") return `This payment is kept as an advance on your account and will be adjusted against your next invoice.`;
  if (kind === "FULL") return `Invoice ${r.allocations[0]!.number} is now fully paid.${adv}`;
  if (kind === "PARTIAL") {
    const a = r.allocations[0]!;
    return `This is a part payment. ${inr(a.after)} is still due on invoice ${a.number}.${adv}`;
  }
  const parts = r.allocations.map((a) => (dec(a.after).lte(0) ? `${a.number} ${inr(a.amount)} (fully paid)` : `${a.number} ${inr(a.amount)} (${inr(a.after)} still due)`));
  const account = receiptAccountOutstanding(r);
  return `Applied to: ${parts.join("; ")}.${adv}${account ? ` Total outstanding on your account: ${inr(account)}.` : ""}`;
}

export function receiptSubject(r: PaymentReceiptData): string {
  const inv = receiptInvoiceList(r);
  return inv ? `Payment Received - Invoice ${inv} | ${r.businessName}` : `Payment Received | ${r.businessName}`;
}

/** Ordered values for the approved WhatsApp template's {{1}}..{{7}} (see docs/payments/NOTIFICATIONS.md). */
export function receiptTemplateParams(r: PaymentReceiptData): string[] {
  // WhatsApp template parameters may not contain new lines, tabs or runs of spaces.
  const clean = (s: string) => s.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim() || "-";
  return [
    clean(r.customerName),
    clean(receiptInvoiceList(r) || "Advance payment"),
    clean(inr(r.amount)),
    clean(PAYMENT_METHOD_LABEL[r.method] + (r.reference ? ` (Ref ${r.reference})` : "")),
    clean(formatDisplayDate(r.paidAt)),
    clean(inr(receiptRemaining(r))),
    clean(receiptStatusLine(r)),
  ];
}

/** Plain-text receipt: the WhatsApp message (fallback chat) and the email's text part. */
export function receiptText(r: PaymentReceiptData): string {
  const lines = [
    `Hello ${r.customerName},`,
    "",
    "We have successfully received your payment.",
    "",
    "Payment details:",
    `- Business: ${r.businessName}`,
    ...(r.allocations.length ? [`- Invoice: ${receiptInvoiceList(r)}`] : []),
    `- Amount received: ${inr(r.amount)}`,
    `- Payment mode: ${PAYMENT_METHOD_LABEL[r.method]}`,
    ...(r.reference ? [`- Reference: ${r.reference}`] : []),
    `- Payment date: ${formatDisplayDate(r.paidAt)}`,
    ...(r.allocations.length === 1 ? [`- Outstanding before this payment: ${inr(r.allocations[0]!.before)}`] : []),
    ...(r.allocations.length > 1 ? ["", "Invoice-wise:", ...r.allocations.map((a) => `- ${a.number}: paid ${inr(a.amount)}, ${dec(a.after).lte(0) ? "fully paid" : `${inr(a.after)} still due`}`), ""] : []),
    ...(r.allocations.length ? [`- Remaining balance: ${inr(receiptRemaining(r))}`] : []),
    ...(receiptAccountOutstanding(r) ? [`- Total outstanding on your account: ${inr(receiptAccountOutstanding(r)!)}`] : []),
    ...(r.paymentNumber ? [`- Receipt no.: ${r.paymentNumber}`] : []),
    "",
    receiptStatusLine(r),
    "",
    "Thank you for your business!",
    "",
    r.businessName,
  ];
  return lines.join("\n");
}
