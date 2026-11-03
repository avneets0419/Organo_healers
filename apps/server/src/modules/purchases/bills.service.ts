import { randomUUID } from "node:crypto";
import { Prisma, type BillKind } from "@prisma/client";
import { calculateBill, D, dec, isInterState, money, stateCodeFromGstin, type BillInput } from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { assertActive, defaultOutlet, type OutletScope } from "../../lib/outlets";
import { prisma, type Tx } from "../../lib/prisma";
import { fromDbDate, reserveVoucherNumber, toDbDate } from "../accounting/engine";
import { businessStateCode, istDate, syncBillPosting, syncPaymentPosting } from "../accounting/posting";
import { syncBillStock } from "../inventory/stock.service";

const SERIES: Record<BillKind, string> = { PURCHASE: "BILL", EXPENSE: "EXPN", DEBIT_NOTE: "PDN" };

export const billInclude = {
  outlet: { select: { id: true, name: true, code: true, isActive: true } },
  vendor: { select: { id: true, name: true, gstin: true, stateCode: true, phone: true, email: true } },
  customer: { select: { id: true, name: true } },
  items: {
    orderBy: { position: "asc" },
    include: { product: { select: { id: true, name: true, sku: true, unit: true, trackStock: true } }, account: { select: { id: true, code: true, name: true } } },
  },
  allocations: {
    where: { payment: { voidedAt: null } },
    orderBy: { createdAt: "desc" },
    include: { payment: { select: { id: true, number: true, amount: true, method: true, reference: true, paidAt: true, account: { select: { name: true } } } } },
  },
  originalBill: { select: { id: true, number: true, vendorInvoiceNumber: true } },
  debitNotes: { select: { id: true, number: true, status: true, grandTotal: true, billDate: true } },
  ocrDocument: { select: { id: true, status: true, fileName: true, pageCount: true, fileHash: true } },
} satisfies Prisma.PurchaseBillInclude;
export type FullBill = Prisma.PurchaseBillGetPayload<{ include: typeof billInclude }>;

export const getBill = (id: string, db: Tx | typeof prisma = prisma) => db.purchaseBill.findUnique({ where: { id }, include: billInclude });

/** Normalised item name used to remember how a vendor names a product. */
export const itemKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 120);

// ─── Duplicates ──────────────────────────────────────────────────────────────

export interface DuplicateHit {
  id: string;
  number: string;
  vendorInvoiceNumber: string | null;
  billDate: string;
  grandTotal: string;
  status: string;
  reason: string;
}

const normInvoiceNo = (v: string | null | undefined) => (v ?? "").toUpperCase().replace(/[\s\-/_.]+/g, "");

/** Bills that look like the same vendor invoice: same file, same vendor + invoice no., or same vendor + date + total. */
export async function findDuplicateBills(
  db: Tx | typeof prisma,
  q: { vendorId?: string | null; vendorInvoiceNumber?: string | null; billDate?: string | null; grandTotal?: string | null; fileHash?: string | null; excludeId?: string | null },
): Promise<DuplicateHit[]> {
  const or: Prisma.PurchaseBillWhereInput[] = [];
  if (q.fileHash) or.push({ fileHash: q.fileHash });
  if (q.vendorId) {
    or.push({ vendorId: q.vendorId, vendorInvoiceNumber: { not: null } });
    if (q.billDate && q.grandTotal) or.push({ vendorId: q.vendorId, billDate: toDbDate(q.billDate), grandTotal: q.grandTotal });
  }
  if (!or.length) return [];
  const rows = await db.purchaseBill.findMany({
    where: { OR: or, status: { not: "CANCELLED" }, kind: { not: "DEBIT_NOTE" }, ...(q.excludeId ? { id: { not: q.excludeId } } : {}) },
    take: 50,
    orderBy: { billDate: "desc" },
  });
  const wantNo = normInvoiceNo(q.vendorInvoiceNumber);
  const hits: DuplicateHit[] = [];
  for (const b of rows) {
    let reason = "";
    if (q.fileHash && b.fileHash === q.fileHash) reason = "The same file was scanned before";
    else if (wantNo && b.vendorId === q.vendorId && normInvoiceNo(b.vendorInvoiceNumber) === wantNo) reason = `Same vendor and invoice number ${b.vendorInvoiceNumber}`;
    else if (q.billDate && q.grandTotal && b.vendorId === q.vendorId && fromDbDate(b.billDate) === q.billDate && b.grandTotal.equals(q.grandTotal)) reason = "Same vendor, date and total";
    if (reason) hits.push({ id: b.id, number: b.number, vendorInvoiceNumber: b.vendorInvoiceNumber, billDate: fromDbDate(b.billDate), grandTotal: b.grandTotal.toString(), status: b.status, reason });
  }
  return hits;
}

