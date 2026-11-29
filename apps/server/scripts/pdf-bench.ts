/**
 * PDF benchmark: times each stage of invoice PDF generation for small, medium,
 * large and multi-page invoices, cold and warm, alone and concurrent.
 *
 *   npx tsx --env-file-if-exists=.env scripts/pdf-bench.ts            # the service as it is now
 *   npx tsx --env-file-if-exists=.env scripts/pdf-bench.ts --baseline # the old pipeline, stage by stage
 *
 * No database needed: invoices are built in memory with the real calculator,
 * renderer, CSS, fonts and logo. Prints a JSON summary per scenario.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import puppeteer from "puppeteer";
import { calculateDocument, defaultLayout, type RenderableDocument } from "@organo/shared";
import { DOCUMENT_CSS, DocumentRenderer, upiQrSvgFor } from "@organo/shared/invoice";

const LOGO = `data:image/png;base64,${readFileSync(join(import.meta.dirname, "../../web/public/brand/organo-healers-logo.png")).toString("base64")}`;

export function benchDocument(items: number, id = "bench"): RenderableDocument & { id: string; updatedAt: Date } {
  const names = ["Areca palm (large)", "Ficus lyrata 6 ft", "Glazed ceramic planter 14\"", "Monstera deliciosa", "Snake plant · Sansevieria", "Cocopeat 5 kg bag"];
  const raw = Array.from({ length: items }, (_, i) => ({
    name: `${names[i % names.length]} #${i + 1}`,
    quantity: String((i % 4) + 1),
    rate: String(450 + ((i * 137) % 9000)),
    taxRate: i % 3 === 0 ? "5" : "18",
    discountType: i % 5 === 0 ? ("PERCENT" as const) : null,
    discountValue: i % 5 === 0 ? "10" : null,
    hsnCode: i % 2 ? "0602" : "6914",
  }));
  const calc = calculateDocument([{ items: raw }], { roundToRupee: true });
  return {
    id,
    updatedAt: new Date(),
    type: "INVOICE",
    number: `INV-2026-${String(items).padStart(4, "0")}`,
    status: "SENT",
    issueDate: "2026-12-05T06:30:00.000Z",
    dueDate: "2026-12-12T06:30:00.000Z",
    business: {
      name: "Organo Healers",
      logoUrl: LOGO,
      gstNumber: "06AAXDP9867Z1ZK",
      address: "Sector 56, Gurugram, Haryana 122011",
      phone: "+91 99822 23310",
      upiId: "organohealers@kotak",
      bankName: "Kotak Mahindra Bank",
      accountName: "Organo Healers",
      accountNumber: "8913269453",
      ifsc: "KKBK0004366",
    },
    customer: { name: "Asha Verma", phone: "+91 98765 12345", billingAddress: "DLF Phase 2, Gurugram" },
    groups: [
      {
        name: "Ground floor",
        subtotal: calc.groups[0]!.subtotal,
        items: raw.map((r, i) => ({ ...r, ...calc.groups[0]!.items[i]!, unit: "pc" })),
      },
    ],
    totals: { ...calc.totals, amountPaid: "0", balanceDue: calc.totals.grandTotal },
    notes: "Delivery within the week after order confirmation.",
    terms: "50% advance, 50% on the day of completion.",
    layout: defaultLayout(),
    placeOfSupply: "06",
  };
}

const ms = (t: number) => Math.round(performance.now() - t);

/** The pipeline exactly as it was before this work, timed stage by stage. */
async function baseline() {
  const { renderDocumentHtml } = await import("../src/integrations/pdf/pdf.service");
  const ARGS = ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu", "--disable-extensions", "--disable-background-networking", "--disable-default-apps", "--disable-sync", "--no-first-run", "--no-zygote", "--mute-audio", "--js-flags=--max-old-space-size=128"];
  const out: unknown[] = [];
  for (const [label, n, cold] of [["small 3 items (cold browser)", 3, true], ["small 3 items", 3, false], ["medium 20 items", 20, false], ["large 80 items", 80, false], ["multi-page 200 items", 200, false]] as const) {
    const doc = benchDocument(n);
    let t = performance.now();
    const qr = await upiQrSvgFor(doc);
    const qrMs = ms(t);
    t = performance.now();
    renderToStaticMarkup(createElement(DocumentRenderer, { doc, upiQrSvg: qr, withStyles: false }));
    const reactMs = ms(t);
    t = performance.now();
    const html = await renderDocumentHtml(doc);
    const htmlMs = ms(t);
    t = performance.now();
    const browser = await (cold ? puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, args: ARGS }) : sharedBrowser());
    const launchMs = cold ? ms(t) : 0;
    t = performance.now();
    const page = await browser.newPage();
    const newPageMs = ms(t);
    t = performance.now();
    await page.setJavaScriptEnabled(false);
    await page.setContent(html, { waitUntil: "load", timeout: 20_000 });
    const contentMs = ms(t);
    t = performance.now();
    await page.evaluateHandle("document.fonts.ready");
    const fontsMs = ms(t);
    t = performance.now();
    const pdf = await page.pdf({ format: "A4", printBackground: true, margin: { top: "14mm", bottom: "16mm", left: "13mm", right: "13mm" }, displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: "<div style='font-size:7pt'>Page <span class='pageNumber'></span> of <span class='totalPages'></span></div>" });
    const pdfMs = ms(t);
    await page.close();
    if (cold) await browser.close();
    out.push({ scenario: label, qrMs, reactMs, htmlMs, launchMs, newPageMs, contentMs, fontsMs, pdfMs, totalMs: qrMs + htmlMs + launchMs + newPageMs + contentMs + fontsMs + pdfMs, kb: Math.round(pdf.length / 1024), pages: (Buffer.from(pdf).toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length });
  }
  await (await sharedBrowser()).close();
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

