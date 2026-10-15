import { z } from "zod";
import { D, dec, money, type Dec, type DecimalInput } from "./money";
import { moneyInput } from "./schemas";

// ─── Enums (mirror the Prisma enums) ─────────────────────────────────────────

export const ACCOUNT_NATURES = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"] as const;
export type AccountNature = (typeof ACCOUNT_NATURES)[number];

export const ACCOUNT_NATURE_LABEL: Record<AccountNature, string> = {
  ASSET: "Assets",
  LIABILITY: "Liabilities",
  EQUITY: "Equity",
  INCOME: "Income",
  EXPENSE: "Expenses",
};

/** Natural side of an account: assets and expenses grow with debits, the rest with credits. */
export function isDebitNature(nature: AccountNature): boolean {
  return nature === "ASSET" || nature === "EXPENSE";
}

export const ACCOUNT_KINDS = [
  "GENERAL",
  "BANK",
  "CASH",
  "RECEIVABLE",
  "PAYABLE",
  "STOCK",
  "SALES",
  "PURCHASES",
  "TAX_INPUT_CGST",
  "TAX_INPUT_SGST",
  "TAX_INPUT_IGST",
  "TAX_OUTPUT_CGST",
  "TAX_OUTPUT_SGST",
  "TAX_OUTPUT_IGST",
  "ROUND_OFF",
  "OPENING_BALANCE",
] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** Kinds a person may give a new account. The rest belong to system accounts. */
export const USER_ACCOUNT_KINDS = ["GENERAL", "BANK", "CASH"] as const satisfies readonly AccountKind[];

export const ACCOUNT_KIND_LABEL: Record<AccountKind, string> = {
  GENERAL: "General",
  BANK: "Bank",
  CASH: "Cash",
  RECEIVABLE: "Receivables (customers)",
  PAYABLE: "Payables (vendors)",
  STOCK: "Stock",
  SALES: "Sales",
  PURCHASES: "Purchases",
  TAX_INPUT_CGST: "Input CGST",
  TAX_INPUT_SGST: "Input SGST",
  TAX_INPUT_IGST: "Input IGST",
  TAX_OUTPUT_CGST: "Output CGST",
  TAX_OUTPUT_SGST: "Output SGST",
  TAX_OUTPUT_IGST: "Output IGST",
  ROUND_OFF: "Round off",
  OPENING_BALANCE: "Opening balance",
};

export const VOUCHER_TYPES = [
  "SALES",
  "PURCHASE",
  "PAYMENT",
  "RECEIPT",
  "CONTRA",
  "JOURNAL",
  "CREDIT_NOTE",
  "DEBIT_NOTE",
  "EXPENSE",
  "OPENING",
] as const;
export type VoucherType = (typeof VOUCHER_TYPES)[number];

export const VOUCHER_TYPE_LABEL: Record<VoucherType, string> = {
  SALES: "Sales",
  PURCHASE: "Purchase",
  PAYMENT: "Payment",
  RECEIPT: "Receipt",
  CONTRA: "Contra",
  JOURNAL: "Journal",
  CREDIT_NOTE: "Credit note",
  DEBIT_NOTE: "Debit note",
  EXPENSE: "Expense",
  OPENING: "Opening balance",
};

/** Number series per voucher type: SJ/2026-27/0001. Reversals use their own series. */
export const VOUCHER_SERIES: Record<VoucherType, string> = {
  SALES: "SJ",
  PURCHASE: "PJ",
  PAYMENT: "PMT",
  RECEIPT: "RCT",
  CONTRA: "CTR",
  JOURNAL: "JV",
  CREDIT_NOTE: "CNJ",
  DEBIT_NOTE: "DNJ",
  EXPENSE: "EXP",
  OPENING: "OB",
};
export const REVERSAL_SERIES = "REV";

/** Voucher types a person can create by hand; the rest come from invoices, bills and payments. */
export const MANUAL_VOUCHER_TYPES = ["JOURNAL", "CONTRA"] as const satisfies readonly VoucherType[];

export const ENTRY_STATUSES = ["DRAFT", "POSTED", "REVERSED"] as const;
export type EntryStatus = (typeof ENTRY_STATUSES)[number];

// ─── Dates and financial years ───────────────────────────────────────────────
// Accounting dates are calendar dates (no time, no zone): "2026-11-28".

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const accountingDate = z
  .string()
  .regex(DATE_RE, "Use a date like 2026-11-28")
  .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), "Not a real date");

/** First calendar year of the financial year containing `date` (April start: 2027-02-10 → 2026). */
export function fyStartYear(date: string, fyStartMonth = 4): number {
  const [y, m] = date.split("-").map(Number) as [number, number];
  return m >= fyStartMonth ? y : y - 1;
}

/** "2026-27" */
export function fyLabel(startYear: number): string {
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;
}

