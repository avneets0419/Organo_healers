import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Agent } from "supertest";
import { prisma } from "../src/lib/prisma";
import { closeBrowser, documentPdf, pdfStats, renderDocumentHtml } from "../src/integrations/pdf/pdf.service";
import { benchDocument } from "../scripts/pdf-bench";
import { login } from "./helpers";

/**
 * PDF service: one render per unique document content (concurrent requests
 * share it), a changed document never gets an old PDF, the email path reuses
 * the download's PDF, and Chromium never fetches anything from the network.
 */

let owner: Agent;

beforeAll(async () => {
  owner = (await login()) as unknown as Agent;
});

afterAll(async () => {
  await closeBrowser();
});

const isPdf = (b: Buffer) => b.subarray(0, 5).toString("latin1") === "%PDF-";

describe("PDF generation", () => {
  it("concurrent requests for the same document make one PDF; later ones are cache hits", async () => {
    const doc = benchDocument(12, "pdf-same");
    const before = pdfStats().generated;
    const all = await Promise.all(Array.from({ length: 4 }, () => documentPdf(doc, () => doc)));
    expect(pdfStats().generated - before).toBe(1);
    expect(all.every((b) => b === all[0])).toBe(true);
    expect(isPdf(all[0]!)).toBe(true);
    const hits = pdfStats().cacheHits;
    const again = await documentPdf(doc, () => doc, { source: "email" });
    expect(again).toBe(all[0]);
    expect(pdfStats().cacheHits).toBe(hits + 1);
  });

  it("any change to what is printed makes a new PDF (no stale cache)", async () => {
    const doc = benchDocument(5, "pdf-change");
    const first = await documentPdf(doc, () => doc);
    const paid = { ...doc, totals: { ...doc.totals, amountPaid: "100.00" } };
    const before = pdfStats().generated;
    const second = await documentPdf(paid, () => paid);
    expect(pdfStats().generated - before).toBe(1);
    expect(second).not.toBe(first);
    // A previous invoice on the bill being paid changes the PDF though this invoice didn't change.
    const withDues = { ...doc, previousDues: [{ documentId: "x", number: "INV-1", date: doc.issueDate, balance: "500.00", balanceNow: "500.00" }] };
    const collected = { ...withDues, previousDues: [{ ...withDues.previousDues[0]!, balanceNow: "0.00" }] };
    const a = await documentPdf(withDues, () => withDues);
    const b = await documentPdf(collected, () => collected);
    expect(a).not.toBe(b);
  });

  it("never touches the network: a logo that can't be fetched is left out instead of waited on", async () => {
    const doc = { ...benchDocument(2, "pdf-net"), business: { ...benchDocument(2).business, logoUrl: "http://127.0.0.1:9/logo.png" } };
    const html = await renderDocumentHtml(doc);
    expect(html).not.toContain("127.0.0.1");
    const blocked = pdfStats().blockedRequests;
    const t = Date.now();
    const pdf = await documentPdf(doc, () => doc);
    expect(isPdf(pdf)).toBe(true);
    expect(pdfStats().blockedRequests).toBe(blocked);
    expect(Date.now() - t).toBeLessThan(20_000);
  });

  it("prepare starts the PDF; the download that follows reuses it", async () => {
    const c = await owner.post("/api/customers").send({ name: "Pdf Prefetch Customer", phone: "9876533001" });
    const inv = await owner.post("/api/documents").send({
      type: "INVOICE",
      customerId: c.body.data.id,
      issueDate: "2026-12-06",
      status: "SENT",
      groups: [{ name: "", items: [{ name: "Areca palm", quantity: "1", rate: "1500", taxRate: "5" }] }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const id = inv.body.data.id;
    const before = pdfStats().generated;
    expect((await owner.post(`/api/documents/${id}/pdf/prepare`)).status).toBe(202);
    const res = await owner.get(`/api/documents/${id}/pdf?download=1`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on("data", (d: Buffer) => chunks.push(d));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(isPdf(res.body as Buffer)).toBe(true);
    expect(pdfStats().generated - before).toBe(1);
    expect((await prisma.document.findUniqueOrThrow({ where: { id } })).grandTotal.toString()).toBe("1575");
  });
});
