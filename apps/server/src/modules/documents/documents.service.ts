import type { DocumentStatus, DocumentType, Prisma as P } from "@prisma/client";
import {
  calculateDocument,
  documentInput,
  DOCUMENT_STATUS_LABEL,
  DOCUMENT_TYPE_LABEL,
  formatINR,
  formatPhone,
  isReceivableType,
  manualStatusesFor,
  normalizeLayout,
  statusesFor,
  type CustomerSnapshot,
  type RenderableDocument,
  type BusinessSnapshot,
} from "@organo/shared";
import type { z } from "zod";
import { logActivity } from "../../lib/activity";
import { ApiError } from "../../lib/http";
import { Prisma, prisma, type Tx } from "../../lib/prisma";
import { syncCustomerStatus } from "../customers/customer-status";
import { syncDocumentPosting } from "../accounting/posting";
import { syncDocumentStock } from "../inventory/stock.service";
import { assertActive, defaultOutlet } from "../../lib/outlets";
import { businessSnapshot, getSettings, settingsLayout } from "../settings/settings.service";
import { newPublicToken, reserveDocumentNumber } from "./numbering";

type DocumentData = z.output<typeof documentInput>;

export const documentInclude = {
  groups: { orderBy: { position: "asc" }, include: { items: { orderBy: { position: "asc" } } } },
  customer: { select: { id: true, name: true, phone: true, email: true, status: true, stateCode: true } },
  outlet: { select: { id: true, name: true, code: true, isActive: true } },
  sourceDocument: { select: { id: true, number: true, type: true, status: true } },
  derivedDocuments: { select: { id: true, number: true, type: true, status: true, grandTotal: true } },
  previousDues: { orderBy: { position: "asc" }, include: { dueDocument: { select: { id: true, number: true, issueDate: true, balanceDue: true } } } },
  allocations: {
    where: { payment: { voidedAt: null } },
    orderBy: { createdAt: "desc" },
    include: {
      payment: { select: { id: true, number: true, amount: true, method: true, reference: true, notes: true, paidAt: true, account: { select: { name: true } } } },
    },
  },
  createdBy: { select: { id: true, name: true } },
} satisfies P.DocumentInclude;

export type FullDocument = P.DocumentGetPayload<{ include: typeof documentInclude }>;

const D = Prisma.Decimal;

function addDays(d: Date, days: number) {
  return new Date(d.getTime() + days * 86_400_000);
}

function customerSnapshotFrom(
  c: { name: string; companyName: string | null; phone: string | null; email: string | null; gstin: string | null; billingAddress: string | null; shippingAddress: string | null },
  overrides: DocumentData["customerOverrides"] = {},
): CustomerSnapshot {
  const pick = <K extends keyof CustomerSnapshot>(k: K, v: CustomerSnapshot[K]) =>
    overrides && k in overrides && overrides[k as keyof typeof overrides] !== undefined
      ? (overrides[k as keyof typeof overrides] as CustomerSnapshot[K])
      : v;
  return {
    name: pick("name", c.name) || c.name,
    companyName: pick("companyName", c.companyName),
    phone: pick("phone", c.phone ? formatPhone(c.phone) : null),
    email: pick("email", c.email),
    gstin: pick("gstin", c.gstin),
    billingAddress: pick("billingAddress", c.billingAddress),
    shippingAddress: pick("shippingAddress", c.shippingAddress),
  };
}

/** Product snapshot defaults for items that reference a catalog product. */
async function resolveItems(tx: Tx, groups: DocumentData["groups"]) {
  const ids = [...new Set(groups.flatMap((g) => g.items.map((i) => i.productId)).filter((x): x is string => !!x))];
  const products = ids.length ? await tx.product.findMany({ where: { id: { in: ids } } }) : [];
  const byId = new Map(products.map((p) => [p.id, p]));
  for (const id of ids) if (!byId.has(id)) throw ApiError.badRequest("A selected product no longer exists. Remove it and add it again.");
  return byId;
}

