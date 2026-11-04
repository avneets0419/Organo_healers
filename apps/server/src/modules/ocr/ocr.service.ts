import { Prisma } from "@prisma/client";
import {
  calculateBill,
  checkGstin,
  D,
  dec,
  GST_RATES,
  GST_STATES,
  isInterState,
  money,
  parseAmount,
  stateCodeFromGstin,
  type BillInput,
  type ExtractedPage,
} from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { ocrProvider, OcrProviderError, PROMPT_VERSION } from "../../integrations/ocr/ocr.provider";
import { businessStateCode, istDate } from "../accounting/posting";
import { createBill, findDuplicateBills, getBill, itemKey, updateBill } from "../purchases/bills.service";

type Field = { value: string | null; confidence: number };

export interface Check {
  key: string;
  label: string;
  ok: boolean;
  severity: "error" | "warning";
  detail?: string;
}

// ─── Parsing helpers ─────────────────────────────────────────────────────────

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

/** "2026-10-12", "12/10/2026", "12-10-26", "12.10.2026", "12 Oct 2026", "Oct 12, 2026" → "2026-10-12". Indian day-first. */
export function parseLooseDate(v: string | null | undefined): string | null {
  if (!v) return null;
  const s = v.trim();
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (r) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s))) [d, m, y] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{1,2})[\s-]+([A-Za-z]{3,9})[\s,-]+(\d{2,4})$/.exec(s))) [d, m, y] = [Number(r[1]), MONTHS[r[2]!.slice(0, 4).toLowerCase()] ?? MONTHS[r[2]!.slice(0, 3).toLowerCase()] ?? 0, Number(r[3])];
  else if ((r = /^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/.exec(s))) [m, d, y] = [MONTHS[r[1]!.slice(0, 3).toLowerCase()] ?? 0, Number(r[2]), Number(r[3])];
  else return null;
  if (y < 100) y += 2000;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (!m || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/** "18%", "18.00" → "18"; picks the nearest standard GST rate when it's within half a percent. */
function parseRate(v: string | null | undefined): string | null {
  const n = Number(String(v ?? "").replace(/[^\d.]/g, ""));
  if (!v || !Number.isFinite(n)) return null;
  const nearest = GST_RATES.map(Number).reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));
  return Math.abs(nearest - n) <= 0.5 ? String(nearest) : String(n);
}

function parseState(v: string | null | undefined): string | null {
  if (!v) return null;
  const code = /\b(\d{2})\b/.exec(v)?.[1];
  if (code && GST_STATES[code]) return code;
  const name = v.toLowerCase();
  return Object.entries(GST_STATES).find(([, n]) => name.includes(n.toLowerCase()))?.[0] ?? null;
}

// ─── Merge pages ─────────────────────────────────────────────────────────────

const better = (a: Field | undefined, b: Field): Field => (!a || (a.value == null && b.value != null) || (b.value != null && b.confidence > a.confidence) ? b : a);

/** Header and party from whichever page shows them best, all item rows in order, totals from the last page that has them. */
export function mergePages(pages: ExtractedPage[]): ExtractedPage {
  const first = pages[0]!;
  const merged: ExtractedPage = JSON.parse(JSON.stringify(first));
  for (const p of pages.slice(1)) {
    for (const k of Object.keys(merged.vendor) as Array<keyof ExtractedPage["vendor"]>) merged.vendor[k] = better(merged.vendor[k], p.vendor[k]);
    for (const k of Object.keys(merged.invoice) as Array<keyof ExtractedPage["invoice"]>) merged.invoice[k] = better(merged.invoice[k], p.invoice[k]);
    for (const k of Object.keys(merged.payment) as Array<keyof ExtractedPage["payment"]>) merged.payment[k] = better(merged.payment[k], p.payment[k]);
    merged.lines.push(...p.lines);
    if (p.totals.grandTotal.value != null) merged.totals = p.totals;
    if (p.notes) merged.notes = [merged.notes, p.notes].filter(Boolean).join("\n");
  }
  return merged;
}

// ─── Build the draft bill ────────────────────────────────────────────────────

interface Matching {
  vendorId: string | null;
  vendorMatch: "gstin" | "name" | null;
  vendorSuggestion: { name: string; gstin: string | null; phone: string | null; address: string | null; email: string | null };
  lineMatches: Array<{ productId: string | null; how: "remembered" | "name" | null; productName?: string }>;
}

