"use client";

/**
 * Invoice scanning happens in the browser: the file is fingerprinted, PDFs are
 * rendered to page images with pdf.js (and their text layer read), photos are
 * straightened and downscaled. Only page images go to the server, one per
 * request, to be read and discarded. The original stays in this tab's memory
 * so the reviewer can see it next to the draft; it is never stored anywhere.
 */

export interface ScanPage {
  image: string; // data:image/jpeg;base64,...
  text: string | null;
  width: number;
  height: number;
}

export interface PreparedFile {
  file: File;
  hash: string;
  pages: ScanPage[];
  objectUrl: string;
}

const MAX_SIDE = 1600;
const MAX_PAGES = 10;
export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const ACCEPTED = "application/pdf,image/jpeg,image/png,image/webp,image/heic,image/heif";

export async function sha256(file: Blob): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function canvasToJpeg(canvas: HTMLCanvasElement, quality = 0.85): string {
  return canvas.toDataURL("image/jpeg", quality);
}

function fit(w: number, h: number) {
  const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
  return { w: Math.round(w * scale), h: Math.round(h * scale), scale };
}

async function imagePage(file: File): Promise<ScanPage> {
  // createImageBitmap applies EXIF orientation, so phone photos come out upright.
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => {
    throw new Error("This photo format can't be read in this browser. Save it as JPG or PNG and try again.");
  });
  const { w, h } = fit(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return { image: canvasToJpeg(canvas), text: null, width: w, height: h };
}

async function pdfPages(file: File, onProgress?: (done: number, total: number) => void): Promise<ScanPage[]> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  if (doc.numPages > MAX_PAGES) throw new Error(`This PDF has ${doc.numPages} pages. Scan up to ${MAX_PAGES} pages at a time.`);
  const out: ScanPage[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const { scale } = fit(base.width * 2, base.height * 2);
    const viewport = page.getViewport({ scale: 2 * scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    const content = await page.getTextContent();
    const text = content.items
      .map((i) => ("str" in i ? i.str + (i.hasEOL ? "\n" : " ") : ""))
      .join("")
      .replace(/[ \t]+/g, " ")
      .trim();
    out.push({ image: canvasToJpeg(canvas), text: text.length > 20 ? text : null, width: canvas.width, height: canvas.height });
    onProgress?.(n, doc.numPages);
  }
  await doc.destroy();
  return out;
}

export async function prepareFile(file: File, onProgress?: (done: number, total: number) => void): Promise<PreparedFile> {
  if (file.size > MAX_FILE_BYTES) throw new Error("Files up to 15 MB can be scanned.");
  const hash = await sha256(file);
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  const pages = isPdf ? await pdfPages(file, onProgress) : [await imagePage(file)];
  return { file, hash, pages, objectUrl: URL.createObjectURL(file) };
}

// ─── In-memory originals for the review screen (this tab only) ───────────────

const originals = new Map<string, PreparedFile>(); // by file hash

export function keepOriginal(p: PreparedFile) {
  originals.set(p.hash, p);
}
export function originalFor(hash: string | null | undefined): PreparedFile | null {
  return hash ? (originals.get(hash) ?? null) : null;
}
