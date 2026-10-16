import { describe, expect, it } from "vitest";
import { balanceSide, fyLabel, fyRange, fyStartYear, isDebitNature, journalInput, sumLines, todayIST, voucherNumber } from "../src";

describe("financial years (April to March)", () => {
  it("puts January to March in the previous year's FY", () => {
    expect(fyStartYear("2026-04-01")).toBe(2026);
    expect(fyStartYear("2027-03-31")).toBe(2026);
    expect(fyStartYear("2026-03-31")).toBe(2025);
    expect(fyLabel(2026)).toBe("2026-27");
    expect(fyLabel(2099)).toBe("2099-00");
  });

  it("gives the first and last day of the year, including a leap February", () => {
    expect(fyRange(2026)).toEqual({ from: "2026-04-01", to: "2027-03-31" });
    expect(fyRange(2027, 1)).toEqual({ from: "2027-01-01", to: "2027-12-31" });
  });

  it("numbers vouchers per series and year", () => {
    expect(voucherNumber("JV", 2026, 7)).toBe("JV/2026-27/0007");
    expect(voucherNumber("REV", 2025, 12345)).toBe("REV/2025-26/12345");
  });

  it("dates today in India, not UTC", () => {
    // 20:00 UTC on 31 March is 01:30 IST on 1 April: a new financial year.
    expect(todayIST(new Date("2027-03-31T20:00:00Z"))).toBe("2027-04-01");
  });
});

describe("balances", () => {
  it("sums lines in paise without float drift", () => {
    const t = sumLines([{ debit: "0.1" }, { debit: "0.2" }, { credit: "0.3" }]);
    expect(t.debit.toFixed(2)).toBe("0.30");
    expect(t.difference.isZero()).toBe(true);
  });

  it("shows a signed balance as Dr or Cr", () => {
    expect(balanceSide("5000")).toMatchObject({ side: "Dr" });
    expect(balanceSide("-1200.5").amount.toFixed(2)).toBe("1200.50");
    expect(balanceSide("-1200.5").side).toBe("Cr");
    expect(balanceSide("0").side).toBeNull();
    expect(isDebitNature("ASSET")).toBe(true);
    expect(isDebitNature("INCOME")).toBe(false);
  });
});

describe("journal input", () => {
  const line = (debit?: string, credit?: string) => ({ accountId: "a", debit, credit });

  it("accepts a balanced journal and normalises amounts", () => {
    const r = journalInput.safeParse({ date: "2026-11-28", lines: [line("1,500"), line(undefined, "1500")] });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.lines[0]!.debit).toBe("1500");
  });

  it("rejects unbalanced, one-sided-both and impossible dates", () => {
    expect(journalInput.safeParse({ date: "2026-11-28", lines: [line("100"), line(undefined, "99")] }).success).toBe(false);
    expect(journalInput.safeParse({ date: "2026-11-28", lines: [line("100", "100"), line(undefined, "0")] }).success).toBe(false);
    expect(journalInput.safeParse({ date: "2026-02-30", lines: [line("1"), line(undefined, "1")] }).success).toBe(false);
  });
});