async function matchVendor(x: ExtractedPage) {
  const gstin = x.vendor.gstin.value?.replace(/\s+/g, "").toUpperCase() ?? null;
  if (gstin && checkGstin(gstin).ok) {
    const v = await prisma.vendor.findFirst({ where: { gstin } });
    if (v) return { vendorId: v.id, how: "gstin" as const };
  }
  const name = x.vendor.name.value?.trim();
  if (name && name.length >= 3) {
    const rows = await prisma.$queryRaw<Array<{ id: string; score: number }>>`
      SELECT "id", similarity("name", ${name}) AS score FROM "Vendor" WHERE "active" ORDER BY score DESC LIMIT 1`;
    if (rows[0] && rows[0].score >= 0.45) return { vendorId: rows[0].id, how: "name" as const };
  }
  return { vendorId: null, how: null };
}

async function matchProduct(vendorId: string | null, name: string) {
  const key = itemKey(name);
  if (vendorId && key) {
    const m = await prisma.vendorProductMap.findUnique({ where: { vendorId_itemKey: { vendorId, itemKey: key } }, include: { product: { select: { name: true, active: true } } } });
    if (m?.product.active) return { productId: m.productId, how: "remembered" as const, productName: m.product.name };
  }
  if (name.trim().length < 3) return { productId: null, how: null };
  const rows = await prisma.$queryRaw<Array<{ id: string; name: string; score: number }>>`
    SELECT "id", "name", similarity("name", ${name}) AS score FROM "Product" WHERE "active" ORDER BY score DESC LIMIT 1`;
  return rows[0] && rows[0].score >= 0.5 ? { productId: rows[0].id, how: "name" as const, productName: rows[0].name } : { productId: null, how: null };
}

async function buildDraft(x: ExtractedPage): Promise<{ input: BillInput; matching: Matching }> {
  const vendor = await matchVendor(x);
  const lineMatches = [];
  const items: BillInput["items"] = [];
  for (const l of x.lines) {
    const qty = parseAmount(l.quantity);
    const quantity = qty && dec(qty).gt(0) ? dec(qty).toDecimalPlaces(3).toString() : "1";
    const taxable = parseAmount(l.taxableAmount);
    const discount = parseAmount(l.discount);
    let rate = parseAmount(l.rate);
    if (!rate && taxable) rate = money(dec(taxable).plus(dec(discount)).div(dec(quantity))).toFixed(2);
    if (!rate && parseAmount(l.total)) rate = money(dec(parseAmount(l.total)).div(dec(quantity))).toFixed(2);
    let gstRate = parseRate(l.gstRate);
    if (!gstRate && taxable && dec(taxable).gt(0)) {
      const tax = dec(parseAmount(l.cgst)).plus(dec(parseAmount(l.sgst))).plus(dec(parseAmount(l.igst)));
      if (tax.gt(0)) gstRate = parseRate(tax.div(dec(taxable)).times(100).toFixed(2));
    }
    const m = await matchProduct(vendor.vendorId, l.name);
    lineMatches.push(m);
    items.push({
      productId: m.productId,
      accountId: null,
      name: l.name.slice(0, 200) || "Item",
      description: l.description,
      hsnSac: l.hsnSac?.replace(/\D/g, "").slice(0, 8) || null,
      unit: l.unit?.slice(0, 20) ?? null,
      quantity,
      mrp: parseAmount(l.mrp),
      rate: rate ?? "0",
      discountAmount: discount && dec(discount).gt(0) ? discount : "0",
      gstRate: gstRate ?? "0",
    });
  }
  // Freight / packing printed only in the totals becomes its own line, so the total still matches.
  const other = parseAmount(x.totals.otherCharges.value);
  if (other && dec(other).gt(0)) {
    items.push({ productId: null, accountId: null, name: "Other charges (freight / packing)", description: null, hsnSac: null, unit: null, quantity: "1", mrp: null, rate: other, discountAmount: "0", gstRate: "0" });
    lineMatches.push({ productId: null, how: null });
  }
  if (!items.length) items.push({ productId: null, accountId: null, name: "Item (not read; enter from the invoice)", description: null, hsnSac: null, unit: null, quantity: "1", mrp: null, rate: parseAmount(x.totals.taxable.value) ?? parseAmount(x.totals.grandTotal.value) ?? "0", discountAmount: "0", gstRate: "0" });

  const billDate = parseLooseDate(x.invoice.date.value) ?? istDate(new Date());
  const roundOff = parseAmount(x.totals.roundOff.value);
  return {
    input: {
      kind: "PURCHASE",
      vendorId: vendor.vendorId,
      vendorInvoiceNumber: x.invoice.number.value?.trim().slice(0, 60) || null,
      billDate,
      dueDate: parseLooseDate(x.invoice.dueDate.value),
      placeOfSupply: parseState(x.invoice.placeOfSupply.value),
      reverseCharge: false,
      roundOff: roundOff && Math.abs(Number(roundOff)) <= 100 ? roundOff : "0",
      originalBillId: null,
      customerId: null,
      paidFromAccountId: null,
      paymentMethod: null,
      paymentReference: null,
      notes: [x.invoice.poNumber.value ? `PO ${x.invoice.poNumber.value}` : null, x.invoice.paymentTerms.value, x.notes].filter(Boolean).join("\n") || null,
      recurEvery: null,
      allowDuplicate: true,
      items,
    },
    matching: {
      vendorId: vendor.vendorId,
      vendorMatch: vendor.how,
      vendorSuggestion: { name: x.vendor.name.value ?? "", gstin: x.vendor.gstin.value, phone: x.vendor.phone.value, address: x.vendor.address.value, email: x.vendor.email.value },
      lineMatches,
    },
  };
}

