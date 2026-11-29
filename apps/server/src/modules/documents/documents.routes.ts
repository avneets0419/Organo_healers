import { Router } from "express";
import type { Prisma as P } from "@prisma/client";
import { DOCUMENT_TYPES, documentInput, documentListQuery, documentStatusInput } from "@organo/shared";
import { z } from "zod";
import { env } from "../../config/env";
import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { activeEntryForSource } from "../accounting/engine";
import { requirePermission } from "../../middleware/auth";
import { assertVisible, outletParamGuard, requestScope, resolveWriteOutlet, scopeWhere } from "../../lib/outlets";
import {
  convertProforma,
  createDocument,
  duplicateDocument,
  getDocument,
  finalizeDocument,
  createCreditNote,
  createSalesDebitNote,
  refreshOverdue,
  setDocumentStatus,
  toRenderable,
  updateDocument,
  type FullDocument,
} from "./documents.service";

export const documentsRouter = Router();

// Every /:id route: a document from an outlet you can't access doesn't exist for you.
documentsRouter.param(
  "id",
  outletParamGuard(async (id) => (await prisma.document.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Document"),
);

export async function presentDocument(doc: FullDocument) {
  const { allocations, ...rest } = doc;
  const posting = await activeEntryForSource(prisma, "document", doc.id);
  return {
    ...(serialize(rest) as object),
    // What was received against this document; a payment may cover several invoices.
    payments: allocations.map((a) => ({
      id: a.payment.id,
      number: a.payment.number,
      amount: a.amount.toString(),
      paymentTotal: a.payment.amount.toString(),
      method: a.payment.method,
      reference: a.payment.reference,
      notes: a.payment.notes,
      paidAt: a.payment.paidAt.toISOString(),
      account: a.payment.account?.name ?? null,
    })),
    posting: posting ? { id: posting.id, number: posting.number, date: posting.date.toISOString().slice(0, 10) } : null,
    publicUrl: `${env.APP_URL}/i/${doc.publicToken}`,
    renderable: toRenderable(doc),
  };
}

documentsRouter.get(
  "/",
  handler(async (req, res) => {
    const q = parse(documentListQuery, req.query);
    await refreshOverdue();
    const term = q.q?.trim();
    const where: P.DocumentWhereInput = {
      ...scopeWhere(requestScope(req)),
      ...(q.type ? { type: q.type } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.customerId ? { customerId: q.customerId } : {}),
      ...(q.from || q.to ? { issueDate: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } } : {}),
      ...(term
        ? {
            OR: [
              { number: { contains: term, mode: "insensitive" } },
              { customer: { name: { contains: term, mode: "insensitive" } } },
              { customer: { phone: { contains: term.replace(/\D/g, "") || term } } },
              { title: { contains: term, mode: "insensitive" } },
            ],
          }
        : {}),
    };
    const orderBy: P.DocumentOrderByWithRelationInput[] =
      q.sort === "oldest"
        ? [{ issueDate: "asc" }]
        : q.sort === "amount"
          ? [{ grandTotal: "desc" }]
          : q.sort === "due"
            ? [{ dueDate: { sort: "asc", nulls: "last" } }]
            : [{ issueDate: "desc" }, { number: "desc" }];
    const [total, rows, sums] = await Promise.all([
      prisma.document.count({ where }),
      prisma.document.findMany({
        where,
        orderBy,
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        select: {
          id: true, type: true, number: true, status: true, title: true, issueDate: true, dueDate: true, validUntil: true,
          grandTotal: true, amountPaid: true, balanceDue: true, sentAt: true, viewedAt: true, publicToken: true,
          customer: { select: { id: true, name: true, phone: true, email: true } },
          outlet: { select: { id: true, name: true, code: true } },
          sourceDocument: { select: { id: true, number: true } },
          derivedDocuments: { select: { id: true, number: true } },
          _count: { select: { items: true } },
        },
      }),
      prisma.document.aggregate({ where: { ...where, status: { not: "CANCELLED" } }, _sum: { grandTotal: true, balanceDue: true, amountPaid: true } }),
    ]);
    ok(res, serialize(rows), {
      ...pageMeta(q.page, q.pageSize, total),
      sums: {
        grandTotal: sums._sum.grandTotal?.toString() ?? "0",
        balanceDue: sums._sum.balanceDue?.toString() ?? "0",
        amountPaid: sums._sum.amountPaid?.toString() ?? "0",
      },
    });
  }),
);

documentsRouter.get(
  "/:id",
  handler(async (req, res) => ok(res, await presentDocument(await getDocument(param(req, "id"))))),
);

documentsRouter.post(
  "/",
  requirePermission("documents:write"),
  handler(async (req, res) => {
    const data = parse(documentInput, req.body);
    await assertPreviousVisible(req, data.previousDueIds);
    const outlet = await resolveWriteOutlet(req, data.outletId);
    created(res, await presentDocument(await createDocument(data, { userId: req.user?.id, outletId: outlet.id })));
  }),
);

/** Previous invoices shown on a bill must be ones this user can see (other outlets read as "not found"). */
async function assertPreviousVisible(req: Parameters<typeof assertVisible>[0], ids: string[] | undefined) {
  if (!ids?.length) return;
  const docs = await prisma.document.findMany({ where: { id: { in: ids } }, select: { id: true, outletId: true } });
  for (const id of ids) assertVisible(req, docs.find((d) => d.id === id)?.outletId ?? "", "Invoice");
}

documentsRouter.put(
  "/:id",
  requirePermission("documents:write"),
  handler(async (req, res) => {
    const data = parse(documentInput, req.body);
    await assertPreviousVisible(req, data.previousDueIds);
    ok(res, await presentDocument(await updateDocument(param(req, "id"), data, req.user?.id)));
  }),
);

documentsRouter.post(
  "/:id/status",
  requirePermission("documents:write"),
  handler(async (req, res) => {
    const { status, note } = parse(documentStatusInput, req.body);
    ok(res, await presentDocument(await setDocumentStatus(param(req, "id"), status, req.user?.id, note)));
  }),
);

documentsRouter.post(
  "/:id/convert",
  requirePermission("documents:write"),
  handler(async (req, res) => created(res, await presentDocument(await convertProforma(param(req, "id"), req.user?.id)))),
);

documentsRouter.post(
  "/:id/duplicate",
  requirePermission("documents:write"),
  handler(async (req, res) => {
    const { type } = parse(z.object({ type: z.enum(DOCUMENT_TYPES).optional() }), req.body ?? {});
    // The copy is made at the outlet you're working in (when you pick one), else the original's.
    const outletId = requestScope(req)?.length === 1 ? (await resolveWriteOutlet(req)).id : undefined;
    created(res, await presentDocument(await duplicateDocument(param(req, "id"), type, req.user?.id, outletId)));
  }),
);

documentsRouter.get(
  "/:id/activities",
  handler(async (req, res) => {
    const id = param(req, "id");
    if (!(await prisma.document.findUnique({ where: { id }, select: { id: true } }))) throw ApiError.notFound("Document");
    const rows = await prisma.activity.findMany({
      where: { documentId: id },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { user: { select: { name: true } } },
    });
    ok(res, serialize(rows));
  }),
);

documentsRouter.post(
  "/:id/finalize",
  requirePermission("documents:write"),
  handler(async (req, res) => ok(res, await presentDocument(await finalizeDocument(param(req, "id"), req.user?.id)))),
);

documentsRouter.post(
  "/:id/credit-note",
  requirePermission("documents:write"),
  handler(async (req, res) => {
    const input = parse(
      z.object({
        date: z.coerce.date().default(() => new Date()),
        reason: z.string().trim().min(3, "Say why the credit note is issued").max(500),
        lines: z.array(z.object({ itemId: z.string().min(1), quantity: z.string().regex(/^\d+(\.\d{1,3})?$/) })).min(1),
      }),
      req.body,
    );
    created(res, await presentDocument(await createCreditNote(param(req, "id"), input, req.user?.id)));
  }),
);

documentsRouter.post(
  "/:id/debit-note",
  requirePermission("documents:write"),
  handler(async (req, res) => {
    const input = parse(
      z.object({
        date: z.coerce.date().default(() => new Date()),
        description: z.string().trim().min(1).max(200),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "Amount like 1500 or 1500.50"),
        taxRate: z.string().regex(/^\d+(\.\d{1,2})?$/).default("0"),
        reason: z.string().trim().max(500).nullish(),
      }),
      req.body,
    );
    created(res, await presentDocument(await createSalesDebitNote(param(req, "id"), input, req.user?.id)));
  }),
);