async function writeGroups(tx: Tx, documentId: string, data: DocumentData, calc: ReturnType<typeof calculateDocument>) {
  const products = await resolveItems(tx, data.groups);
  // Two statements regardless of size: all groups, then all items. Matters on a
  // remote database where every round trip costs real time.
  const groups = await tx.documentGroup.createManyAndReturn({
    data: data.groups.map((g, gi) => ({ documentId, name: g.name, notes: g.notes, position: gi, subtotal: calc.groups[gi]!.subtotal })),
    select: { id: true, position: true },
  });
  const groupId = new Map(groups.map((g) => [g.position, g.id]));
  const items = data.groups.flatMap((g, gi) =>
    g.items.map((it, ii) => {
      const p = it.productId ? products.get(it.productId) : undefined;
      const ic = calc.groups[gi]!.items[ii]!;
      return {
        documentId,
        groupId: groupId.get(gi)!,
        position: ii,
        productId: p?.id ?? null,
        name: it.name,
        sku: it.sku ?? p?.sku ?? null,
        description: it.description ?? null,
        unit: it.unit ?? p?.unit ?? null,
        // Snapshot: a later change to the product's HSN never rewrites a saved line.
        hsnCode: it.hsnCode ?? p?.hsnCode ?? null,
        kind: it.kind ?? p?.kind ?? null,
        attributes: (it.attributes ?? {}) as P.InputJsonValue,
        quantity: it.quantity,
        mrp: it.mrp ?? null,
        rate: it.rate,
        discountType: it.discountType ?? null,
        discountValue: it.discountType ? (it.discountValue ?? null) : null,
        taxRate: it.taxRate ?? "0",
        lineSubtotal: ic.lineSubtotal,
        discountAmount: ic.discountAmount,
        taxableAmount: ic.taxableAmount,
        taxAmount: ic.taxAmount,
        total: ic.total,
      };
    }),
  );
  if (items.length) await tx.documentItem.createMany({ data: items });
}

function totalsData(calc: ReturnType<typeof calculateDocument>) {
  const t = calc.totals;
  return {
    subtotal: t.subtotal,
    itemDiscountTotal: t.itemDiscountTotal,
    discountTotal: t.discountTotal,
    taxableTotal: t.taxableTotal,
    taxTotal: t.taxTotal,
    roundOff: t.roundOff,
    grandTotal: t.grandTotal,
    amountPaid: t.amountPaid,
    balanceDue: t.balanceDue,
  };
}

function activityTypeFor(type: DocumentType, action: "CREATED" | "EDITED" | "SENT" | "STATUS_CHANGED" | "VIEWED") {
  const prefix = type === "INVOICE" || type === "DEBIT_NOTE" || type === "CREDIT_NOTE" ? "INVOICE" : "PROFORMA";
  return `${prefix}_${action}` as P.ActivityCreateInput["type"];
}

export interface CreateOptions {
  userId?: string | null;
  sourceDocumentId?: string;
  /** Seed/import only: keep historical status without side effects. */
  importedFrom?: string;
  /**
   * Outlet already resolved and access-checked by the route. Otherwise the outlet
   * of the source document (conversions, notes), or the first outlet (imports).
   */
  outletId?: string;
}

/**
 * Earlier unpaid invoices shown on a bill. `ids` undefined: unchanged. An invoice
 * already on the bill stays (with its balance as it was) even once paid, so the
 * bill keeps showing what was collected; a newly added one must still be owed.
 * Only issued invoices and debit notes of the same customer qualify.
 */
async function writePreviousDues(tx: Tx, bill: { id: string; type: DocumentType; customerId: string }, ids: string[] | undefined) {
  if (ids === undefined) return;
  const wanted = [...new Set(ids)].filter((id) => id !== bill.id);
  if (bill.type !== "INVOICE" && bill.type !== "PROFORMA") {
    if (wanted.length) throw ApiError.badRequest("Previous outstanding can only be shown on an invoice or proforma");
    return;
  }
  const existing = await tx.documentPreviousDue.findMany({ where: { billId: bill.id } });
  const kept = new Map(existing.map((e) => [e.dueDocumentId, e]));
  await tx.documentPreviousDue.deleteMany({ where: { billId: bill.id, dueDocumentId: { notIn: wanted } } });
  const docs = wanted.length ? await tx.document.findMany({ where: { id: { in: wanted } } }) : [];
  const byId = new Map(docs.map((d) => [d.id, d]));
  let position = 0;
  for (const id of wanted) {
    const d = byId.get(id);
    if (!d || d.customerId !== bill.customerId) throw ApiError.badRequest("A previous invoice doesn't belong to this customer");
    const prior = kept.get(id);
    if (prior) {
      await tx.documentPreviousDue.update({ where: { id: prior.id }, data: { position } });
    } else {
      const issued = d.status !== "CANCELLED" && (d.status !== "DRAFT" || !!d.finalizedAt);
      if ((d.type !== "INVOICE" && d.type !== "DEBIT_NOTE") || !issued) throw ApiError.badRequest(`${d.number} isn't an issued invoice`);
      if (d.balanceDue.lte(0)) continue; // paid off meanwhile: nothing to show
      await tx.documentPreviousDue.create({ data: { billId: bill.id, dueDocumentId: id, balanceAtBill: d.balanceDue, position } });
    }
    position++;
  }
}

