import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import puppeteer, { type Browser, type HTTPRequest, type Page } from "puppeteer";
import { DOCUMENT_TYPE_LABEL, type RenderableDocument } from "@organo/shared";
import { DOCUMENT_CSS, DocumentRenderer, upiQrSvgFor } from "@organo/shared/invoice";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";

/**
 * Server-side PDF: renders the SAME React DocumentRenderer used by the POS
 * preview and public page into HTML, then prints it with headless Chrome.
 * A4, real page breaks, repeating table headers (thead), page numbers in the
 * footer. Long documents flow onto more pages instead of shrinking.
 *
 * Speed (measured at Render free's 0.1 CPU / 512 MB, see scripts/pdf-bench.ts):
 * starting Chromium (~25 s) and opening a new tab per PDF (4-15 s) were most of
 * the 20-60 s a PDF took, and the browser was closed after a minute so nearly
 * every PDF paid the start again. Now Chromium runs single-process (8 s start),
 * one page is kept open and reused, the browser stays warm for 10 minutes and
 * can be started ahead of a click (warmPdfEngine / prefetch). Finished PDFs are
 * cached by their exact content, and identical requests share one render.
 */

const require = createRequire(import.meta.url);

/** Bump when the renderer or print settings change what a PDF looks like (in-memory cache key). */
const TEMPLATE_VERSION = "2026-11-29.1";

let fontCss: string | null = null;
function geistFontCss(): string {
  if (fontCss !== null) return fontCss;
  try {
    // The package only exports JS entry points; locate its root via one and read the font file.
    const root = dirname(dirname(require.resolve("geist/font/sans")));
    const file = join(root, "dist/fonts/geist-sans/Geist-Variable.woff2");
    const b64 = readFileSync(file).toString("base64");
    fontCss = `@font-face{font-family:"Geist";src:url(data:font/woff2;base64,${b64}) format("woff2");font-weight:100 900;font-style:normal;font-display:block;}`;
  } catch (err) {
    logger.warn({ err }, "Geist font not found; PDFs will use the system sans-serif");
    fontCss = "";
  }
  return fontCss;
}

// ─── Chromium: one browser, one reused page ──────────────────────────────────

/*
 * Starting Chromium on 0.1 CPU takes 20-30 s (launch + first page), so it is
 * started in the background after the server boots (startPdfEngineSoon) and kept
 * running: measured peak for Node + Chromium printing a 9-page invoice is ~350 MB
 * of 512 MB, and Render's free plan sleeps the whole instance when idle anyway.
 * PDF_IDLE_CLOSE_MS > 0 closes it after that long without PDFs instead (for hosts
 * that need the memory back). It is also recycled every RECYCLE_AFTER PDFs so a
 * long-lived Chromium can't creep up in memory. One page, PDFs one at a time.
 */
const IDLE_CLOSE_MS = Number(process.env.PDF_IDLE_CLOSE_MS ?? 0);
const RECYCLE_AFTER = 250;
const LOW_MEMORY_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-dev-shm-usage",
  "--font-render-hinting=none",
  "--disable-gpu",
  "--disable-extensions",
  "--disable-background-networking",
  "--disable-default-apps",
  "--disable-sync",
  "--no-first-run",
  "--no-zygote",
  // One process instead of browser + renderer + utility: a third of the start-up
  // time and fewer processes on a tiny host. A crash takes the whole browser down,
  // which is handled below (it is simply started again on the next PDF).
  "--single-process",
  "--mute-audio",
  "--js-flags=--max-old-space-size=128",
];

let browserPromise: Promise<Browser> | null = null;
let pagePromise: Promise<Page> | null = null;
let idleTimer: NodeJS.Timeout | null = null;

function launchBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const started = performance.now();
    browserPromise = puppeteer
      .launch({ headless: true, executablePath: env.PUPPETEER_EXECUTABLE_PATH, args: LOW_MEMORY_ARGS, protocolTimeout: 120_000 })
      .then((b) => {
        stats.launches++;
        stats.sinceLaunch = 0;
        stats.lastLaunchMs = Math.round(performance.now() - started);
        b.on("disconnected", () => {
          // Crashed or closed: the next PDF starts a fresh one.
          browserPromise = null;
          pagePromise = null;
        });
        return b;
      })
      .catch((e) => {
        browserPromise = null;
        throw e;
      });
  }
  return browserPromise;
}

/** Our own HTML only: JavaScript off, and nothing may be fetched from the network. */
function blockNetwork(req: HTTPRequest) {
  const url = req.url();
  if (url.startsWith("data:") || url === "about:blank") return void req.continue();
  stats.blockedRequests++;
  void req.abort("blockedbyclient");
}

async function openPage(): Promise<Page> {
  const browser = await launchBrowser();
  const page = await browser.newPage();
  await page.setJavaScriptEnabled(false);
  await page.setRequestInterception(true);
  page.on("request", blockNetwork);
  page.on("error", () => {
    pagePromise = null;
  });
  return page;
}

/** The shared page, opened on first use and reused for every PDF. */
function getPage(): { page: Promise<Page>; reused: boolean; browserRunning: boolean } {
  const browserRunning = !!browserPromise;
  if (pagePromise) return { page: pagePromise, reused: true, browserRunning };
  pagePromise = openPage().catch((e) => {
    pagePromise = null;
    throw e;
  });
  return { page: pagePromise, reused: false, browserRunning };
}

function scheduleIdleClose() {
  if (idleTimer) clearTimeout(idleTimer);
  if (stats.sinceLaunch >= RECYCLE_AFTER && pending === 0) {
    // Fresh Chromium in the background; the next PDF waits for it only if it comes very soon.
    void closeBrowser().then(() => warmPdfEngine());
    return;
  }
  if (IDLE_CLOSE_MS <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending === 0) void closeBrowser();
  }, IDLE_CLOSE_MS);
  idleTimer.unref();
}

/**
 * Starts Chromium and opens the page ahead of time (e.g. when someone opens a
 * document's actions), so the click itself doesn't pay the start-up.
 */
export function warmPdfEngine(): void {
  scheduleIdleClose();
  if (pagePromise) return;
  void getPage().page.catch((err) => logger.warn({ err }, "PDF engine warm-up failed"));
}

/** Called once the server is listening: Chromium starts while nobody is waiting for it. */
export function startPdfEngineSoon(delayMs = 15_000): void {
  if (process.env.PDF_PREWARM === "false") return;
  setTimeout(() => warmPdfEngine(), delayMs).unref();
}

export async function closeBrowser(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const b = browserPromise ? await browserPromise.catch(() => null) : null;
  browserPromise = null;
  pagePromise = null;
  await b?.close().catch(() => undefined);
}

// ─── Queue: one PDF at a time ────────────────────────────────────────────────

let queue: Promise<unknown> = Promise.resolve();
let pending = 0;

/**
 * Runs PDF jobs one after another on the single page. Measured on 0.1 CPU,
 * two renders at once take as long as two in a row and need a second page's
 * memory, so there is no gain from parallelism here. Identical documents never
 * queue twice (see documentPdf).
 */
function serial<T>(job: () => Promise<T>): Promise<T> {
  pending++;
  stats.maxQueueDepth = Math.max(stats.maxQueueDepth, pending);
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const run = queue.then(job, job);
  queue = run
    .catch(() => undefined)
    .finally(() => {
      pending--;
      scheduleIdleClose();
    });
  return run;
}

// ─── HTML ────────────────────────────────────────────────────────────────────

const ASSET_RE = /\/api\/public\/assets\/([A-Za-z0-9]+)/;
/** Uploaded assets never change (a new logo is a new asset), so their data URLs are kept. */
const assetCache = new Map<string, string>();
const ASSET_CACHE_MAX = 8;