// ─── Independent checks (our arithmetic, not the model's) ────────────────────

export async function runChecks(x: ExtractedPage, draft: BillInput): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const near = (a: InstanceType<typeof D>, b: InstanceType<typeof D>, tol = 1) => a.minus(b).abs().lte(tol);

  const gstin = x.vendor.gstin.value?.replace(/\s+/g, "").toUpperCase();
  if (gstin) {
    const g = checkGstin(gstin);
    add({ key: "gstin", label: "Vendor GSTIN is valid", ok: g.ok, severity: "error", detail: g.ok ? `${gstin} (${GST_STATES[g.stateCode]})` : `${gstin}: ${g.reason}` });
  } else {
    add({ key: "gstin", label: "Vendor GSTIN printed", ok: false, severity: "warning", detail: "No GSTIN read. Fine for an unregistered seller; no GST input credit then." });
  }
  add({ key: "number", label: "Invoice number read", ok: !!draft.vendorInvoiceNumber, severity: "error" });
  const date = parseLooseDate(x.invoice.date.value);
  const today = istDate(new Date());
  const twoYearsAgo = `${Number(today.slice(0, 4)) - 2}${today.slice(4)}`;
  add({ key: "date", label: "Invoice date read and plausible", ok: !!date && date <= today && date >= twoYearsAgo, severity: "error", detail: date ? undefined : "Date not readable; today's date was used" });

  // Line arithmetic: qty × rate − discount = taxable; taxable × rate = tax.
  x.lines.forEach((l, i) => {
    const qty = dec(parseAmount(l.quantity) ?? "1");
    const rate = parseAmount(l.rate);
    const taxable = parseAmount(l.taxableAmount);
    if (rate && taxable) {
      const expect = money(qty.times(dec(rate)).minus(dec(parseAmount(l.discount))));
      if (!near(expect, dec(taxable))) add({ key: `line${i}`, label: `Line ${i + 1}: quantity × rate = amount`, ok: false, severity: "error", detail: `${qty} × ${rate} = ${expect.toFixed(2)}, printed ${taxable}` });
    }
  });

  const ourState = await businessStateCode(prisma);
  const vendorState = stateCodeFromGstin(gstin) ?? null;
  const inter = isInterState(vendorState, draft.placeOfSupply ?? ourState);
  const calc = calculateBill(draft.items.map((i) => ({ quantity: i.quantity, rate: i.rate, discountAmount: i.discountAmount ?? "0", gstRate: i.gstRate })), { interState: inter, roundOff: draft.roundOff ?? "0" });

  const printedTaxable = parseAmount(x.totals.taxable.value) ?? parseAmount(x.totals.subtotal.value);
  if (printedTaxable) add({ key: "taxable", label: "Lines add up to the taxable total", ok: near(dec(calc.totals.taxableTotal), dec(printedTaxable)), severity: "error", detail: `Lines ${calc.totals.taxableTotal}, printed ${printedTaxable}` });
  const cgst = parseAmount(x.totals.cgst.value);
  const sgst = parseAmount(x.totals.sgst.value);
  const igst = parseAmount(x.totals.igst.value);
  if (cgst || sgst) add({ key: "cgst_sgst", label: "CGST equals SGST", ok: near(dec(cgst), dec(sgst), 0.02), severity: "error", detail: `CGST ${cgst ?? "-"}, SGST ${sgst ?? "-"}` });
  if (igst && dec(igst).gt(0)) add({ key: "igst", label: "IGST only on inter-state supply", ok: inter, severity: "warning", detail: inter ? undefined : "IGST is printed but the vendor seems to be in the same state" });
  if ((cgst && dec(cgst).gt(0)) && inter) add({ key: "intra", label: "CGST/SGST only within the state", ok: false, severity: "warning", detail: "CGST/SGST printed, but the vendor is in another state" });
  const printedTax = dec(cgst).plus(dec(sgst)).plus(dec(igst));
  if (printedTax.gt(0)) add({ key: "tax", label: "GST matches the rates", ok: near(dec(calc.totals.taxTotal), printedTax), severity: "error", detail: `Rates give ${calc.totals.taxTotal}, printed ${printedTax.toFixed(2)}` });
  const grand = parseAmount(x.totals.grandTotal.value);
  add({
    key: "grand",
    label: "Grand total matches our calculation",
    ok: !!grand && near(dec(calc.totals.grandTotal), dec(grand)),
    severity: "error",
    detail: grand ? `Calculated ${calc.totals.grandTotal}, printed ${grand}` : "No grand total read",
  });
  return checks;
}