export async function createDocument(data: DocumentData, opts: CreateOptions = {}) {
  return prisma.$transaction(
    async (tx) => {
      const [customer, settings, source] = await Promise.all([
        tx.customer.findUnique({ where: { id: data.customerId } }),
        getSettings(tx),
        opts.sourceDocumentId ? tx.document.findUnique({ where: { id: opts.sourceDocumentId }, select: { outletId: true } }) : null,
      ]);
      if (!customer) throw ApiError.notFound("Customer");
      const outletId = opts.outletId ?? source?.outletId ?? (await defaultOutlet(tx)).id;
      const outlet = await tx.outlet.findUniqueOrThrow({ where: { id: outletId } });
      if (!opts.importedFrom) assertActive(outlet);
      const issueDate = data.issueDate ?? new Date();
      const status: DocumentStatus = data.status ?? "DRAFT";

      const calc = calculateDocument(data.groups, {
        discountType: data.discountType,
        discountValue: data.discountValue,
        pricesIncludeTax: settings.pricesIncludeTax,
        roundToRupee: settings.roundToRupee,
      });

      const number = await reserveDocumentNumber(tx, data.type, issueDate, settings, outlet);
      const layout = data.layout ?? settingsLayout(settings);

      const doc = await tx.document.create({
        data: {
          type: data.type,
          number,
          status,
          publicToken: newPublicToken(),
          title: data.title,
          customerId: customer.id,
          outletId: outlet.id,
          customerSnapshot: customerSnapshotFrom(customer, data.customerOverrides) as unknown as P.InputJsonValue,
          businessSnapshot: businessSnapshot(settings, outlet) as unknown as P.InputJsonValue,
          issueDate,
          dueDate:
            data.dueDate === undefined ? (data.type === "INVOICE" ? addDays(issueDate, settings.invoiceDueDays) : null) : data.dueDate,
          validUntil:
            data.validUntil === undefined
              ? data.type === "PROFORMA"
                ? addDays(issueDate, settings.proformaValidDays)
                : null
              : data.validUntil,
          discountType: data.discountType ?? null,
          discountValue: data.discountType ? (data.discountValue ?? null) : null,
          ...totalsData(calc),
          notes: data.notes === undefined ? settings.defaultNotes : data.notes,
          terms: data.terms === undefined ? settings.defaultTerms : data.terms,
          paymentTerms: data.paymentTerms === undefined ? settings.paymentTerms : data.paymentTerms,
          footer: data.footer === undefined ? settings.invoiceFooter : data.footer,
          layout: layout as unknown as P.InputJsonValue,
          sourceDocumentId: opts.sourceDocumentId ?? null,
          createdById: opts.userId ?? null,
          sentAt: status === "SENT" ? issueDate : null,
        },
      });
      await writeGroups(tx, doc.id, data, calc);
      await writePreviousDues(tx, { id: doc.id, type: data.type, customerId: customer.id }, data.previousDueIds);

      await logActivity(tx, {
        type: activityTypeFor(data.type, "CREATED"),
        description: opts.importedFrom
          ? `${DOCUMENT_TYPE_LABEL[data.type]} ${number} imported from ${opts.importedFrom}`
          : `${DOCUMENT_TYPE_LABEL[data.type]} ${number} created for ${formatINR(calc.totals.grandTotal)}`,
        customerId: customer.id,
        documentId: doc.id,
        entityType: "document",
        entityId: doc.id,
        metadata: { number, total: calc.totals.grandTotal, groups: data.groups.length },
        userId: opts.userId,
        touchCustomer: false,
      });

      await syncDocumentStock(tx, doc.id, opts.userId);
      await refreshPaymentStatus(tx, doc.id, opts.userId);
      await syncCustomerStatus(tx, customer.id, { force: true });
      return tx.document.findUniqueOrThrow({ where: { id: doc.id }, include: documentInclude });
    },
    { timeout: 20_000 },
  );
}

