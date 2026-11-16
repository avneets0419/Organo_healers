import { isInterState, splitGst, stateCodeFromGstin } from "./gst";
import { dec, type DecimalInput } from "./money";

export interface TaxSummaryLine {
  label: "CGST" | "SGST" | "IGST" | "GST";
  amount: string;
}

export interface TaxSummary {
  /** Show a "Taxable value" line (there's GST or a discount to explain). */
  show: boolean;
  /** Value after every discount, excluding GST. */
  taxable: string;
  /** Prices included GST: the GST lines are part of the total, not added to it. */
  inclusive: boolean;
  lines: TaxSummaryLine[];
}

/**
 * Summary lines under an invoice's table, from its saved totals (never
 * recalculated). GST is split exactly as the books post it (splitGst): within
 * the state CGST + SGST, across states IGST. Whether prices included GST is read
 * from the totals themselves: grand total = taxable value + round off.
 */
export function taxSummary(
  t: { taxableTotal: DecimalInput; taxTotal: DecimalInput; roundOff: DecimalInput; grandTotal: DecimalInput; itemDiscountTotal: DecimalInput; discountTotal: DecimalInput },
  ctx: { businessGstin?: string | null; placeOfSupply?: string | null },
): TaxSummary {
  const taxTotal = dec(t.taxTotal);
  const taxableTotal = dec(t.taxableTotal);
  const exclusiveMatches = taxableTotal.plus(taxTotal).plus(dec(t.roundOff)).minus(dec(t.grandTotal)).abs().lt(0.01);
  const inclusiveMatches = taxableTotal.plus(dec(t.roundOff)).minus(dec(t.grandTotal)).abs().lt(0.01);
  const inclusive = taxTotal.gt(0) && !exclusiveMatches && inclusiveMatches;
  const taxable = (inclusive ? taxableTotal.minus(taxTotal) : taxableTotal).toFixed(2);
  const hasDiscount = dec(t.itemDiscountTotal).gt(0) || dec(t.discountTotal).gt(0);
  if (!taxTotal.gt(0)) return { show: hasDiscount, taxable, inclusive: false, lines: [] };
  const ours = stateCodeFromGstin(ctx.businessGstin);
  // Without our GSTIN the split can't be known: one GST line.
  if (!ours) return { show: true, taxable, inclusive, lines: [{ label: "GST", amount: taxTotal.toFixed(2) }] };
  const inter = isInterState(ours, ctx.placeOfSupply);
  const split = splitGst(taxTotal, inter);
  return {
    show: true,
    taxable,
    inclusive,
    lines: inter
      ? [{ label: "IGST", amount: split.igst.toFixed(2) }]
      : [
          { label: "CGST", amount: split.cgst.toFixed(2) },
          { label: "SGST", amount: split.sgst.toFixed(2) },
        ],
  };
}
