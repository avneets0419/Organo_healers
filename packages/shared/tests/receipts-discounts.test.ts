import { describe, expect, it } from "vitest";
import {
  calculateDocument,
  defaultLayout,
  normalizeLayout,
  printedColumns,
  receiptAccountOutstanding,
  receiptKind,
  receiptStatusLine,
  receiptSubject,
  receiptTemplateParams,
  receiptText,
  taxSummary,
  type PaymentReceiptData,
} from "../src";

const base: PaymentReceiptData = {
  businessName: "Organo Healers",
  customerName: "Asha Verma",
  paymentNumber: "RCT/2026-27/0007",
  amount: "1000.00",
  method: "UPI",
  paidAt: "2026-12-05T06:30:00.000Z",
  reference: "UTR123",
  allocations: [{ documentId: "d1", number: "INV-2026-0001", total: "1000.00", before: "1000.00", amount: "1000.00", after: "0.00" }],
  advance: "0.00",
};

describe("payment receipt wording", () => {
  it("full payment says fully paid", () => {
    expect(receiptKind(base)).toBe("FULL");
    expect(receiptStatusLine(base)).toBe("Invoice INV-2026-0001 is now fully paid.");
    expect(receiptSubject(base)).toBe("Payment Received - Invoice INV-2026-0001 | Organo Healers");
  });

  it("partial payment never says fully paid and shows what is left", () => {
    const r = { ...base, amount: "400.00", allocations: [{ ...base.allocations[0]!, amount: "400.00", after: "600.00" }] };
    expect(receiptKind(r)).toBe("PARTIAL");
    expect(receiptStatusLine(r)).toContain("part payment");
    expect(receiptStatusLine(r)).toContain("₹600");
    expect(receiptStatusLine(r)).not.toContain("fully paid");
    expect(receiptText(r)).toContain("Outstanding before this payment: ₹1,000");
    expect(receiptText(r)).toContain("Remaining balance: ₹600");
  });

  it("several invoices: one receipt with an invoice-wise breakdown", () => {
    const r: PaymentReceiptData = {
      ...base,
      amount: "1500.00",
      allocations: [
        { documentId: "a", number: "INV-1", total: "1000.00", before: "1000.00", amount: "1000.00", after: "0.00" },
        { documentId: "b", number: "INV-2", total: "800.00", before: "800.00", amount: "500.00", after: "300.00" },
      ],
    };
    expect(receiptKind(r)).toBe("MULTIPLE");
    const line = receiptStatusLine(r);
    expect(line).toContain("INV-1 ₹1,000 (fully paid)");
    expect(line).toContain("INV-2 ₹500 (₹300 still due)");
    expect(receiptSubject(r)).toContain("INV-1, INV-2");
  });

  it("several invoices: total account outstanding shown only when other invoices are still open", () => {
    const r: PaymentReceiptData = {
      ...base,
      amount: "15000.00",
      allocations: [
        { documentId: "a", number: "INV-001", total: "5000.00", before: "3000.00", amount: "3000.00", after: "0.00" },
        { documentId: "b", number: "INV-002", total: "4000.00", before: "4000.00", amount: "2000.00", after: "2000.00" },
        { documentId: "c", number: "INV-003", total: "10000.00", before: "10000.00", amount: "10000.00", after: "0.00" },
      ],
      customerOutstanding: "2000.00",
    };
    // Everything still owed is on INV-002: no separate account line.
    expect(receiptAccountOutstanding(r)).toBeNull();
    expect(receiptText(r)).toContain("- INV-002: paid ₹2,000, ₹2,000 still due");
    expect(receiptText(r)).toContain("- INV-001: paid ₹3,000, fully paid");
    const more = { ...r, customerOutstanding: "6500.00" };
    expect(receiptAccountOutstanding(more)).toBe("6500.00");
    expect(receiptStatusLine(more)).toContain("Total outstanding on your account: ₹6,500");
    expect(receiptText(more)).toContain("Total outstanding on your account: ₹6,500");
    // Older receipts without the figure read as before.
    expect(receiptAccountOutstanding({ ...r, customerOutstanding: undefined })).toBeNull();
  });

  it("advance with no invoice", () => {
    const r = { ...base, allocations: [], advance: "1000.00" };
    expect(receiptKind(r)).toBe("ADVANCE");
    expect(receiptSubject(r)).toBe("Payment Received | Organo Healers");
    expect(receiptText(r)).not.toContain("Invoice:");
  });

  it("WhatsApp template parameters: seven, single-line, no empties", () => {
    const p = receiptTemplateParams({ ...base, customerName: "Asha\nVerma" });
    expect(p).toHaveLength(7);
    for (const v of p) {
      expect(v).not.toMatch(/[\n\t]| {2,}/);
      expect(v.length).toBeGreaterThan(0);
    }
    expect(p[0]).toBe("Asha Verma");
    expect(p[3]).toBe("UPI (Ref UTR123)");
  });
});

