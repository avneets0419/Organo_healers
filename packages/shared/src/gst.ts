import { D, dec, money, type Dec, type DecimalInput } from "./money";

/** GST state / UT codes (first two digits of a GSTIN). */
export const GST_STATES: Record<string, string> = {
  "01": "Jammu and Kashmir",
  "02": "Himachal Pradesh",
  "03": "Punjab",
  "04": "Chandigarh",
  "05": "Uttarakhand",
  "06": "Haryana",
  "07": "Delhi",
  "08": "Rajasthan",
  "09": "Uttar Pradesh",
  "10": "Bihar",
  "11": "Sikkim",
  "12": "Arunachal Pradesh",
  "13": "Nagaland",
  "14": "Manipur",
  "15": "Mizoram",
  "16": "Tripura",
  "17": "Meghalaya",
  "18": "Assam",
  "19": "West Bengal",
  "20": "Jharkhand",
  "21": "Odisha",
  "22": "Chhattisgarh",
  "23": "Madhya Pradesh",
  "24": "Gujarat",
  "26": "Dadra and Nagar Haveli and Daman and Diu",
  "27": "Maharashtra",
  "29": "Karnataka",
  "30": "Goa",
  "31": "Lakshadweep",
  "32": "Kerala",
  "33": "Tamil Nadu",
  "34": "Puducherry",
  "35": "Andaman and Nicobar Islands",
  "36": "Telangana",
  "37": "Andhra Pradesh",
  "38": "Ladakh",
  "97": "Other Territory",
};

export const GST_RATES = ["0", "0.25", "3", "5", "12", "18", "28"] as const;

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** The check character a GSTIN's first 14 characters require (mod-36 Luhn variant). */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = GSTIN_CHARS.indexOf(first14[i]!);
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36]!;
}

export type GstinCheck = { ok: true; stateCode: string; pan: string } | { ok: false; reason: string };

/** Format, state code and check digit. Doesn't prove the GSTIN is registered or active. */
export function checkGstin(raw: string | null | undefined): GstinCheck {
  const g = (raw ?? "").replace(/\s+/g, "").toUpperCase();
  if (!g) return { ok: false, reason: "Missing" };
  if (g.length !== 15) return { ok: false, reason: "A GSTIN has 15 characters" };
  if (!GSTIN_RE.test(g)) return { ok: false, reason: "Not in GSTIN format" };
  const state = g.slice(0, 2);
  if (!GST_STATES[state]) return { ok: false, reason: `Unknown state code ${state}` };
  if (gstinCheckChar(g.slice(0, 14)) !== g[14]) return { ok: false, reason: "Check digit doesn't match (likely a misread character)" };
  return { ok: true, stateCode: state, pan: g.slice(2, 12) };
}

export const stateCodeFromGstin = (gstin: string | null | undefined): string | null => {
  const m = /^([0-9]{2})/.exec((gstin ?? "").trim());
  return m && GST_STATES[m[1]!] ? m[1]! : null;
};

/**
 * Inter-state when both states are known and differ. Unknown counterparty state is
 * treated as intra-state (a local, unregistered buyer or seller), the common case here.
 */
export function isInterState(ourState: string | null | undefined, theirState: string | null | undefined): boolean {
  return !!ourState && !!theirState && ourState !== theirState;
}

/** Splits a tax amount: inter-state all IGST; intra-state halves, any odd paisa on SGST so they always add up. */
export function splitGst(tax: DecimalInput, interState: boolean): { cgst: Dec; sgst: Dec; igst: Dec } {
  const t = money(dec(tax));
  if (interState) return { cgst: new D(0), sgst: new D(0), igst: t };
  const cgst = t.div(2).toDecimalPlaces(2, D.ROUND_DOWN);
  return { cgst, sgst: t.minus(cgst), igst: new D(0) };
}