// ─── Scan lifecycle ──────────────────────────────────────────────────────────

export async function startScan(input: { fileName: string; mimeType: string; fileSize: number; fileHash: string; pageCount: number; force: boolean; outletId: string }, userId?: string | null) {
  if (!ocrProvider().configured) throw ApiError.notConfigured("Invoice scanning isn't set up: add GROQ_API_KEY to the server environment.");
  const earlier = await prisma.ocrDocument.findFirst({ where: { fileHash: input.fileHash, status: { not: "FAILED" } }, orderBy: { createdAt: "desc" }, include: { purchaseBill: { select: { id: true, number: true, status: true } } } });
  if (earlier && !input.force) {
    return { duplicateOf: { id: earlier.id, fileName: earlier.fileName, createdAt: earlier.createdAt.toISOString(), status: earlier.status, bill: earlier.purchaseBill }, scan: null };
  }
  const scan = await prisma.ocrDocument.create({
    data: { outletId: input.outletId, fileName: input.fileName, mimeType: input.mimeType, fileSize: input.fileSize, fileHash: input.fileHash, pageCount: input.pageCount, status: "PROCESSING", attempts: 1, uploadedById: userId ?? null, duplicateOfId: earlier?.id ?? null },
  });
  await prisma.$transaction((tx) => audit(tx, { action: "ocr.uploaded", entityType: "ocrDocument", entityId: scan.id, after: { fileName: input.fileName, pages: input.pageCount, forced: input.force }, userId }));
  return { duplicateOf: null, scan };
}

export async function readPage(scanId: string, page: number, input: { image: string; text?: string | null }) {
  const scan = await prisma.ocrDocument.findUnique({ where: { id: scanId } });
  if (!scan) throw ApiError.notFound("Scan");
  if (page < 1 || page > scan.pageCount) throw ApiError.badRequest(`Page ${page} doesn't exist`);
  if (scan.status === "POSTED" || scan.status === "APPROVED") throw ApiError.conflict("This scan is already approved");
  const provider = ocrProvider();
  const started = Date.now();
  try {
    const r = await provider.extractPage({ imageDataUrl: input.image, pdfText: input.text, page, pageCount: scan.pageCount });
    await prisma.ocrExtraction.create({
      data: {
        ocrDocumentId: scanId,
        page,
        provider: provider.name,
        model: r.model,
        promptVersion: PROMPT_VERSION,
        hadTextLayer: !!input.text?.trim(),
        raw: r.raw as Prisma.InputJsonValue,
        normalized: r.page as unknown as Prisma.InputJsonValue,
        inputTokens: r.usage?.inputTokens ?? null,
        outputTokens: r.usage?.outputTokens ?? null,
        durationMs: Date.now() - started,
      },
    });
    return { page, ok: true, lines: r.page.lines.length };
  } catch (err) {
    const message = err instanceof OcrProviderError ? err.message : "Couldn't read this page";
    await prisma.ocrExtraction.create({
      data: { ocrDocumentId: scanId, page, provider: provider.name, model: provider.model, promptVersion: PROMPT_VERSION, raw: {}, error: message, durationMs: Date.now() - started },
    });
    if (err instanceof OcrProviderError) return { page, ok: false, error: message, retryable: err.retryable };
    throw err;
  }
}

