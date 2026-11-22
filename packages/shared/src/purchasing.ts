import { z } from "zod";
import { accountingDate } from "./accounting";
import { PAYMENT_METHODS } from "./enums";
import { checkGstin, splitGst } from "./gst";
import { D, dec, money, type Dec } from "./money";
import { decimalString, moneyInput, qtyInput, taxRateInput } from "./schemas";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const optionalGstin = z
  .string()
  .trim()
  .nullish()
  .transform((v) => (v ? v.replace(/\s+/g, "").toUpperCase() : null))
  .superRefine((v, ctx) => {
    if (!v) return;
    const c = checkGstin(v);
    if (!c.ok) ctx.addIssue({ code: "custom", message: `GSTIN: ${c.reason}` });
  });

const stateCode = z
  .string()
  .regex(/^[0-9]{2}$/, "Two-digit GST state code")
  .nullish()
  .transform((v) => v ?? null);

// ─── Bills ───────────────────────────────────────────────────────────────────

export const BILL_KINDS = ["PURCHASE", "EXPENSE", "DEBIT_NOTE"] as const;
export type BillKind = (typeof BILL_KINDS)[number];
export const BILL_KIND_LABEL: Record<BillKind, string> = { PURCHASE: "Purchase bill", EXPENSE: "Expense", DEBIT_NOTE: "Debit note" };

export const BILL_STATUSES = ["DRAFT", "POSTED", "PARTIALLY_PAID", "PAID", "CANCELLED"] as const;
export type BillStatus = (typeof BILL_STATUSES)[number];
export const BILL_STATUS_LABEL: Record<BillStatus, string> = {
  DRAFT: "Draft",
  POSTED: "Unpaid",
  PARTIALLY_PAID: "Partly paid",
  PAID: "Paid",
  CANCELLED: "Cancelled",
};

export interface BillLineInput {
  quantity: string;
  rate: string;
  discountAmount?: string | null;
  gstRate?: string | null;
}

export interface BillLineCalc {
  taxableAmount: string;
  cgst: string;
  sgst: string;
  igst: string;
  total: string;
}

/**
 * Bill maths, run identically in the browser (review screen) and on the server
 * (authoritative). Tax is per line, rounded to paise, split CGST/SGST or IGST.
 * The vendor's printed round-off is kept as entered so the total matches the paper.
 */
export function calculateBill(lines: BillLineInput[], opts: { interState: boolean; roundOff?: string | null }) {
  let subtotal = new D(0);
  let discountTotal = new D(0);
  let taxableTotal = new D(0);
  let cgstTotal = new D(0);
  let sgstTotal = new D(0);
  let igstTotal = new D(0);
  const out: BillLineCalc[] = lines.map((l) => {
    const gross = money(dec(l.quantity).times(dec(l.rate)));
    const discount = money(dec(l.discountAmount));
    const taxable = gross.minus(discount);
    const tax = money(taxable.times(dec(l.gstRate)).div(100));
    const { cgst, sgst, igst } = splitGst(tax, opts.interState);
    subtotal = subtotal.plus(gross);
    discountTotal = discountTotal.plus(discount);
    taxableTotal = taxableTotal.plus(taxable);
    cgstTotal = cgstTotal.plus(cgst);
    sgstTotal = sgstTotal.plus(sgst);
    igstTotal = igstTotal.plus(igst);
    return { taxableAmount: taxable.toFixed(2), cgst: cgst.toFixed(2), sgst: sgst.toFixed(2), igst: igst.toFixed(2), total: taxable.plus(tax).toFixed(2) };
  });
  const roundOff = money(dec(opts.roundOff));
  const taxTotal = cgstTotal.plus(sgstTotal).plus(igstTotal);
  const grandTotal = taxableTotal.plus(taxTotal).plus(roundOff);
  return {
    lines: out,
    totals: {
      subtotal: subtotal.toFixed(2),
      discountTotal: discountTotal.toFixed(2),
      taxableTotal: taxableTotal.toFixed(2),
      cgstTotal: cgstTotal.toFixed(2),
      sgstTotal: sgstTotal.toFixed(2),
      igstTotal: igstTotal.toFixed(2),
      taxTotal: taxTotal.toFixed(2),
      roundOff: roundOff.toFixed(2),
      grandTotal: grandTotal.toFixed(2),
    },
  };
}