// ─── Create / update drafts ──────────────────────────────────────────────────

async function prepare(tx: Tx, input: BillInput, outletId: string) {
  const vendor = input.vendorId ? await tx.vendor.findUnique({ where: { id: input.vendorId } }) : null;
  if (input.vendorId && !vendor) throw ApiError.badRequest("Vendor not found");
  if (input.kind !== "EXPENSE" && !vendor) throw ApiError.badRequest("Choose the vendor");
  if (input.kind === "DEBIT_NOTE" && !input.originalBillId) throw ApiError.badRequest("A debit note returns goods against a bill; choose the bill");

  const productIds = input.items.map((i) => i.productId).filter((v): v is string => !!v);
  const accountIds = input.items.map((i) => i.accountId).filter((v): v is string => !!v);
  const [products, accounts] = await Promise.all([
    tx.product.findMany({ where: { id: { in: productIds } }, select: { id: true } }),
    tx.account.findMany({ where: { id: { in: accountIds } }, select: { id: true, nature: true, active: true, name: true } }),
  ]);
  const productSet = new Set(products.map((p) => p.id));
  const accountMap = new Map(accounts.map((a) => [a.id, a]));
  input.items.forEach((it, i) => {
    if (it.productId && !productSet.has(it.productId)) throw ApiError.badRequest(`Line ${i + 1}: product not found`);
    if (it.accountId) {
      const a = accountMap.get(it.accountId);
      if (!a) throw ApiError.badRequest(`Line ${i + 1}: account not found`);
      if (a.nature !== "EXPENSE" && a.nature !== "ASSET") throw ApiError.badRequest(`Line ${i + 1}: ${a.name} isn't an expense or asset account`);
    }
  });
  if (input.paidFromAccountId) {
    const a = await tx.account.findUnique({ where: { id: input.paidFromAccountId } });
    if (!a || (a.kind !== "BANK" && a.kind !== "CASH")) throw ApiError.badRequest("Paid from must be a bank or cash account");
    if (a.outletId && a.outletId !== outletId) throw ApiError.badRequest(`${a.name} belongs to another outlet`);
  }

  const ourState = await businessStateCode(tx);
  const vendorState = vendor?.stateCode ?? stateCodeFromGstin(vendor?.gstin);
  const placeOfSupply = input.placeOfSupply ?? ourState;
  const interState = isInterState(vendorState, placeOfSupply);
  const calc = calculateBill(
    input.items.map((i) => ({ quantity: i.quantity, rate: i.rate, discountAmount: i.discountAmount ?? "0", gstRate: i.gstRate })),
    { interState, roundOff: input.roundOff ?? "0" },
  );
  // Under reverse charge the vendor doesn't charge GST: what we owe them excludes it.
  const grand = input.reverseCharge ? money(dec(calc.totals.taxableTotal).plus(dec(calc.totals.roundOff))) : dec(calc.totals.grandTotal);
  return { vendor, placeOfSupply, interState, calc, grand };
}