export function fyRange(startYear: number, fyStartMonth = 4): { from: string; to: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const from = `${startYear}-${pad(fyStartMonth)}-01`;
  const end = new Date(Date.UTC(startYear + 1, fyStartMonth - 1, 0));
  return { from, to: end.toISOString().slice(0, 10) };
}

/** Today in India as an accounting date. */
export function todayIST(now = new Date()): string {
  return new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function voucherNumber(series: string, fyStart: number, value: number): string {
  return `${series}/${fyLabel(fyStart)}/${String(value).padStart(4, "0")}`;
}

// ─── Balances ────────────────────────────────────────────────────────────────

export interface LineAmounts {
  debit?: DecimalInput | null;
  credit?: DecimalInput | null;
}

export function sumLines(lines: LineAmounts[]): { debit: Dec; credit: Dec; difference: Dec } {
  let debit = new D(0);
  let credit = new D(0);
  for (const l of lines) {
    debit = debit.plus(money(dec(l.debit)));
    credit = credit.plus(money(dec(l.credit)));
  }
  return { debit, credit, difference: debit.minus(credit) };
}

/**
 * A signed balance (debit − credit) shown the accountant's way: "₹5,000 Dr".
 * Returns the absolute amount and its side; zero has no side.
 */
export function balanceSide(signed: DecimalInput): { amount: Dec; side: "Dr" | "Cr" | null } {
  const v = money(dec(signed));
  if (v.isZero()) return { amount: v, side: null };
  return { amount: v.abs(), side: v.isPositive() ? "Dr" : "Cr" };
}

// ─── Inputs ──────────────────────────────────────────────────────────────────

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

export const accountGroupInput = z.object({
  name: z.string().trim().min(1, "Name is required").max(80),
  parentId: z.string().min(1, "Choose the parent group"),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
});
export const accountGroupUpdateInput = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
});

export const accountInput = z.object({
  code: z
    .string()
    .trim()
    .min(1, "Code is required")
    .max(12)
    .regex(/^[A-Za-z0-9-]+$/, "Letters, digits and dashes only"),
  name: z.string().trim().min(1, "Name is required").max(120),
  groupId: z.string().min(1, "Choose a group"),
  kind: z.enum(USER_ACCOUNT_KINDS).default("GENERAL"),
  description: optionalText(500),
});
export const accountUpdateInput = accountInput.partial().extend({ active: z.boolean().optional() });

export const journalLineInput = z
  .object({
    accountId: z.string().min(1, "Choose an account"),
    debit: moneyInput.optional(),
    credit: moneyInput.optional(),
    customerId: z.string().min(1).nullish(),
    vendorId: z.string().min(1).nullish(),
    narration: optionalText(300),
  })
  .superRefine((l, ctx) => {
    const d = dec(l.debit);
    const c = dec(l.credit);
    if (d.isZero() === c.isZero()) {
      ctx.addIssue({ code: "custom", path: ["debit"], message: "Enter either a debit or a credit amount" });
    }
  });

export const journalInput = z
  .object({
    voucherType: z.enum(MANUAL_VOUCHER_TYPES).default("JOURNAL"),
    date: accountingDate,
    narration: optionalText(500),
    reference: optionalText(80),
    /** Outlet (cost centre) the voucher belongs to; empty = the whole business. */
    outletId: z.string().min(1).nullish(),
    lines: z.array(journalLineInput).min(2, "A journal needs at least two lines").max(200),
  })
  .superRefine((j, ctx) => {
    const { difference } = sumLines(j.lines);
    if (!difference.isZero()) {
      ctx.addIssue({ code: "custom", path: ["lines"], message: `Debits and credits differ by ${difference.abs().toFixed(2)}` });
    }
  });
export type JournalInput = z.output<typeof journalInput>;

export const reverseJournalInput = z.object({
  date: accountingDate,
  reason: z.string().trim().min(3, "Say why it's being reversed").max(300),
});

export const journalListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(ENTRY_STATUSES).optional(),
  voucherType: z.enum(VOUCHER_TYPES).optional(),
  from: accountingDate.optional(),
  to: accountingDate.optional(),
  q: z.string().trim().max(80).optional(),
});

export const ledgerQuery = z
  .object({
    accountId: z.string().min(1).optional(),
    customerId: z.string().min(1).optional(),
    vendorId: z.string().min(1).optional(),
    from: accountingDate.optional(),
    to: accountingDate.optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(500).default(100),
  })
  .refine((q) => q.accountId || q.customerId || q.vendorId, "Choose an account, customer or vendor");

export const trialBalanceQuery = z.object({
  asOf: accountingDate.optional(),
  from: accountingDate.optional(),
});

export const accountingSettingsInput = z.object({
  lockedThrough: accountingDate.nullable().optional(),
  booksFrom: accountingDate.nullable().optional(),
});