/**
 * Merge the latest good reading of each page, check it, match vendor and products,
 * and create (or refresh, on a retry) the scan's single draft bill. Never approves.
 */
export async function finishScan(scanId: string, userId?: string | null) {
  const scan = await prisma.ocrDocument.findUnique({ where: { id: scanId }, include: { extractions: { orderBy: { createdAt: "desc" } } } });
  if (!scan) throw ApiError.notFound("Scan");
  const latest = new Map<number, ExtractedPage>();
  for (const e of scan.extractions) if (!e.error && e.normalized && !latest.has(e.page)) latest.set(e.page, e.normalized as unknown as ExtractedPage);
  const missing = Array.from({ length: scan.pageCount }, (_, i) => i + 1).filter((p) => !latest.has(p));
  if (!latest.size) {
    await prisma.ocrDocument.update({ where: { id: scanId }, data: { status: "FAILED", lastError: scan.extractions[0]?.error ?? "No page could be read" } });
    throw ApiError.badRequest(scan.extractions[0]?.error ?? "No page could be read. Try a clearer photo or the original PDF.");
  }
  const merged = mergePages([...latest.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p));
  const { input, matching } = await buildDraft(merged);
  const checks = await runChecks(merged, input);
  if (missing.length) checks.unshift({ key: "pages", label: "Every page read", ok: false, severity: "error", detail: `Page ${missing.join(", ")} couldn't be read` });

  let billId = scan.purchaseBillId;
  const existing = billId ? await getBill(billId) : null;
  if (existing && existing.status === "DRAFT") {
    await updateBill(existing.id, input, userId);
  } else {
    // The draft bill is for the outlet the scan was made at.
    const bill = await createBill({ ...input, outletId: scan.outletId }, { userId, fileHash: scan.fileHash });
    billId = bill.id;
  }
  const duplicates = await findDuplicateBills(prisma, { vendorId: input.vendorId, vendorInvoiceNumber: input.vendorInvoiceNumber, billDate: input.billDate, grandTotal: null, fileHash: scan.fileHash, excludeId: billId });
  const allGood = checks.every((c) => c.ok || c.severity === "warning") && !duplicates.length;
  const updated = await prisma.ocrDocument.update({
    where: { id: scanId },
    data: {
      purchaseBillId: billId,
      status: duplicates.length ? "DUPLICATE" : allGood ? "EXTRACTED" : "NEEDS_REVIEW",
      lastError: null,
      merged: { extraction: merged, matching } as unknown as Prisma.InputJsonValue,
      checks: checks as unknown as Prisma.InputJsonValue,
    },
  });
  await prisma.$transaction((tx) => audit(tx, { action: "ocr.extracted", entityType: "ocrDocument", entityId: scanId, after: { billId, checksFailed: checks.filter((c) => !c.ok).length, duplicates: duplicates.length }, userId }));
  return { scan: updated, billId, checks, duplicates, matching };
}

export async function retryScan(scanId: string, userId?: string | null) {
  const scan = await prisma.ocrDocument.findUnique({ where: { id: scanId } });
  if (!scan) throw ApiError.notFound("Scan");
  if (scan.status === "POSTED" || scan.status === "APPROVED") throw ApiError.conflict("This scan is already approved");
  await prisma.$transaction(async (tx) => {
    await tx.ocrDocument.update({ where: { id: scanId }, data: { status: "PROCESSING", attempts: { increment: 1 }, lastError: null } });
    await audit(tx, { action: "ocr.retried", entityType: "ocrDocument", entityId: scanId, userId });
  });
  return prisma.ocrDocument.findUniqueOrThrow({ where: { id: scanId } });
}