function billData(input: BillInput, p: Awaited<ReturnType<typeof prepare>>) {
  return {
    kind: input.kind,
    vendorId: p.vendor?.id ?? null,
    vendorSnapshot: p.vendor ? ({ name: p.vendor.name, gstin: p.vendor.gstin, stateCode: p.vendor.stateCode, address: p.vendor.billingAddress } as Prisma.InputJsonValue) : undefined,
    vendorInvoiceNumber: input.vendorInvoiceNumber,
    billDate: toDbDate(input.billDate),
    dueDate: input.dueDate ? toDbDate(input.dueDate) : null,
    placeOfSupply: p.placeOfSupply,
    interState: p.interState,
    reverseCharge: input.reverseCharge,
    subtotal: p.calc.totals.subtotal,
    discountTotal: p.calc.totals.discountTotal,
    taxableTotal: p.calc.totals.taxableTotal,
    cgstTotal: p.calc.totals.cgstTotal,
    sgstTotal: p.calc.totals.sgstTotal,
    igstTotal: p.calc.totals.igstTotal,
    roundOff: p.calc.totals.roundOff,
    grandTotal: p.grand.toFixed(2),
    balanceDue: p.grand.toFixed(2),
    originalBillId: input.originalBillId ?? null,
    customerId: input.customerId ?? null,
    paidFromAccountId: input.paidFromAccountId ?? null,
    notes: input.notes,
    recurEvery: input.recurEvery ?? null,
  };
}

function itemRows(billId: string, input: BillInput, calc: ReturnType<typeof calculateBill>): Prisma.PurchaseBillItemCreateManyInput[] {
  return input.items.map((it, position) => ({
    billId,
    position,
    productId: it.productId ?? null,
    accountId: it.accountId ?? null,
    name: it.name,
    description: it.description,
    hsnSac: it.hsnSac,
    unit: it.unit,
    quantity: it.quantity,
    mrp: it.mrp ?? null,
    rate: it.rate,
    discountAmount: it.discountAmount ?? "0",
    taxableAmount: calc.lines[position]!.taxableAmount,
    gstRate: it.gstRate,
    cgst: calc.lines[position]!.cgst,
    sgst: calc.lines[position]!.sgst,
    igst: calc.lines[position]!.igst,
    total: calc.lines[position]!.total,
  }));
}

export async function createBill(input: BillInput, opts: { userId?: string | null; fileHash?: string | null; tx?: Tx } = {}) {
  const run = async (tx: Tx) => {
    // Receiving outlet: as resolved by the route, else the original bill's (debit notes), else the first outlet.
    const original = input.originalBillId ? await tx.purchaseBill.findUnique({ where: { id: input.originalBillId }, select: { outletId: true } }) : null;
    const outlet = await tx.outlet.findUniqueOrThrow({ where: { id: input.outletId ?? original?.outletId ?? (await defaultOutlet(tx)).id } });
    assertActive(outlet);
    const p = await prepare(tx, input, outlet.id);
    const id = randomUUID();
    const number = await reserveVoucherNumber(tx, SERIES[input.kind], input.billDate);
    await tx.purchaseBill.create({
      data: {
        id,
        number,
        outletId: outlet.id,
        ...billData(input, p),
        fileHash: opts.fileHash ?? null,
        recurNextDate: input.recurEvery ? toDbDate(nextRecurrence(input.billDate, input.recurEvery)) : null,
        createdById: opts.userId ?? null,
      },
    });
    await tx.purchaseBillItem.createMany({ data: itemRows(id, input, p.calc) });
    await audit(tx, { action: "bill.created", entityType: "purchaseBill", entityId: id, after: { number, kind: input.kind, grandTotal: p.grand.toFixed(2) }, userId: opts.userId });
    return (await getBill(id, tx))!;
  };
  return opts.tx ? run(opts.tx) : prisma.$transaction(run, { timeout: 20_000 });
}