const LOCKED: DocumentStatus[] = ["CONVERTED", "CANCELLED"];

export async function updateDocument(id: string, data: DocumentData, userId?: string | null) {
  return prisma.$transaction(
    async (tx) => {
      const [existing, customer, settings, paid] = await Promise.all([
        tx.document.findUnique({ where: { id } }),
        tx.customer.findUnique({ where: { id: data.customerId } }),
        getSettings(tx),
        paidOn(tx, id),
      ]);
      if (!existing) throw ApiError.notFound("Document");
      // A sale stays with the outlet it happened at; its number may come from that outlet's series.
      if (data.outletId && data.outletId !== existing.outletId) throw ApiError.badRequest("A document can't move to another outlet. Cancel it and create it at the right outlet.");
      assertActive(await tx.outlet.findUniqueOrThrow({ where: { id: existing.outletId } }));
      if (LOCKED.includes(existing.status)) {
        throw ApiError.conflict(`This ${DOCUMENT_TYPE_LABEL[existing.type].toLowerCase()} is ${DOCUMENT_STATUS_LABEL[existing.status].toLowerCase()} and can no longer be edited. Duplicate it instead.`);
      }
      if (data.type !== existing.type) throw ApiError.badRequest("Document type can't change after creation. Convert or duplicate instead.");
      if (!customer) throw ApiError.notFound("Customer");
      const calc = calculateDocument(data.groups, {
        discountType: data.discountType,
        discountValue: data.discountValue,
        pricesIncludeTax: settings.pricesIncludeTax,
        roundToRupee: settings.roundToRupee,
        amountPaid: paid.toString(),
      });

      await tx.documentGroup.deleteMany({ where: { documentId: id } }); // cascades items
      await tx.document.update({
        where: { id },
        data: {
          title: data.title,
          customerId: customer.id,
          customerSnapshot: customerSnapshotFrom(customer, data.customerOverrides) as unknown as P.InputJsonValue,
          issueDate: data.issueDate ?? existing.issueDate,
          dueDate: data.dueDate === undefined ? existing.dueDate : data.dueDate,
          validUntil: data.validUntil === undefined ? existing.validUntil : data.validUntil,
          discountType: data.discountType ?? null,
          discountValue: data.discountType ? (data.discountValue ?? null) : null,
          ...totalsData(calc),
          notes: data.notes === undefined ? existing.notes : data.notes,
          terms: data.terms === undefined ? existing.terms : data.terms,
          paymentTerms: data.paymentTerms === undefined ? existing.paymentTerms : data.paymentTerms,
          footer: data.footer === undefined ? existing.footer : data.footer,
          layout: (data.layout ?? normalizeLayout(existing.layout)) as unknown as P.InputJsonValue,
        },
      });
      await writeGroups(tx, id, data, calc);
      // A bill moved to another customer can't keep the first customer's invoices.
      await writePreviousDues(tx, { id, type: existing.type, customerId: customer.id }, customer.id !== existing.customerId ? (data.previousDueIds ?? []) : data.previousDueIds);
      await syncDocumentStock(tx, id, userId);
      await refreshPaymentStatus(tx, id, userId);

      const before = existing.grandTotal.toString();
      await logActivity(tx, {
        type: activityTypeFor(existing.type, "EDITED"),
        description:
          existing.grandTotal.equals(calc.totals.grandTotal)
            ? `${existing.number} edited`
            : `${existing.number} edited: ${formatINR(before)} to ${formatINR(calc.totals.grandTotal)}`,
        customerId: customer.id,
        documentId: id,
        entityType: "document",
        entityId: id,
        metadata: { before, after: calc.totals.grandTotal },
        userId,
        touchCustomer: false,
      });
      await syncCustomerStatus(tx, customer.id);
      if (customer.id !== existing.customerId) await syncCustomerStatus(tx, existing.customerId);
      return tx.document.findUniqueOrThrow({ where: { id }, include: documentInclude });
    },
    { timeout: 20_000 },
  );
}

/** Money allocated to a document from payments that haven't been voided. */
export async function paidOn(tx: Tx, documentId: string) {
  const sum = await tx.paymentAllocation.aggregate({ where: { documentId, payment: { voidedAt: null } }, _sum: { amount: true } });
  return sum._sum.amount ?? new D(0);
}