async function inlineUrl(url: string): Promise<string | null> {
  const id = url.match(ASSET_RE)?.[1];
  if (id) {
    const hit = assetCache.get(id);
    if (hit) return hit;
    const asset = await prisma.asset.findUnique({ where: { id }, select: { mimeType: true, data: true } });
    if (!asset) return null;
    const data = `data:${asset.mimeType};base64,${Buffer.from(asset.data).toString("base64")}`;
    assetCache.set(id, data);
    while (assetCache.size > ASSET_CACHE_MAX) assetCache.delete(assetCache.keys().next().value!);
    return data;
  }
  // A logo hosted elsewhere (or a path on this API or the web app) is fetched once here and
  // kept; Chromium itself never touches the network.
  const candidates = /^https?:\/\//.test(url) ? [url] : url.startsWith("/") ? [`${env.API_URL}${url}`, `${env.APP_URL}${url}`] : [];
  const hit = assetCache.get(url);
  if (hit !== undefined) return hit || null; // "" = tried before and not available
  for (const u of candidates) {
    try {
      const res = await fetch(u, { signal: AbortSignal.timeout(4000) });
      const type = res.headers.get("content-type") ?? "";
      if (!res.ok || !type.startsWith("image/")) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 2_000_000) continue;
      const data = `data:${type.split(";")[0]};base64,${buf.toString("base64")}`;
      assetCache.set(url, data);
      while (assetCache.size > ASSET_CACHE_MAX) assetCache.delete(assetCache.keys().next().value!);
      return data;
    } catch {
      // Unreachable or slow: try the next place, else print without the image.
    }
  }
  // Remembered as missing so later PDFs don't wait on it again (until restart).
  if (candidates.length) assetCache.set(url, "");
  return null;
}

/** Inline the logo(s) as data URLs so rendering never needs the network. */
async function assetResolver(doc: RenderableDocument): Promise<(url: string) => string> {
  const urls = [...new Set([doc.layout.header?.logoUrl, doc.business.logoUrl].filter((u): u is string => !!u && !u.startsWith("data:")))];
  const map = new Map<string, string>();
  await Promise.all(urls.map(async (u) => map.set(u, (await inlineUrl(u)) ?? "")));
  // Anything not inlined would be blocked anyway: render no image rather than a broken one.
  return (url) => (url.startsWith("data:") ? url : (map.get(url) ?? ""));
}

export interface HtmlTimings {
  assetMs: number;
  qrMs: number;
  reactRenderMs: number;
}