/** Round-off that brings a total to the nearest rupee (what most printed bills do). */
export function rupeeRoundOff(exact: Dec): Dec {
  return exact.toDecimalPlaces(0, D.ROUND_HALF_UP).minus(exact);
}

export const billItemInput = z
  .object({
    productId: z.string().min(1).nullish(),
    accountId: z.string().min(1).nullish(),
    name: z.string().trim().min(1, "Item name is required").max(200),
    description: optionalText(500),
    hsnSac: optionalText(12),
    unit: optionalText(20),
    quantity: qtyInput,
    mrp: moneyInput.nullish(),
    rate: moneyInput,
    discountAmount: moneyInput.nullish(),
    gstRate: taxRateInput.default("0"),
  })
  .refine((i) => !(i.productId && i.accountId), "A line is either a stock item or an expense account, not both");

export const billInput = z.object({
  kind: z.enum(BILL_KINDS).default("PURCHASE"),
  /** Receiving outlet. Defaults to the outlet selected in the app. */
  outletId: z.string().min(1).nullish(),
  vendorId: z.string().min(1).nullish(),
  vendorInvoiceNumber: optionalText(60),
  billDate: accountingDate,
  dueDate: accountingDate.nullish(),
  placeOfSupply: stateCode,
  reverseCharge: z.boolean().default(false),
  roundOff: decimalString({ min: -100, max: 100 }).nullish(),
  originalBillId: z.string().min(1).nullish(),
  customerId: z.string().min(1).nullish(),
  paidFromAccountId: z.string().min(1).nullish(),
  paymentMethod: z.enum(PAYMENT_METHODS).nullish(),
  paymentReference: optionalText(80),
  notes: optionalText(2000),
  recurEvery: z.enum(["MONTHLY", "QUARTERLY", "YEARLY"]).nullish(),
  allowDuplicate: z.boolean().default(false),
  items: z.array(billItemInput).min(1, "Add at least one line").max(300),
});
export type BillInput = z.output<typeof billInput>;

export const billListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  kind: z.enum(BILL_KINDS).optional(),
  status: z.enum([...BILL_STATUSES, "UNPAID", "OVERDUE"] as const).optional(),
  vendorId: z.string().optional(),
  from: accountingDate.optional(),
  to: accountingDate.optional(),
  q: z.string().trim().max(80).optional(),
});

// ─── Vendors ─────────────────────────────────────────────────────────────────

export const vendorInput = z.object({
  name: z.string().trim().min(1, "Name is required").max(160),
  legalName: optionalText(200),
  gstin: optionalGstin,
  pan: optionalText(10),
  stateCode,
  billingAddress: optionalText(500),
  shippingAddress: optionalText(500),
  contactPerson: optionalText(120),
  phone: optionalText(20),
  email: z
    .string()
    .trim()
    .email("Enter a valid email")
    .nullish()
    .or(z.literal(""))
    .transform((v) => (v ? v.toLowerCase() : null)),
  bankName: optionalText(120),
  accountName: optionalText(120),
  accountNumber: optionalText(40),
  ifsc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "IFSC looks like HDFC0001234")
    .nullish()
    .or(z.literal(""))
    .transform((v) => v || null),
  upiId: optionalText(80),
  creditDays: z.coerce.number().int().min(0).max(365).nullish(),
  creditLimit: moneyInput.nullish(),
  paymentTerms: optionalText(300),
  notes: optionalText(2000),
  categoryId: z.string().min(1).nullish(),
  active: z.boolean().optional(),
});
export const vendorUpdateInput = vendorInput.partial();

export const vendorListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().trim().max(80).optional(),
  categoryId: z.string().optional(),
  active: z.enum(["true", "false", "all"]).default("true"),
});