/**
 * Recalculate paid / credited / balance, the payment-driven status, and the
 * document's journal entry. Called after every change to a sales document or its
 * payments; for a credit note it also refreshes the invoice it credits.
 */
export async function refreshPaymentStatus(tx: Tx, documentId: string, userId?: string | null) {
  const doc = await tx.document.findUniqueOrThrow({ where: { id: documentId } });
  if (doc.type === "CREDIT_NOTE") {
    await syncDocumentPosting(tx, documentId, userId);
    if (doc.sourceDocumentId) await refreshPaymentStatus(tx, doc.sourceDocumentId, userId);
    return tx.document.findUniqueOrThrow({ where: { id: documentId } });
  }
  if (!isReceivableType(doc.type)) return doc;

  const [paid, credited] = await Promise.all([
    paidOn(tx, documentId),
    tx.document.aggregate({ where: { sourceDocumentId: documentId, type: "CREDIT_NOTE", status: { notIn: ["DRAFT", "CANCELLED"] } }, _sum: { grandTotal: true } }),
  ]);
  const creditedTotal = credited._sum.grandTotal ?? new D(0);
  const settled = paid.plus(creditedTotal);
  const balance = D.max(doc.grandTotal.minus(settled), 0);
  let status = doc.status;
  let paidAt = doc.paidAt;
  // Payment drives invoice status. A draft can be paid on the spot (walk-in sale);
  // with no payments left it returns to Draft unless it was already sent.
  const skip = doc.status === "CANCELLED" || (doc.status === "DRAFT" && settled.lte(0));
  if (!skip) {
    if (settled.gt(0) && balance.lte(0)) {
      status = "PAID";
      paidAt ??= new Date();
    } else if (settled.gt(0)) {
      status = "PARTIALLY_PAID";
      paidAt = null;
    } else if (!doc.sentAt) {
      status = "DRAFT";
      paidAt = null;
    } else {
      status = doc.dueDate && doc.dueDate < new Date() ? "OVERDUE" : "SENT";
      paidAt = null;
    }
  }
  const updated = await tx.document.update({ where: { id: documentId }, data: { amountPaid: paid, creditedTotal, balanceDue: balance, status, paidAt } });
  await syncDocumentPosting(tx, documentId, userId);
  return updated;
}

export async function setDocumentStatus(id: string, status: DocumentStatus, userId?: string | null, note?: string | null) {
  return prisma.$transaction(async (tx) => {
    const doc = await tx.document.findUnique({ where: { id } });
    if (!doc) throw ApiError.notFound("Document");
    if (!statusesFor(doc.type).includes(status)) throw ApiError.badRequest(`${DOCUMENT_STATUS_LABEL[status]} isn't a valid status for this document`);
    if (!manualStatusesFor(doc.type).includes(status)) {
      throw ApiError.badRequest(
        status === "CONVERTED"
          ? "Use Convert to invoice instead"
          : `${DOCUMENT_STATUS_LABEL[status]} is set automatically from payments`,
      );
    }
    if (doc.status === "CONVERTED") throw ApiError.conflict("A converted proforma keeps its status");
    if (doc.status === status) return tx.document.findUniqueOrThrow({ where: { id }, include: documentInclude });
    if (doc.type === "INVOICE" && status === "CANCELLED" && doc.amountPaid.gt(0)) {
      throw ApiError.conflict("Void the recorded payments before cancelling this invoice");
    }

    const now = new Date();
    await tx.document.update({
      where: { id },
      data: {
        status,
        sentAt: status === "SENT" ? (doc.sentAt ?? now) : doc.sentAt,
        acceptedAt: status === "ACCEPTED" ? now : doc.acceptedAt,
        cancelledAt: status === "CANCELLED" ? now : null,
      },
    });
    await refreshPaymentStatus(tx, id, userId);

    await logActivity(tx, {
      type: doc.type === "INVOICE" && status === "CANCELLED" ? "INVOICE_CANCELLED" : activityTypeFor(doc.type, "STATUS_CHANGED"),
      description: `${doc.number}: ${DOCUMENT_STATUS_LABEL[doc.status]} to ${DOCUMENT_STATUS_LABEL[status]}${note ? `. ${note}` : ""}`,
      customerId: doc.customerId,
      documentId: id,
      entityType: "document",
      entityId: id,
      metadata: { from: doc.status, to: status },
      userId,
      touchCustomer: false,
    });
    await syncDocumentStock(tx, id, userId);
    await syncCustomerStatus(tx, doc.customerId);
    return tx.document.findUniqueOrThrow({ where: { id }, include: documentInclude });
  });
}