/** Drafts are freely editable. A posted bill can be corrected until money has been paid against it. */
export async function updateBill(id: string, input: BillInput, userId?: string | null) {
  return prisma.$transaction(
    async (tx) => {
      const current = await tx.purchaseBill.findUnique({ where: { id }, include: { allocations: { where: { payment: { voidedAt: null } } }, debitNotes: { where: { status: { not: "CANCELLED" } } } } });
      if (!current) throw ApiError.notFound("Bill");
      if (current.status === "CANCELLED") throw ApiError.conflict("This bill is cancelled");
      if (current.status !== "DRAFT" && (current.allocations.length || current.debitNotes.length)) {
        throw ApiError.conflict("Payments or debit notes are recorded against this bill. Void them first, or record a debit note for the difference.");
      }
      if (input.kind !== current.kind) throw ApiError.badRequest("A bill's type can't change");
      if (input.outletId && input.outletId !== current.outletId) throw ApiError.badRequest("A bill can't move to another outlet; its stock was received there");
      assertActive(await tx.outlet.findUniqueOrThrow({ where: { id: current.outletId } }));
      const p = await prepare(tx, input, current.outletId);
      await tx.purchaseBillItem.deleteMany({ where: { billId: id } });
      await tx.purchaseBill.update({ where: { id }, data: { ...billData(input, p), recurNextDate: input.recurEvery ? (current.recurNextDate ?? toDbDate(nextRecurrence(input.billDate, input.recurEvery))) : null } });
      await tx.purchaseBillItem.createMany({ data: itemRows(id, input, p.calc) });
      if (current.status !== "DRAFT") {
        await syncBillStock(tx, id, userId);
        await refreshBillStatus(tx, id, userId);
      }
      await audit(tx, {
        action: "bill.updated",
        entityType: "purchaseBill",
        entityId: id,
        before: { grandTotal: current.grandTotal.toString(), vendorInvoiceNumber: current.vendorInvoiceNumber, billDate: fromDbDate(current.billDate) },
        after: { grandTotal: p.grand.toFixed(2), vendorInvoiceNumber: input.vendorInvoiceNumber, billDate: input.billDate },
        userId,
      });
      return (await getBill(id, tx))!;
    },
    { timeout: 20_000 },
  );
}

export async function deleteDraftBill(id: string, userId?: string | null) {
  await prisma.$transaction(async (tx) => {
    const b = await tx.purchaseBill.findUnique({ where: { id } });
    if (!b) throw ApiError.notFound("Bill");
    if (b.status !== "DRAFT") throw ApiError.conflict("Only drafts can be deleted. Cancel a posted bill instead.");
    await tx.ocrDocument.updateMany({ where: { purchaseBillId: id }, data: { purchaseBillId: null, status: "FAILED", lastError: "Draft bill deleted" } });
    await tx.purchaseBill.delete({ where: { id } });
    await audit(tx, { action: "bill.draft_deleted", entityType: "purchaseBill", entityId: id, before: { number: b.number, grandTotal: b.grandTotal.toString() }, userId });
  });
}

// ─── Approve (post), cancel, status ──────────────────────────────────────────

export async function approveBill(id: string, opts: { userId?: string | null; allowDuplicate?: boolean; paymentMethod?: string | null; paymentReference?: string | null }) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "PurchaseBill" WHERE "id" = ${id} FOR UPDATE`;
      const bill = await tx.purchaseBill.findUnique({ where: { id }, include: { items: true } });
      if (!bill) throw ApiError.notFound("Bill");
      if (bill.status !== "DRAFT") throw ApiError.conflict("This bill is already approved");
      assertActive(await tx.outlet.findUniqueOrThrow({ where: { id: bill.outletId } }));
      if (!bill.items.length) throw ApiError.badRequest("Add at least one line");
      if (!bill.vendorId && !bill.paidFromAccountId) throw ApiError.badRequest("Choose the vendor, or the bank/cash account it was paid from");
      if (bill.kind !== "DEBIT_NOTE" && !opts.allowDuplicate) {
        const dups = await findDuplicateBills(tx, {
          vendorId: bill.vendorId,
          vendorInvoiceNumber: bill.vendorInvoiceNumber,
          billDate: fromDbDate(bill.billDate),
          grandTotal: bill.grandTotal.toString(),
          fileHash: bill.fileHash,
          excludeId: bill.id,
        });
        if (dups.length) {
          throw new ApiError(409, `This looks like ${dups[0]!.number} already entered (${dups[0]!.reason.toLowerCase()}). Check it, or approve anyway if it's genuinely a different bill.`, undefined, "DUPLICATE_BILL");
        }
      }
      if (bill.kind === "DEBIT_NOTE" && bill.originalBillId) {
        await assertReturnable(tx, bill.originalBillId, bill.items, bill.id);
      }
      await tx.purchaseBill.update({ where: { id }, data: { status: "POSTED", approvedById: opts.userId ?? null, approvedAt: new Date(), postedAt: new Date() } });

      // Paid on the spot: with a vendor, record the payment against the bill; without one the
      // posting credits the bank/cash account directly.
      if (bill.paidFromAccountId && bill.vendorId && bill.kind !== "DEBIT_NOTE") {
        const number = await reserveVoucherNumber(tx, "PAY", fromDbDate(bill.billDate));
        const payment = await tx.payment.create({
          data: {
            number,
            outletId: bill.outletId,
            direction: "PAID",
            vendorId: bill.vendorId,
            accountId: bill.paidFromAccountId,
            amount: bill.grandTotal,
            method: (opts.paymentMethod as "CASH" | undefined) ?? "CASH",
            reference: opts.paymentReference ?? null,
            paidAt: new Date(`${fromDbDate(bill.billDate)}T12:00:00+05:30`),
            recordedById: opts.userId ?? null,
            allocations: { create: { purchaseBillId: bill.id, amount: bill.grandTotal } },
          },
        });
        await syncPaymentPosting(tx, payment.id, opts.userId);
      }

      await syncBillStock(tx, id, opts.userId);
      await refreshBillStatus(tx, id, opts.userId);
      await rememberPurchase(tx, id, opts.userId);
      await tx.ocrDocument.updateMany({ where: { purchaseBillId: id }, data: { status: "POSTED" } });
      await audit(tx, { action: "bill.approved", entityType: "purchaseBill", entityId: id, after: { number: bill.number, grandTotal: bill.grandTotal.toString() }, userId: opts.userId });
      return (await getBill(id, tx))!;
    },
    { timeout: 20_000 },
  );
}