export const vendorCategoryInput = z.object({ name: z.string().trim().min(1).max(60) });

export const DEFAULT_VENDOR_CATEGORIES = [
  "Plant suppliers",
  "Nursery suppliers",
  "Pot suppliers",
  "Fertiliser suppliers",
  "Transportation",
  "Labour contractors",
  "Other suppliers",
];

// ─── Payments and receipts ───────────────────────────────────────────────────

export const paymentAllocationInput = z.object({
  documentId: z.string().min(1).nullish(),
  purchaseBillId: z.string().min(1).nullish(),
  amount: moneyInput.refine((v) => dec(v).gt(0), "Must be more than zero"),
});

export const moneyMovementInput = z
  .object({
    direction: z.enum(["RECEIVED", "PAID"]),
    outletId: z.string().min(1).nullish(),
    customerId: z.string().min(1).nullish(),
    vendorId: z.string().min(1).nullish(),
    accountId: z.string().min(1, "Choose the bank or cash account"),
    amount: moneyInput.refine((v) => dec(v).gt(0), "Must be more than zero"),
    method: z.enum(PAYMENT_METHODS),
    reference: optionalText(120),
    notes: optionalText(1000),
    paidAt: accountingDate,
    allocations: z.array(paymentAllocationInput).max(200).default([]),
    /** Send the customer a WhatsApp and email receipt after the payment is saved (money received only). */
    notifyCustomer: z.boolean().default(true),
    /**
     * false: the amount must be fully allocated (the POS collection screen). Nothing
     * is ever kept as an advance unless the person chose to (default true keeps the
     * Payments page's "receive an advance" flow).
     */
    keepAdvance: z.boolean().default(true),
  })
  .refine((p) => !!p.customerId !== !!p.vendorId, "Choose either a customer or a vendor")
  .refine((p) => {
    const total = p.allocations.reduce((s, a) => s.plus(dec(a.amount)), new D(0));
    return total.lte(dec(p.amount));
  }, "Allocations add up to more than the amount")
  .refine((p) => {
    const total = p.allocations.reduce((s, a) => s.plus(dec(a.amount)), new D(0));
    return p.keepAdvance || total.eq(dec(p.amount));
  }, "The amounts for each invoice must add up to the amount received")
  .refine((p) => {
    // The same invoice twice in one payment would let each line pass the balance check alone.
    const keys = p.allocations.map((a) => a.documentId ?? `bill:${a.purchaseBillId}`);
    return new Set(keys).size === keys.length;
  }, "An invoice appears twice in this payment");
export type MoneyMovementInput = z.output<typeof moneyMovementInput>;

export const moneyListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  direction: z.enum(["RECEIVED", "PAID"]).optional(),
  customerId: z.string().optional(),
  vendorId: z.string().optional(),
  accountId: z.string().optional(),
  from: accountingDate.optional(),
  to: accountingDate.optional(),
});

// ─── Opening balances ────────────────────────────────────────────────────────

/** Signed amount: positive = debit (owed to us / asset), negative = credit. */
export const openingBalanceInput = z.object({
  /** "stock": opening stock value of one outlet (id = outlet id). */
  kind: z.enum(["account", "customer", "vendor", "stock"]),
  id: z.string().min(1),
  amount: decimalString({ min: -999_999_999, max: 999_999_999 }),
});
export const openingBalancesInput = z.object({ items: z.array(openingBalanceInput).min(1).max(1000) });

// ─── Banking ─────────────────────────────────────────────────────────────────

export const bankDetailsInput = z.object({
  bankName: optionalText(120),
  accountHolder: optionalText(120),
  accountNumber: optionalText(40),
  ifsc: optionalText(11),
});