function toInput(doc: FullDocument, type: DocumentType): DocumentData {
  return {
    type,
    customerId: doc.customerId,
    title: doc.title,
    groups: doc.groups.map((g) => ({
      name: g.name,
      notes: g.notes,
      items: g.items.map((it) => ({
        productId: it.productId,
        name: it.name,
        sku: it.sku,
        description: it.description,
        unit: it.unit,
        hsnCode: it.hsnCode,
        kind: it.kind,
        attributes: (it.attributes ?? {}) as Record<string, string | number | boolean | null>,
        quantity: it.quantity.toString(),
        mrp: it.mrp?.toString() ?? null,
        rate: it.rate.toString(),
        discountType: it.discountType,
        discountValue: it.discountValue?.toString() ?? null,
        taxRate: it.taxRate.toString(),
      })),
    })),
    discountType: doc.discountType,
    discountValue: doc.discountValue?.toString() ?? null,
    notes: doc.notes,
    terms: doc.terms,
    paymentTerms: doc.paymentTerms,
    footer: doc.footer,
    layout: normalizeLayout(doc.layout),
    customerOverrides: {
      billingAddress: (doc.customerSnapshot as unknown as CustomerSnapshot).billingAddress ?? null,
      shippingAddress: (doc.customerSnapshot as unknown as CustomerSnapshot).shippingAddress ?? null,
    },
  };
}

/**
 * Proforma -> Invoice. Creates a NEW invoice from the proforma's snapshot
 * (prices and group names exactly as quoted) and links it back. The proforma
 * itself is only marked CONVERTED; its content is never touched.
 */
export async function convertProforma(id: string, userId?: string | null) {
  const proforma = await prisma.document.findUnique({ where: { id }, include: documentInclude });
  if (!proforma) throw ApiError.notFound("Proforma");
  if (proforma.type !== "PROFORMA") throw ApiError.badRequest("Only proformas can be converted to invoices");
  const existing = proforma.derivedDocuments.find((d) => d.type === "INVOICE");
  if (existing) throw ApiError.conflict(`Already converted to ${existing.number}`);
  if (proforma.status === "CANCELLED" || proforma.status === "REJECTED") {
    throw ApiError.conflict(`A ${DOCUMENT_STATUS_LABEL[proforma.status].toLowerCase()} proforma can't be converted. Change its status first.`);
  }

  // The invoice keeps the proforma's previous outstanding (those still owed).
  const input = { ...toInput(proforma, "INVOICE"), previousDueIds: proforma.previousDues.map((p) => p.dueDocumentId) };
  input.issueDate = new Date();
  input.status = "DRAFT";
  input.title = proforma.title;
  const invoice = await createDocument(input, { userId, sourceDocumentId: proforma.id });

  await prisma.$transaction(async (tx) => {
    await tx.document.update({ where: { id }, data: { status: "CONVERTED", convertedAt: new Date() } });
    await logActivity(tx, {
      type: "PROFORMA_CONVERTED",
      description: `${proforma.number} converted to invoice ${invoice.number}`,
      customerId: proforma.customerId,
      documentId: proforma.id,
      entityType: "document",
      entityId: proforma.id,
      metadata: { invoiceId: invoice.id, invoiceNumber: invoice.number },
      userId,
      touchCustomer: false,
    });
    await syncCustomerStatus(tx, proforma.customerId);
  });
  return prisma.document.findUniqueOrThrow({ where: { id: invoice.id }, include: documentInclude });
}

export async function duplicateDocument(id: string, type: DocumentType | undefined, userId?: string | null, outletId?: string) {
  const doc = await prisma.document.findUnique({ where: { id }, include: documentInclude });
  if (!doc) throw ApiError.notFound("Document");
  const input = toInput(doc, type ?? doc.type);
  input.issueDate = new Date();
  input.status = "DRAFT";
  input.dueDate = undefined;
  input.validUntil = undefined;
  return createDocument(input, { userId, outletId: outletId ?? doc.outletId });
}

export async function getDocument(id: string) {
  const doc = await prisma.document.findUnique({ where: { id }, include: documentInclude });
  if (!doc) throw ApiError.notFound("Document");
  return doc;
}

let lastOverdueRefresh = 0;