async function assertReturnable(tx: Tx, originalBillId: string, items: Array<{ productId: string | null; accountId: string | null; quantity: Prisma.Decimal; name: string }>, excludeId?: string) {
  const original = await tx.purchaseBill.findUnique({ where: { id: originalBillId }, include: { items: true } });
  if (!original || original.status === "DRAFT" || original.status === "CANCELLED") throw ApiError.badRequest("The original bill must be approved");
  const prior = await tx.purchaseBillItem.findMany({
    where: { bill: { originalBillId, kind: "DEBIT_NOTE", status: { notIn: ["DRAFT", "CANCELLED"] }, ...(excludeId ? { id: { not: excludeId } } : {}) } },
  });
  const key = (i: { productId: string | null; accountId: string | null; name: string }) => i.productId ?? i.accountId ?? i.name;
  const bought = new Map<string, InstanceType<typeof D>>();
  for (const i of original.items) bought.set(key(i), (bought.get(key(i)) ?? new D(0)).plus(dec(i.quantity.toString())));
  for (const i of prior) bought.set(key(i), (bought.get(key(i)) ?? new D(0)).minus(dec(i.quantity.toString())));
  for (const i of items) {
    const left = bought.get(key(i)) ?? new D(0);
    if (dec(i.quantity.toString()).gt(left)) throw ApiError.badRequest(`${i.name}: only ${left.toString()} left to return on ${original.number}`);
    bought.set(key(i), left.minus(dec(i.quantity.toString())));
  }
}

/** Latest purchase rate becomes the product's cost price, and the vendor's wording is remembered. */
async function rememberPurchase(tx: Tx, billId: string, userId?: string | null) {
  const bill = await tx.purchaseBill.findUnique({ where: { id: billId }, include: { items: true } });
  if (!bill || bill.kind !== "PURCHASE") return;
  for (const it of bill.items) {
    if (!it.productId || it.quantity.lte(0)) continue;
    const unitCost = it.taxableAmount.div(it.quantity).toDecimalPlaces(2);
    await tx.product.update({ where: { id: it.productId }, data: { costPrice: unitCost } });
    await tx.productPrice.create({ data: { productId: it.productId, costPrice: unitCost, source: "PURCHASE", sourceRef: bill.number, note: bill.vendorInvoiceNumber ? `Vendor invoice ${bill.vendorInvoiceNumber}` : null, userId: userId ?? null } });
    if (bill.vendorId) {
      const key = itemKey(it.name);
      if (key) await tx.vendorProductMap.upsert({ where: { vendorId_itemKey: { vendorId: bill.vendorId, itemKey: key } }, update: { productId: it.productId }, create: { vendorId: bill.vendorId, itemKey: key, productId: it.productId } });
    }
  }
}

