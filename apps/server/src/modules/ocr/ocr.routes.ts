import { Router } from "express";
import { ocrPageInput, ocrStartInput } from "@organo/shared";
import { z } from "zod";
import { ApiError, created, handler, ok, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { ocrProvider } from "../../integrations/ocr/ocr.provider";
import { finishScan, readPage, retryScan, startScan } from "./ocr.service";
import { assertVisible, outletParamGuard, requestScope, resolveWriteOutlet } from "../../lib/outlets";

/**
 * Invoice scanning. The browser turns the file into page images (and the PDF text
 * layer), sends them one page at a time, then asks to finish: the server merges,
 * checks and creates a draft bill for a person to review. No file is stored.
 */
export const ocrRouter = Router();

const upload = requirePermission("ocr:upload");

ocrRouter.param("id", outletParamGuard(async (id) => {
  const scan = await prisma.ocrDocument.findUnique({ where: { id }, select: { outletId: true } });
  return scan ? scan.outletId : undefined;
}, "Scan"));

ocrRouter.get("/status", handler(async (_req, res) => ok(res, { configured: ocrProvider().configured, provider: ocrProvider().name, model: ocrProvider().model })));

ocrRouter.get(
  "/scans",
  requirePermission("purchases:read"),
  handler(async (req, res) => {
    const { status } = parse(z.object({ status: z.string().optional() }), req.query);
    const scope = requestScope(req);
    const rows = await prisma.ocrDocument.findMany({
      where: { ...(status ? { status: status as never } : {}), ...(scope ? { outletId: { in: scope } } : {}) },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { purchaseBill: { select: { id: true, number: true, status: true, grandTotal: true, vendorInvoiceNumber: true, vendor: { select: { name: true } } } }, uploadedBy: { select: { name: true } } },
    });
    ok(res, serialize(rows.map(({ merged: _m, ...r }) => r)));
  }),
);

ocrRouter.get(
  "/scans/:id",
  requirePermission("purchases:read"),
  handler(async (req, res) => {
    const scan = await prisma.ocrDocument.findUnique({
      where: { id: param(req, "id") },
      include: { extractions: { orderBy: { createdAt: "asc" }, select: { id: true, page: true, model: true, error: true, inputTokens: true, outputTokens: true, durationMs: true, hadTextLayer: true, createdAt: true } } },
    });
    if (!scan) throw ApiError.notFound("Scan");
    assertVisible(req, scan.outletId, "Scan");
    ok(res, serialize(scan));
  }),
);

ocrRouter.post(
  "/scans",
  upload,
  handler(async (req, res) => {
    const input = parse(ocrStartInput, req.body);
    const outlet = await resolveWriteOutlet(req, typeof req.body?.outletId === "string" ? (req.body.outletId as string) : undefined);
    const r = await startScan({ ...input, outletId: outlet.id }, req.user?.id);
    created(res, serialize(r));
  }),
);

ocrRouter.post(
  "/scans/:id/pages/:page",
  upload,
  handler(async (req, res) => {
    const input = parse(ocrPageInput, req.body);
    const page = Number(param(req, "page"));
    if (!Number.isInteger(page)) throw ApiError.badRequest("Page must be a number");
    ok(res, await readPage(param(req, "id"), page, input));
  }),
);

ocrRouter.post(
  "/scans/:id/finish",
  upload,
  handler(async (req, res) => ok(res, serialize(await finishScan(param(req, "id"), req.user?.id)))),
);

ocrRouter.post(
  "/scans/:id/retry",
  upload,
  handler(async (req, res) => ok(res, serialize(await retryScan(param(req, "id"), req.user?.id)))),
);
