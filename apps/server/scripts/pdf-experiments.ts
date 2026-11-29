/**
 * One-off experiments behind the PDF changes: which Chromium settings and page
 * contents cost time on a starved CPU. Run inside the production image with
 * --cpus=0.1 --memory=512m (Render free). Each variant: best of 2 runs.
 */
import puppeteer, { type Browser, type Page } from "puppeteer";
import { renderDocumentHtml } from "../src/integrations/pdf/pdf.service";
import { benchDocument } from "./pdf-bench";

const ms = (t: number) => Math.round(performance.now() - t);
const BASE = ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none", "--disable-gpu", "--disable-extensions", "--disable-background-networking", "--disable-default-apps", "--disable-sync", "--no-first-run", "--no-zygote", "--mute-audio", "--js-flags=--max-old-space-size=128"];
const FOOTER = `<div style="width:100%;padding:0 13mm;font-family:Helvetica,Arial,sans-serif;font-size:7pt;color:#8b9588;display:flex;justify-content:space-between;"><span>Organo Healers · Invoice</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;

async function launch(args: string[]) {
  const t = performance.now();
  const b = await puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, args });
  return { b, launchMs: ms(t) };
}

async function print(page: Page, html: string, opts: { footer: boolean }) {
  let t = performance.now();
  await page.setContent(html, { waitUntil: "load" });
  await page.evaluateHandle("document.fonts.ready");
  const contentMs = ms(t);
  t = performance.now();
  const pdf = await page.pdf({
    format: "A4",
    printBackground: true,
    margin: { top: "14mm", bottom: "16mm", left: "13mm", right: "13mm" },
    ...(opts.footer ? { displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: FOOTER } : {}),
  });
  return { contentMs, pdfMs: ms(t), kb: Math.round(pdf.length / 1024) };
}

async function best(n: number, fn: () => Promise<Record<string, number>>) {
  const runs = [];
  for (let i = 0; i < n; i++) runs.push(await fn());
  return runs.reduce((a, b) => (a.contentMs + a.pdfMs <= b.contentMs + b.pdfMs ? a : b));
}

const results: Record<string, unknown> = {};

// 1. Launch flags.
for (const [name, args] of [
  ["current", BASE],
  ["+ --single-process", [...BASE, "--single-process"]],
] as const) {
  const { b, launchMs } = await launch([...args]);
  let t = performance.now();
  const p = await b.newPage();
  const firstPage = ms(t);
  t = performance.now();
  const p2 = await b.newPage();
  const secondPage = ms(t);
  results[`launch ${name}`] = { launchMs, firstPage, secondPage };
  await p.close();
  await p2.close();
  await b.close();
}

// 2. Page content and print options, on one warm reused page.
const { b } = await launch(BASE);
const page = await b.newPage();
await page.setJavaScriptEnabled(false);
const medium = benchDocument(20);
const large = benchDocument(80);
const htmlM = await renderDocumentHtml(medium);
const htmlL = await renderDocumentHtml(large);
const noGeist = (h: string) => h.replace(/@font-face\{font-family:"Geist"[^}]*\}/, "");
const smallLogo = (h: string) => h; // logo size measured separately below
results["html kb (medium, large)"] = [Math.round(htmlM.length / 1024), Math.round(htmlL.length / 1024)];
await print(page, htmlM, { footer: true }); // warm-up
results["medium: as now (reused page)"] = await best(2, () => print(page, htmlM, { footer: true }));
results["medium: no embedded Geist font"] = await best(2, () => print(page, noGeist(htmlM), { footer: true }));
results["medium: no footer template"] = await best(2, () => print(page, htmlM, { footer: false }));
results["large: as now (reused page)"] = await best(2, () => print(page, htmlL, { footer: true }));
results["large: no embedded Geist font"] = await best(2, () => print(page, noGeist(htmlL), { footer: true }));
results["large: no footer template"] = await best(2, () => print(page, htmlL, { footer: false }));
void smallLogo;
await b.close();

// 3. Idle browser memory.
const idle = await launch(BASE);
const ip = await idle.b.newPage();
await print(ip, htmlM, { footer: true });
results["chromium rss after one PDF (MB)"] = await rss(idle.b);
await idle.b.close();

async function rss(_b: Browser) {
  const { execSync } = await import("node:child_process");
  const kb = execSync("ps -eo rss,comm | awk '/chrom/ {s+=$1} END {print s}'").toString().trim();
  return Math.round(Number(kb) / 1024);
}

console.log(JSON.stringify(results, null, 2));
process.exit(0);