export async function cancelBill(id: string, reason: string, userId?: string | null) {
  return prisma.$transaction(
    async (tx) => {
      const bill = await tx.purchaseBill.findUnique({ where: { id }, include: { allocations: { where: { payment: { voidedAt: null } } }, debitNotes: { where: { status: { not: "CANCELLED" } } } } });
      if (!bill) throw ApiError.notFound("Bill");
      if (bill.status === "DRAFT") throw ApiError.conflict("Delete the draft instead");
      if (bill.status === "CANCELLED") throw ApiError.conflict("Already cancelled");
      if (bill.allocations.length) throw ApiError.conflict("Void the payments recorded against this bill first");
      if (bill.debitNotes.length) throw ApiError.conflict("Cancel the debit notes against this bill first");
      await tx.purchaseBill.update({ where: { id }, data: { status: "CANCELLED", cancelledAt: new Date(), notes: [bill.notes, `Cancelled: ${reason}`].filter(Boolean).join("\n") } });
      await syncBillStock(tx, id, userId);
      await syncBillPosting(tx, id, userId);
      if (bill.originalBillId) await refreshBillStatus(tx, bill.originalBillId, userId);
      await audit(tx, { action: "bill.cancelled", entityType: "purchaseBill", entityId: id, before: { status: bill.status }, after: { status: "CANCELLED", reason }, userId });
      return (await getBill(id, tx))!;
    },
    { timeout: 20_000 },
  );
}

/** Paid / debited / balance and the payment-driven status, then the journal entry. */
export async function refreshBillStatus(tx: Tx, billId: string, userId?: string | null) {
  const bill = await tx.purchaseBill.findUniqueOrThrow({ where: { id: billId } });
  if (bill.status !== "DRAFT" && bill.status !== "CANCELLED") {
    if (bill.kind === "DEBIT_NOTE") {
      await tx.purchaseBill.update({ where: { id: billId }, data: { balanceDue: 0 } });
    } else {
      const [paid, debited] = await Promise.all([
        tx.paymentAllocation.aggregate({ where: { purchaseBillId: billId, payment: { voidedAt: null } }, _sum: { amount: true } }),
        tx.purchaseBill.aggregate({ where: { originalBillId: billId, kind: "DEBIT_NOTE", status: { notIn: ["DRAFT", "CANCELLED"] } }, _sum: { grandTotal: true } }),
      ]);
      const amountPaid = paid._sum.amount ?? new D(0);
      const debitedTotal = debited._sum.grandTotal ?? new D(0);
      const settled = amountPaid.plus(debitedTotal);
      // A bill with no vendor was paid straight from the bank/cash account when it was posted.
      const directlyPaid = !bill.vendorId && !!bill.paidFromAccountId;
      const balance = directlyPaid ? new D(0) : D.max(bill.grandTotal.minus(settled), 0);
      const status = directlyPaid || (settled.gt(0) && balance.lte(0)) ? "PAID" : settled.gt(0) ? "PARTIALLY_PAID" : "POSTED";
      await tx.purchaseBill.update({
        where: { id: billId },
        data: { amountPaid: directlyPaid ? bill.grandTotal : amountPaid, debitedTotal, balanceDue: balance, status },
      });
    }
  }
  await syncBillPosting(tx, billId, userId);
  if (bill.kind === "DEBIT_NOTE" && bill.originalBillId) await refreshBillStatus(tx, bill.originalBillId, userId);
}

// ─── Debit note (return to vendor) ───────────────────────────────────────────