export const statementRowInput = z.object({
  date: accountingDate,
  description: z.string().trim().min(1).max(500),
  reference: optionalText(120),
  debit: moneyInput.default("0"),
  credit: moneyInput.default("0"),
  balance: decimalString({ min: -999_999_999_999, max: 999_999_999_999 }).nullish(),
});
export const statementImportInput = z.object({
  fileName: z.string().trim().min(1).max(200),
  fileHash: z.string().regex(/^[a-f0-9]{64}$/),
  rows: z.array(statementRowInput).min(1).max(5000),
});

export const bankMatchInput = z.object({
  statementLineId: z.string().min(1),
  journalLineIds: z.array(z.string().min(1)).min(1).max(20),
  note: optionalText(300),
});

// ─── Scanning ────────────────────────────────────────────────────────────────

/** One field as read from a page. `null` means not printed / not readable: never invented. */
const field = <T extends z.ZodTypeAny>(t: T) => z.object({ value: t.nullable(), confidence: z.number().min(0).max(1) });
const str = field(z.string());
const num = field(z.string()); // numbers travel as strings ("1,234.50" normalised later)

export const extractedLineSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  hsnSac: z.string().nullable(),
  quantity: z.string().nullable(),
  unit: z.string().nullable(),
  mrp: z.string().nullable(),
  rate: z.string().nullable(),
  discount: z.string().nullable(),
  taxableAmount: z.string().nullable(),
  gstRate: z.string().nullable(),
  cgst: z.string().nullable(),
  sgst: z.string().nullable(),
  igst: z.string().nullable(),
  total: z.string().nullable(),
  confidence: z.number().min(0).max(1),
});

export const extractedPageSchema = z.object({
  documentType: z.enum(["TAX_INVOICE", "BILL_OF_SUPPLY", "CASH_MEMO", "RECEIPT", "ESTIMATE", "DELIVERY_CHALLAN", "OTHER"]),
  language: z.string(),
  vendor: z.object({ name: str, gstin: str, address: str, phone: str, email: str }),
  invoice: z.object({
    number: str,
    date: str, // YYYY-MM-DD when the model can read it
    dueDate: str,
    poNumber: str,
    placeOfSupply: str,
    paymentTerms: str,
  }),
  lines: z.array(extractedLineSchema),
  totals: z.object({
    subtotal: num,
    discount: num,
    taxable: num,
    cgst: num,
    sgst: num,
    igst: num,
    otherCharges: num,
    roundOff: num,
    grandTotal: num,
    amountPaid: num,
    balanceDue: num,
  }),
  payment: z.object({ bankName: str, accountNumber: str, ifsc: str, upiId: str, reference: str }),
  notes: z.string().nullable(),
});
export type ExtractedPage = z.infer<typeof extractedPageSchema>;

export const ocrStartInput = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.string().max(100),
  fileSize: z.coerce.number().int().min(1).max(25 * 1024 * 1024),
  fileHash: z.string().regex(/^[a-f0-9]{64}$/, "Expected a SHA-256 fingerprint"),
  pageCount: z.coerce.number().int().min(1).max(10),
  force: z.boolean().default(false),
});

export const ocrPageInput = z.object({
  image: z
    .string()
    .regex(/^data:image\/(jpeg|png|webp);base64,/, "Expected an image")
    .max(4_000_000, "Page image is too large"),
  text: z.string().max(60_000).nullish(),
});

export const OCR_STATUS_LABEL: Record<string, string> = {
  UPLOADED: "Uploaded",
  QUEUED: "Queued",
  PROCESSING: "Reading",
  EXTRACTED: "Read",
  NEEDS_REVIEW: "Needs review",
  APPROVED: "Approved",
  POSTED: "Posted",
  FAILED: "Failed",
  DUPLICATE: "Duplicate",
};

/** "1,23,456.50" / "₹ 450" / "450.00 Cr" → "123456.50"; null when nothing numeric. */
export function parseAmount(v: string | null | undefined): string | null {
  if (v == null) return null;
  const cleaned = String(v).replace(/[₹,\s]|rs\.?|inr/gi, "");
  const m = /-?\d+(\.\d+)?/.exec(cleaned);
  if (!m) return null;
  return money(dec(m[0])).toFixed(2);
}