/**
 * Flip SENT / PARTIALLY_PAID invoices past their due date to OVERDUE. Idempotent;
 * throttled to once a minute because it runs on read paths (lists, dashboard).
 */
export async function refreshOverdue(force = false) {
  if (!force && Date.now() - lastOverdueRefresh < 60_000) return;
  lastOverdueRefresh = Date.now();
  await prisma.document.updateMany({
    where: { type: "INVOICE", status: { in: ["SENT", "PARTIALLY_PAID"] }, dueDate: { lt: new Date() }, balanceDue: { gt: 0 } },
    data: { status: "OVERDUE" },
  });
}

/** Map a stored document to the renderer contract (same shape the POS preview builds). */
export function toRenderable(doc: FullDocument): RenderableDocument {
  const s = (v: P.Decimal | null | undefined) => (v === null || v === undefined ? null : v.toString());
  return {
    type: doc.type,
    number: doc.number,
    status: doc.status,
    title: doc.title,
    issueDate: doc.issueDate.toISOString(),
    dueDate: doc.dueDate?.toISOString() ?? null,
    validUntil: doc.validUntil?.toISOString() ?? null,
    business: doc.businessSnapshot as unknown as BusinessSnapshot,
    customer: doc.customerSnapshot as unknown as CustomerSnapshot,
    groups: doc.groups.map((g) => ({
      name: g.name,
      notes: g.notes,
      subtotal: g.subtotal.toString(),
      items: g.items.map((it) => ({
        name: it.name,
        sku: it.sku,
        description: it.description,
        unit: it.unit,
        hsnCode: it.hsnCode,
        kind: it.kind,
        attributes: it.attributes as Record<string, unknown>,
        quantity: it.quantity.toString(),
        mrp: s(it.mrp),
        rate: it.rate.toString(),
        discountType: it.discountType,
        discountValue: s(it.discountValue),
        discountAmount: it.discountAmount.toString(),
        taxRate: it.taxRate.toString(),
        taxAmount: it.taxAmount.toString(),
        total: it.total.toString(),
      })),
    })),
    totals: {
      subtotal: doc.subtotal.toString(),
      itemDiscountTotal: doc.itemDiscountTotal.toString(),
      discountTotal: doc.discountTotal.toString(),
      discountType: doc.discountType,
      discountValue: s(doc.discountValue),
      taxableTotal: doc.taxableTotal.toString(),
      taxTotal: doc.taxTotal.toString(),
      roundOff: doc.roundOff.toString(),
      grandTotal: doc.grandTotal.toString(),
      amountPaid: doc.amountPaid.toString(),
      balanceDue: doc.balanceDue.toString(),
    },
    notes: doc.notes,
    terms: doc.terms,
    paymentTerms: doc.paymentTerms,
    footer: doc.footer,
    layout: normalizeLayout(doc.layout),
    sourceNumber: doc.sourceDocument?.number ?? null,
    // Recorded when the invoice is saved; the customer's state as a fallback for older rows.
    placeOfSupply: doc.placeOfSupply ?? doc.customer.stateCode ?? null,
    previousDues: doc.previousDues.map((p) => ({
      documentId: p.dueDocument.id,
      number: p.dueDocument.number,
      date: p.dueDocument.issueDate.toISOString(),
      balance: p.balanceAtBill.toString(),
      balanceNow: p.dueDocument.balanceDue.toString(),
    })),
  };
}

// ─── Finalise, credit notes, sales debit notes ───────────────────────────────

/** Puts an invoice (or sales debit note) into the books without sending it. */
export async function finalizeDocument(id: string, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const doc = await tx.document.findUnique({ where: { id } });
    if (!doc) throw ApiError.notFound("Document");
    if (!isReceivableType(doc.type)) throw ApiError.badRequest("Only invoices and debit notes are finalised");
    if (doc.status === "CANCELLED") throw ApiError.conflict("This document is cancelled");
    if (!doc.finalizedAt) await tx.document.update({ where: { id }, data: { finalizedAt: new Date() } });
    await refreshPaymentStatus(tx, id, userId);
    await logActivity(tx, {
      type: "INVOICE_STATUS_CHANGED",
      description: `${doc.number} finalised and posted to the books`,
      customerId: doc.customerId,
      documentId: id,
      entityType: "document",
      entityId: id,
      userId,
      touchCustomer: false,
    });
    return tx.document.findUniqueOrThrow({ where: { id }, include: documentInclude });
  });
}

