/** Does printing two PDFs at once beat one after the other on this CPU? (decides the queue). */
import puppeteer from "puppeteer";
import { renderDocumentHtml } from "../src/integrations/pdf/pdf.service";
import { benchDocument } from "./pdf-bench";

const b = await puppeteer.launch({ headless: true, executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-zygote", "--single-process", "--disable-gpu"] });
const pages = [await b.newPage(), await b.newPage()];
const [h1, h2] = await Promise.all([renderDocumentHtml(benchDocument(20, "a")), renderDocumentHtml(benchDocument(20, "b"))]);
const print = async (i: number, html: string) => {
  const p = pages[i]!;
  await p.setContent(html, { waitUntil: "load" });
  await p.pdf({ format: "A4", printBackground: true, displayHeaderFooter: true, headerTemplate: "<span></span>", footerTemplate: "<span class='pageNumber'></span>", timeout: 120_000 });
};
await print(0, h1); // warm-up
let t = performance.now();
await print(0, h1);
await print(0, h2);
const serialMs = Math.round(performance.now() - t);
t = performance.now();
const ends: number[] = [];
await Promise.all([print(0, h1).then(() => ends.push(Math.round(performance.now() - t))), print(1, h2).then(() => ends.push(Math.round(performance.now() - t)))]);
console.log(JSON.stringify({ serialTotalMs: serialMs, parallelTotalMs: Math.round(performance.now() - t), parallelFinishTimesMs: ends }));
await b.close();
process.exit(0);