export async function createDebitNote(
  billId: string,
  input: { date: string; reason: string; lines: Array<{ itemId: string; quantity: string }> },
  userId?: string | null,
) {
  const original = await getBill(billId);
  if (!original) throw ApiError.notFound("Bill");
  if (original.kind === "DEBIT_NOTE") throw ApiError.badRequest("Choose the original bill");
  const items = input.lines
    .filter((l) => dec(l.quantity).gt(0))
    .map((l) => {
      const it = original.items.find((i) => i.id === l.itemId);
      if (!it) throw ApiError.badRequest("Line not found on the bill");
      const perUnitDiscount = it.quantity.gt(0) ? dec(it.discountAmount.toString()).div(dec(it.quantity.toString())) : new D(0);
      return {
        productId: it.productId,
        accountId: it.accountId,
        name: it.name,
        description: null,
        hsnSac: it.hsnSac,
        unit: it.unit,
        quantity: l.quantity,
        mrp: it.mrp?.toString() ?? null,
        rate: it.rate.toString(),
        discountAmount: money(perUnitDiscount.times(dec(l.quantity))).toFixed(2),
        gstRate: it.gstRate.toString(),
      };
    });
  if (!items.length) throw ApiError.badRequest("Enter a quantity to return on at least one line");
  const draft = await createBill(
    {
      kind: "DEBIT_NOTE",
      vendorId: original.vendorId,
      vendorInvoiceNumber: original.vendorInvoiceNumber,
      billDate: input.date,
      dueDate: null,
      placeOfSupply: original.placeOfSupply,
      reverseCharge: original.reverseCharge,
      roundOff: "0",
      originalBillId: original.id,
      customerId: null,
      paidFromAccountId: null,
      paymentMethod: null,
      paymentReference: null,
      notes: input.reason,
      recurEvery: null,
      allowDuplicate: true,
      items,
    },
    { userId },
  );
  return approveBill(draft.id, { userId, allowDuplicate: true });
}

// ─── Recurring expenses ──────────────────────────────────────────────────────

export function nextRecurrence(date: string, every: string): string {
  const d = toDbDate(date);
  const months = every === "YEARLY" ? 12 : every === "QUARTERLY" ? 3 : 1;
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fromDbDate(d);
}

/** Creates the due draft copies of recurring bills and expenses. Never posts them. */
export async function generateRecurringBills(today = istDate(new Date())) {
  const due = await prisma.purchaseBill.findMany({
    where: { recurEvery: { not: null }, recurNextDate: { lte: toDbDate(today) }, status: { not: "CANCELLED" } },
    include: { items: { orderBy: { position: "asc" } } },
  });
  let created = 0;
  for (const b of due) {
    await prisma.$transaction(async (tx) => {
      const fresh = await tx.purchaseBill.findUnique({ where: { id: b.id }, include: { outlet: { select: { isActive: true } } } });
      if (!fresh?.recurNextDate || fromDbDate(fresh.recurNextDate) > today) return; // another process got here first
      if (!fresh.outlet.isActive) return; // a closed outlet gets no new bills
      const date = fromDbDate(fresh.recurNextDate);
      const id = randomUUID();
      const number = await reserveVoucherNumber(tx, SERIES[b.kind], date);
      const days = b.dueDate ? Math.round((b.dueDate.getTime() - b.billDate.getTime()) / 86_400_000) : null;
      await tx.purchaseBill.create({
        data: {
          id,
          number,
          outletId: b.outletId,
          kind: b.kind,
          vendorId: b.vendorId,
          vendorSnapshot: b.vendorSnapshot ?? undefined,
          billDate: toDbDate(date),
          dueDate: days !== null ? new Date(toDbDate(date).getTime() + days * 86_400_000) : null,
          placeOfSupply: b.placeOfSupply,
          interState: b.interState,
          reverseCharge: b.reverseCharge,
          subtotal: b.subtotal,
          discountTotal: b.discountTotal,
          taxableTotal: b.taxableTotal,
          cgstTotal: b.cgstTotal,
          sgstTotal: b.sgstTotal,
          igstTotal: b.igstTotal,
          roundOff: b.roundOff,
          grandTotal: b.grandTotal,
          balanceDue: b.grandTotal,
          customerId: b.customerId,
          paidFromAccountId: b.paidFromAccountId,
          notes: b.notes,
          recurFromId: b.id,
        },
      });
      await tx.purchaseBillItem.createMany({
        data: b.items.map(({ id: _id, billId: _b, ...it }) => ({ ...it, billId: id })),
      });
      await tx.purchaseBill.update({ where: { id: b.id }, data: { recurNextDate: toDbDate(nextRecurrence(date, b.recurEvery!)) } });
      await audit(tx, { action: "bill.recurring_draft_created", entityType: "purchaseBill", entityId: id, after: { from: b.number, number, date }, userId: null });
      created++;
    });
  }
  return created;
}