/**
 * Credit note against an invoice for returned or reduced items. Quantities can't
 * exceed what's left after earlier credit notes. Issued straight away: stock comes
 * back and the books reverse the sale, tax and receivable for those lines.
 */
export async function createCreditNote(
  invoiceId: string,
  input: { date: Date; reason: string; lines: Array<{ itemId: string; quantity: string }> },
  userId?: string | null,
) {
  const inv = await prisma.document.findUnique({ where: { id: invoiceId }, include: documentInclude });
  if (!inv) throw ApiError.notFound("Invoice");
  if (inv.type !== "INVOICE") throw ApiError.badRequest("Credit notes are issued against invoices");
  if (inv.status === "CANCELLED" || inv.status === "DRAFT") throw ApiError.conflict("Issue or finalise the invoice first");
  const earlier = await prisma.documentItem.findMany({
    where: { document: { sourceDocumentId: invoiceId, type: "CREDIT_NOTE", status: { not: "CANCELLED" } } },
    select: { productId: true, name: true, quantity: true },
  });
  const key = (i: { productId: string | null; name: string }) => i.productId ?? i.name;
  const credited = new Map<string, InstanceType<typeof D>>();
  for (const e of earlier) credited.set(key(e), (credited.get(key(e)) ?? new D(0)).plus(e.quantity));

  const base = toInput(inv, "CREDIT_NOTE");
  const allItems = inv.groups.flatMap((g) => g.items);
  let invTaxable = new D(0);
  let cnTaxable = new D(0);
  const groups = inv.groups
    .map((g, gi) => ({
      ...base.groups[gi]!,
      items: g.items
        .map((it, ii) => {
          invTaxable = invTaxable.plus(it.taxableAmount);
          const line = input.lines.find((l) => l.itemId === it.id);
          if (!line || new D(line.quantity).lte(0)) return null;
          const left = it.quantity.minus(credited.get(key(it)) ?? 0);
          if (new D(line.quantity).gt(left)) throw ApiError.badRequest(`${it.name}: only ${left.toString()} left to credit`);
          credited.set(key(it), (credited.get(key(it)) ?? new D(0)).plus(line.quantity));
          cnTaxable = cnTaxable.plus(it.taxableAmount.div(it.quantity).times(line.quantity));
          return { ...base.groups[gi]!.items[ii]!, quantity: line.quantity };
        })
        .filter((x): x is NonNullable<typeof x> => !!x),
    }))
    .filter((g) => g.items.length);
  if (!groups.length || !allItems.length) throw ApiError.badRequest("Enter a quantity to credit on at least one line");
  // A fixed-amount discount on the invoice is credited in proportion.
  const discountValue =
    inv.discountType === "AMOUNT" && inv.discountValue && invTaxable.gt(0) ? inv.discountValue.times(cnTaxable).div(invTaxable).toDecimalPlaces(2).toString() : base.discountValue;
  return createDocument(
    { ...base, groups, discountValue, issueDate: input.date, status: "SENT", dueDate: null, notes: input.reason, title: `Credit note for ${inv.number}` },
    { userId, sourceDocumentId: inv.id },
  );
}

/** Extra charge to a customer after an invoice (freight, additional work): a receivable like an invoice. */
export async function createSalesDebitNote(
  invoiceId: string,
  input: { date: Date; description: string; amount: string; taxRate: string; reason?: string | null },
  userId?: string | null,
) {
  const inv = await prisma.document.findUnique({ where: { id: invoiceId }, include: documentInclude });
  if (!inv) throw ApiError.notFound("Invoice");
  if (inv.type !== "INVOICE") throw ApiError.badRequest("Debit notes are raised against invoices");
  const base = toInput(inv, "DEBIT_NOTE");
  return createDocument(
    {
      ...base,
      groups: [{ name: "Additional charges", notes: null, items: [{ productId: null, name: input.description, sku: null, description: null, unit: null, hsnCode: null, kind: "SERVICE", attributes: {}, quantity: "1", mrp: null, rate: input.amount, discountType: null, discountValue: null, taxRate: input.taxRate }] }],
      discountType: null,
      discountValue: null,
      issueDate: input.date,
      status: "SENT",
      dueDate: undefined,
      notes: input.reason ?? null,
      title: `Debit note for ${inv.number}`,
    },
    { userId, sourceDocumentId: inv.id },
  );
}