let shared: ReturnType<typeof puppeteer.launch> | null = null;
function sharedBrowser() {
  shared ??= puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-zygote", "--disable-gpu"] });
  return shared;
}

/** The service as it is now: cold, warm, cached, concurrent same, concurrent different, email path. */
async function current() {
  const svc = await import("../src/integrations/pdf/pdf.service");
  const rows: Array<Record<string, unknown>> = [];
  const run = async (scenario: string, fn: () => Promise<unknown>) => {
    const rss0 = process.memoryUsage().rss;
    const t = performance.now();
    await fn();
    rows.push({ scenario, totalMs: ms(t), nodeRssMb: Math.round(process.memoryUsage().rss / 1048576), rssDeltaMb: Math.round((process.memoryUsage().rss - rss0) / 1048576) });
  };
  const small = benchDocument(3, "small");
  await run("small, cold browser", () => svc.documentPdf(small, () => small));
  await run("small, cached", () => svc.documentPdf(small, () => small));
  const fresh = (n: number, id: string) => benchDocument(n, id);
  await run("small, warm browser", () => { const d = fresh(4, "small2"); return svc.documentPdf(d, () => d); });
  await run("medium 20, warm", () => { const d = fresh(20, "medium"); return svc.documentPdf(d, () => d); });
  await run("large 80, warm", () => { const d = fresh(80, "large"); return svc.documentPdf(d, () => d); });
  await run("multi-page 200, warm", () => { const d = fresh(200, "multi"); return svc.documentPdf(d, () => d); });
  const same = fresh(25, "same");
  await run("5 concurrent, same invoice", () => Promise.all(Array.from({ length: 5 }, () => svc.documentPdf(same, () => same))));
  await run("4 concurrent, different invoices", () => Promise.all([10, 15, 20, 25].map((n) => { const d = fresh(n, `diff${n}`); return svc.documentPdf(d, () => d); })));
  await run("email attachment after download (same invoice)", () => svc.documentPdf(same, () => same, { source: "email" }).then((b) => b.toString("base64")));
  // Menu opened (prefetch), Download clicked 1.5 s later: the click joins the render already running.
  const pre = fresh(15, "prefetched");
  void svc.documentPdf(pre, () => pre, { source: "prefetch" });
  await new Promise((r) => setTimeout(r, 1500));
  await run("download 1.5 s after prefetch started", () => svc.documentPdf(pre, () => pre));
  // Server boot: Chromium pre-started in the background, first click 45 s later.
  await svc.closeBrowser();
  svc.startPdfEngineSoon(0);
  await new Promise((r) => setTimeout(r, 45_000));
  await run("first PDF after boot pre-warm, small", () => { const d = fresh(3, "afterboot"); return svc.documentPdf(d, () => d); });
  // Browser not running at all (pre-warm off or crashed): the worst case.
  await svc.closeBrowser();
  await run("cold start (browser closed), small", () => { const d = fresh(3, "cold2"); return svc.documentPdf(d, () => d); });
  console.log(JSON.stringify(rows, null, 2));
  try {
    const { readFileSync: read } = await import("node:fs");
    const peak = Number(read("/sys/fs/cgroup/memory.peak", "utf8"));
    console.log(JSON.stringify({ containerMemoryPeakMb: Math.round(peak / 1048576) }));
  } catch {
    // Not in a container.
  }
  if ("pdfStats" in svc) console.log(JSON.stringify((svc as unknown as { pdfStats: () => unknown }).pdfStats(), null, 2));
  await svc.closeBrowser();
  process.exit(0);
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").slice(-2).join("/"));
if (isMain) {
  if (process.argv.includes("--baseline")) void baseline();
  else void current();
}