/**
 * Closing stock value: quantity on the date × weighted average purchase cost (or
 * the product's cost price). For outlets, each outlet's own quantity; for the whole
 * business, every outlet plus goods dispatched between outlets and not yet received
 * (they still belong to the business while on the road).
 */
export async function stockValuation(asOf?: string, scope: OutletScope = null) {
  const products = await prisma.product.findMany({ where: { trackStock: true }, select: { id: true, name: true, sku: true, unit: true, costPrice: true } });
  // Weighted average purchase cost across the business (same goods, same cost at every outlet).
  const rows = await prisma.$queryRaw<Array<{ productId: string; qty: Prisma.Decimal; value: Prisma.Decimal }>>`
    SELECT i."productId", SUM(i."quantity") AS qty, SUM(i."taxableAmount") AS value
    FROM "PurchaseBillItem" i JOIN "PurchaseBill" b ON b."id" = i."billId"
    WHERE i."productId" IS NOT NULL AND b."kind" = 'PURCHASE' AND b."status" NOT IN ('DRAFT', 'CANCELLED')
      ${asOf ? Prisma.sql`AND b."billDate" <= ${toDbDate(asOf)}` : Prisma.sql``}
    GROUP BY i."productId"`;
  const avg = new Map(rows.map((r) => [r.productId, r.qty.gt(0) ? r.value.div(r.qty) : null]));
  const inScope = scope ? { outletId: { in: scope } } : {};
  // Quantity at the date: current quantity minus movements after it.
  const [now, later] = await Promise.all([
    prisma.outletStock.groupBy({ by: ["productId"], where: inScope, _sum: { quantity: true } }),
    asOf
      ? prisma.inventoryMovement.groupBy({ by: ["productId"], where: { ...inScope, createdAt: { gt: new Date(`${asOf}T23:59:59+05:30`) } }, _sum: { quantity: true } })
      : Promise.resolve([] as Array<{ productId: string; _sum: { quantity: Prisma.Decimal | null } }>),
  ]);
  const nowMap = new Map(now.map((n) => [n.productId, n._sum.quantity ?? new D(0)]));
  const laterMap = new Map(later.map((l) => [l.productId, l._sum.quantity ?? new D(0)]));
  const transit = scope ? new Map<string, Prisma.Decimal>() : await inTransit(asOf);
  let total = new D(0);
  const out = products.map((p) => {
    const qty = dec(nowMap.get(p.id)?.toString()).minus(dec(laterMap.get(p.id)?.toString())).plus(dec(transit.get(p.id)?.toString()));
    const cost = avg.get(p.id) ?? p.costPrice;
    const value = cost && qty.gt(0) ? money(qty.times(dec(cost.toString()))) : new D(0);
    total = total.plus(value);
    return { id: p.id, sku: p.sku, name: p.name, unit: p.unit, quantity: qty.toString(), unitCost: cost ? money(dec(cost.toString())).toFixed(2) : null, value: value.toFixed(2), costSource: avg.has(p.id) && avg.get(p.id) ? "purchases" : p.costPrice ? "product" : "none" };
  });
  return { rows: out.filter((r) => dec(r.quantity).gt(0)), total: total.toFixed(2), missingCost: out.filter((r) => dec(r.quantity).gt(0) && r.costSource === "none").length };
}

/** Quantity dispatched from one outlet and not yet received by the other, as of a date. */
async function inTransit(asOf?: string) {
  const end = asOf ? new Date(`${asOf}T23:59:59+05:30`) : new Date();
  const items = await prisma.stockTransferItem.groupBy({
    by: ["productId"],
    where: { transfer: { dispatchedAt: { lte: end }, OR: [{ receivedAt: null, cancelledAt: null }, { receivedAt: { gt: end } }, { cancelledAt: { gt: end } }] } },
    _sum: { quantity: true },
  });
  return new Map(items.map((i) => [i.productId, i._sum.quantity ?? new D(0)]));
}