export async function renderDocumentHtml(doc: RenderableDocument, timings?: HtmlTimings): Promise<string> {
  let t = performance.now();
  const [qr, resolveUrl] = await Promise.all([
    upiQrSvgFor(doc).then((q) => {
      if (timings) timings.qrMs = Math.round(performance.now() - t);
      return q;
    }),
    assetResolver(doc).then((r) => {
      if (timings) timings.assetMs = Math.round(performance.now() - t);
      return r;
    }),
  ]);
  t = performance.now();
  const body = renderToStaticMarkup(createElement(DocumentRenderer, { doc, upiQrSvg: qr, resolveUrl, withStyles: false }));
  if (timings) timings.reactRenderMs = Math.round(performance.now() - t);
  const title = escapeHtml(`${DOCUMENT_TYPE_LABEL[doc.type]} ${doc.number ?? ""}`.trim());
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>${geistFontCss()}
@page { size: A4; }
html, body { margin: 0; padding: 0; background: #fff; }
${DOCUMENT_CSS}
</style></head><body>${body}</body></html>`;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

// ─── Printing ────────────────────────────────────────────────────────────────

export interface PdfPerf extends HtmlTimings {
  requestId: string;
  documentId: string;
  source: string;
  itemCount: number;
  cacheHit: boolean;
  coalesced: boolean;
  queueWaitMs: number;
  browserLaunchMs: number;
  browserReused: boolean;
  pageReused: boolean;
  pageSetupMs: number;
  contentReadyMs: number;
  fontReadyMs: number;
  pdfGenerationMs: number;
  pdfSizeBytes: number;
  pageCount: number;
  blockedRequests: number;
  dbMs?: number;
  totalMs: number;
}

const ms = (t: number) => Math.round(performance.now() - t);

async function printPdf(doc: RenderableDocument, html: string, perf: PdfPerf): Promise<Buffer> {
  let t = performance.now();
  const launchesBefore = stats.launches;
  const slot = getPage();
  const page = await slot.page;
  perf.browserReused = slot.browserRunning && stats.launches === launchesBefore;
  perf.pageReused = slot.reused;
  perf.pageSetupMs = ms(t);
  perf.browserLaunchMs = perf.browserReused ? 0 : stats.lastLaunchMs;
  const blockedBefore = stats.blockedRequests;
  try {
    t = performance.now();
    // Everything is inline (fonts, logo, QR), so "load" fires as soon as it's parsed.
    await page.setContent(html, { waitUntil: "load", timeout: 60_000 });
    perf.contentReadyMs = ms(t);
    t = performance.now();
    // Geist is a data: font; wait until it's decoded so no text falls back to another font.
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    perf.fontReadyMs = ms(t);
    const label = escapeHtml(`${doc.business.name}  ·  ${DOCUMENT_TYPE_LABEL[doc.type]} ${doc.number ?? ""}`);
    t = performance.now();
    const pdf = await page.pdf({
      format: "A4",
      printBackground: true,
      preferCSSPageSize: false,
      margin: { top: "14mm", bottom: "16mm", left: "13mm", right: "13mm" },
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate: `<div style="width:100%;padding:0 13mm;font-family:Helvetica,Arial,sans-serif;font-size:7pt;color:#8b9588;display:flex;justify-content:space-between;">
        <span>${label}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`,
      timeout: 120_000,
    });
    perf.pdfGenerationMs = ms(t);
    perf.blockedRequests = stats.blockedRequests - blockedBefore;
    stats.sinceLaunch++;
    return Buffer.from(pdf);
  } catch (err) {
    // A page that failed half-way may be in any state: start the next PDF on a fresh one.
    pagePromise = null;
    void page.close().catch(() => undefined);
    throw err;
  }
}

function pageCount(pdf: Buffer): number {
  return (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
}

/** Renders and prints one document, with stage timings in `perf`. Used by the cache below. */
export async function generateDocumentPdf(doc: RenderableDocument, perf?: PdfPerf): Promise<Buffer> {
  const p = perf ?? newPerf("direct", "direct");
  const html = await renderDocumentHtml(doc, p);
  const queued = performance.now();
  return serial(() => {
    p.queueWaitMs = ms(queued);
    return printPdf(doc, html, p);
  });
}

// ─── Cache and single-flight ─────────────────────────────────────────────────

/*
 * Finished PDFs, keyed by a hash of exactly what is printed (the renderable
 * document plus the template version). Anything that changes the PDF (an edit,
 * a payment, a previous invoice on the bill being paid, a new logo) changes the
 * key, so a cached PDF is never stale. A request for a PDF that is already being
 * made joins that render instead of starting another one. Bounded by count,
 * bytes and age; failures are never cached.
 */
const PDF_CACHE_TTL_MS = 30 * 60_000;
const PDF_CACHE_MAX = 12;
const PDF_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const pdfCache = new Map<string, { at: number; bytes: number; pdf: Promise<Buffer> }>();

function cacheKey(doc: RenderableDocument): string {
  return createHash("sha256").update(TEMPLATE_VERSION).update(JSON.stringify(doc)).digest("base64url");
}

function trimCache() {
  const now = Date.now();
  let bytes = 0;
  for (const [k, v] of pdfCache) {
    if (now - v.at > PDF_CACHE_TTL_MS) pdfCache.delete(k);
    else bytes += v.bytes;
  }
  // Oldest first (Map keeps insertion order; hits are re-inserted).
  while (pdfCache.size > PDF_CACHE_MAX || bytes > PDF_CACHE_MAX_BYTES) {
    const [k, v] = pdfCache.entries().next().value!;
    bytes -= v.bytes;
    pdfCache.delete(k);
  }
}

function newPerf(documentId: string, source: string, requestId?: string): PdfPerf {
  return {
    requestId: requestId ?? randomUUID().slice(0, 8),
    documentId,
    source,
    itemCount: 0,
    cacheHit: false,
    coalesced: false,
    queueWaitMs: 0,
    assetMs: 0,
    qrMs: 0,
    reactRenderMs: 0,
    browserLaunchMs: 0,
    browserReused: false,
    pageReused: false,
    pageSetupMs: 0,
    contentReadyMs: 0,
    fontReadyMs: 0,
    pdfGenerationMs: 0,
    pdfSizeBytes: 0,
    pageCount: 0,
    blockedRequests: 0,
    totalMs: 0,
  };
}

export interface PdfRequestContext {
  /** download | print | public | email | prefetch */
  source?: string;
  requestId?: string;
  /** Time the caller spent loading the document from the database. */
  dbMs?: number;
}

/**
 * The one way to get a document's PDF (download, print, public page, email
 * attachment, prefetch). Logs a PDF_PERFORMANCE line per request, without any
 * customer details.
 */
export function documentPdf(doc: { id: string }, render: () => RenderableDocument, ctx: PdfRequestContext = {}): Promise<Buffer> {
  const started = performance.now();
  const r = render();
  const key = cacheKey(r);
  const perf = newPerf(doc.id, ctx.source ?? "download", ctx.requestId);
  perf.dbMs = ctx.dbMs;
  perf.itemCount = r.groups.reduce((n, g) => n + g.items.length, 0);
  const hit = pdfCache.get(key);
  if (hit && Date.now() - hit.at < PDF_CACHE_TTL_MS) {
    // Finished: a cache hit. Still being made: this request joins it.
    pdfCache.delete(key);
    pdfCache.set(key, hit);
    const settled = hit.bytes > 0;
    stats.cacheHits++;
    return hit.pdf.then((buf) => {
      Object.assign(perf, { cacheHit: settled, coalesced: !settled, pdfSizeBytes: buf.length, totalMs: ms(started) });
      if (!settled) stats.coalesced++;
      logPerf(perf);
      return buf;
    });
  }
  stats.generated++;
  const entry = { at: Date.now(), bytes: 0, pdf: null as unknown as Promise<Buffer> };
  entry.pdf = generateDocumentPdf(r, perf).then(
    (buf) => {
      entry.bytes = buf.length;
      trimCache();
      Object.assign(perf, { pdfSizeBytes: buf.length, pageCount: pageCount(buf), totalMs: ms(started) });
      logPerf(perf);
      return buf;
    },
    (err) => {
      if (pdfCache.get(key) === entry) pdfCache.delete(key);
      stats.failures++;
      logger.warn({ requestId: perf.requestId, documentId: doc.id, source: perf.source, totalMs: ms(started) }, "PDF_PERFORMANCE failed");
      throw err;
    },
  );
  pdfCache.set(key, entry);
  trimCache();
  return entry.pdf;
}

function logPerf(perf: PdfPerf) {
  logger.info({ ...perf }, "PDF_PERFORMANCE");
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

const stats = { sinceLaunch: 0, launches: 0, lastLaunchMs: 0, generated: 0, cacheHits: 0, coalesced: 0, failures: 0, blockedRequests: 0, maxQueueDepth: 0 };

/** Counters for diagnostics and benchmarks. */
export function pdfStats() {
  return { ...stats, queueDepth: pending, cachedPdfs: pdfCache.size, browserRunning: !!browserPromise };
}

export function pdfFilename(doc: RenderableDocument): string {
  const who = (doc.customer.name || "customer").replace(/[^A-Za-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 40);
  return `${doc.number ?? DOCUMENT_TYPE_LABEL[doc.type]}-${who}.pdf`;
}