const item = (over: Record<string, string | null> = {}) => ({ quantity: "2", rate: "1000", taxRate: "0", discountType: null, discountValue: null, ...over });

describe("discount display", () => {
  it("no discount: no discount column, no taxable line without GST", () => {
    const calc = calculateDocument([{ items: [item()] }]);
    const cols = printedColumns(defaultLayout().columns, calc.groups[0]!.items);
    expect(cols.some((c) => c.key === "discount")).toBe(false);
    expect(taxSummary({ ...calc.totals }, { businessGstin: null }).show).toBe(false);
  });

  it("percentage discount on a line: column appears just before Amount", () => {
    const calc = calculateDocument([{ items: [item({ discountType: "PERCENT", discountValue: "10" }), item()] }]);
    expect(calc.groups[0]!.items[0]!.discountAmount).toBe("200.00");
    expect(calc.groups[0]!.items[0]!.total).toBe("1800.00");
    const cols = printedColumns(defaultLayout().columns, calc.groups[0]!.items).map((c) => c.key);
    expect(cols.indexOf("discount")).toBe(cols.indexOf("total") - 1);
    expect(cols.indexOf("discount")).toBeGreaterThan(cols.indexOf("rate"));
  });

  it("fixed discount, invoice discount and GST: taxable value after discounts, CGST+SGST within the state", () => {
    const calc = calculateDocument([{ items: [item({ discountType: "AMOUNT", discountValue: "100", taxRate: "18" }), item({ taxRate: "18" })] }], { discountType: "PERCENT", discountValue: "10", roundToRupee: true });
    const t = calc.totals;
    expect(t.itemDiscountTotal).toBe("100.00");
    // (2000 - 100 + 2000) = 3900, less 10% = 3510
    expect(t.taxableTotal).toBe("3510.00");
    const s = taxSummary(t, { businessGstin: "06AAACO1234A1Z5", placeOfSupply: "06" });
    expect(s.taxable).toBe("3510.00");
    expect(s.lines.map((l) => l.label)).toEqual(["CGST", "SGST"]);
    const sum = s.lines.reduce((a, l) => a + Number(l.amount), 0);
    expect(sum.toFixed(2)).toBe(t.taxTotal);
    // The discounts are counted once: taxable + GST + round off = grand total.
    expect((Number(s.taxable) + sum + Number(t.roundOff)).toFixed(2)).toBe(Number(t.grandTotal).toFixed(2));
  });

  it("inter-state: IGST", () => {
    const calc = calculateDocument([{ items: [item({ taxRate: "12" })] }]);
    const s = taxSummary(calc.totals, { businessGstin: "06AAACO1234A1Z5", placeOfSupply: "07" });
    expect(s.lines).toEqual([{ label: "IGST", amount: "240.00" }]);
  });

  it("prices include GST: recognised from the totals, taxable value excludes GST", () => {
    const calc = calculateDocument([{ items: [item({ rate: "1180", quantity: "1", taxRate: "18" })] }], { pricesIncludeTax: true });
    const s = taxSummary(calc.totals, { businessGstin: "06AAACO1234A1Z5", placeOfSupply: "06" });
    expect(s.inclusive).toBe(true);
    expect(s.taxable).toBe("1000.00");
  });

  it("historical layout without HSN gets it next to Item; it hides itself when lines have none", () => {
    const old = { ...defaultLayout(), columns: defaultLayout().columns.filter((c) => c.key !== "hsn") };
    const n = normalizeLayout(old);
    const keys = n.columns.map((c) => c.key);
    expect(keys.indexOf("hsn")).toBe(keys.indexOf("item") + 1);
    expect(printedColumns(n.columns, [{ discountAmount: "0", hsnCode: null }]).some((c) => c.key === "hsn")).toBe(false);
    expect(printedColumns(n.columns, [{ discountAmount: "0", hsnCode: "6914" }]).some((c) => c.key === "hsn")).toBe(true);
  });
});
