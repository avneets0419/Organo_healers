import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Agent } from "supertest";
import { gstinCheckChar, type ExtractedPage } from "@organo/shared";
import { prisma } from "../src/lib/prisma";
import { setOcrProvider, type OcrProvider } from "../src/integrations/ocr/ocr.provider";
import { generateRecurringBills } from "../src/modules/purchases/bills.service";
import { login } from "./helpers";

/**
 * Phases 3 to 7 end to end: opening balances, sales posting, receipts with
 * allocations, credit notes, vendors, purchase bills with stock and GST, debit
 * notes, expenses, invoice scanning (recorded responses, no live calls),
 * banking, and the reports that must tie out. Books start 2026-12-02.
 */

let agent: Agent;
const acc: Record<string, string> = {};
let product: { id: string; sku: string };

const gstin = (state: string, pan: string) => {
  const first = `${state}${pan}1Z`;
  return first + gstinCheckChar(first);
};
const HR_VENDOR_GSTIN = gstin("06", "AABCG1234K");
const DL_CUSTOMER_GSTIN = gstin("07", "AAACD5678M");

async function customer(name: string, extra: Record<string, unknown> = {}) {
  const phone = `98${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`;
  const r = await agent.post("/api/customers").send({ name, phone, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as string;
}

async function invoice(customerId: string, issueDate: string, qty = "2", rate = "1000", status?: "SENT") {
  const r = await agent.post("/api/documents").send({
    type: "INVOICE",
    customerId,
    issueDate,
    ...(status ? { status } : {}),
    groups: [{ name: "Plants", items: [{ productId: product.id, name: "Areca palm", sku: product.sku, quantity: qty, rate, taxRate: "18" }] }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: string; number: string; grandTotal: string; groups: Array<{ items: Array<{ id: string }> }> };
}

async function activeEntry(sourceType: string, sourceId: string) {
  return prisma.journalEntry.findFirst({ where: { sourceType, sourceId, status: "POSTED", reversalOfId: null }, include: { lines: { include: { account: true } } } });
}

const lineOf = (e: NonNullable<Awaited<ReturnType<typeof activeEntry>>>, systemKey: string) => e.lines.find((l) => l.account.systemKey === systemKey);

beforeAll(async () => {
  agent = (await login()) as unknown as Agent;
  for (const k of ["CASH", "BANK_DEFAULT", "AR", "AP", "SALES", "SALES_RETURNS", "PURCHASES", "PURCHASE_RETURNS", "OUTPUT_CGST", "OUTPUT_SGST", "OUTPUT_IGST", "INPUT_CGST", "INPUT_SGST", "STOCK", "OPENING_BALANCE"]) {
    acc[k] = (await prisma.account.findUniqueOrThrow({ where: { systemKey: k } })).id;
  }
  acc.RENT = (await prisma.account.findUniqueOrThrow({ where: { code: "6000" } })).id;
  acc.TRANSPORT = (await prisma.account.findUniqueOrThrow({ where: { code: "5100" } })).id;
  acc.BANK_CHARGES = (await prisma.account.findUniqueOrThrow({ where: { code: "6060" } })).id;
  const p = await prisma.product.findUniqueOrThrow({ where: { sku: "PL-ARECA-PALM" } });
  product = { id: p.id, sku: p.sku };
  await prisma.product.update({ where: { id: p.id }, data: { trackStock: true } });
  const s = await prisma.accountingSettings.findUniqueOrThrow({ where: { id: "default" } });
  expect(s.booksFrom?.toISOString().slice(0, 10)).toBe("2026-12-02");
});

describe("books start and opening balances", () => {
  it("rejects normal entries before the books start and openings on any day but the day before", async () => {
    const before = await agent.post("/api/accounting/journals").send({ date: "2026-12-01", lines: [{ accountId: acc.CASH, debit: "10" }, { accountId: acc.RENT, credit: "10" }] });
    const p = await agent.post(`/api/accounting/journals/${before.body.data.id}/post`);
    expect(p.status).toBe(409);
    expect(p.body.message).toMatch(/books start on 2026-12-02/);
    await agent.delete(`/api/accounting/journals/${before.body.data.id}`);
  });

  it("suggests customer openings from invoices issued before the books start, and posts balanced openings", async () => {
    const c = await customer("Pre-books Customer");
    await invoice(c, "2026-11-20", "1", "5000", "SENT"); // ₹5,900 with GST, before go-live: not posted
    const pre = await prisma.document.findFirstOrThrow({ where: { customerId: c } });
    expect(await activeEntry("document", pre.id)).toBeNull();

    const list = await agent.get("/api/accounting/opening-balances");
    expect(list.status).toBe(200);
    expect(list.body.data.openingDate).toBe("2026-12-01");
    const row = list.body.data.customers.find((x: { id: string }) => x.id === c);
    expect(row.suggested).toBe("5900.00");

    const put = await agent.put("/api/accounting/opening-balances").send({
      items: [
        { kind: "account", id: acc.BANK_DEFAULT, amount: "100000" },
        { kind: "account", id: acc.CASH, amount: "5000" },
        { kind: "customer", id: c, amount: row.suggested },
      ],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data.changed).toBe(3);
    // Same values again change nothing.
    expect((await agent.put("/api/accounting/opening-balances").send({ items: [{ kind: "customer", id: c, amount: "5900" }] })).body.data.changed).toBe(0);

    const tb = (await agent.get("/api/accounting/trial-balance").query({ asOf: "2026-12-01" })).body.data;
    expect(tb.balanced).toBe(true);
    const ledger = (await agent.get("/api/accounting/ledger").query({ customerId: c, from: "2026-12-02" })).body.data;
    expect(ledger.opening).toBe("5900.00");

    expect((await agent.put("/api/accounting/opening-balances").send({ items: [{ kind: "account", id: acc.AR, amount: "1" }] })).status).toBe(400);
  });
});

describe("sales posting", () => {
  it("posts an invoice only once it's sent, splits GST intra-state, amends on edit and reverses on cancel", async () => {
    const c = await customer("Local Customer");
    const inv = await invoice(c, "2026-12-05"); // 2 × 1000 + 18% = 2360
    expect(await activeEntry("document", inv.id)).toBeNull(); // draft

    expect((await agent.post(`/api/documents/${inv.id}/status`).send({ status: "SENT" })).status).toBe(200);
    const e = await activeEntry("document", inv.id);
    expect(e?.voucherType).toBe("SALES");
    expect(lineOf(e!, "AR")?.debit.toString()).toBe("2360");
    expect(lineOf(e!, "AR")?.customerId).toBe(c);
    expect(lineOf(e!, "SALES")?.credit.toString()).toBe("2000");
    expect(lineOf(e!, "OUTPUT_CGST")?.credit.toString()).toBe("180");
    expect(lineOf(e!, "OUTPUT_SGST")?.credit.toString()).toBe("180");
    expect(lineOf(e!, "OUTPUT_IGST")).toBeUndefined();

    // Resending changes nothing.
    await agent.post(`/api/documents/${inv.id}/status`).send({ status: "SENT" });
    expect(await prisma.journalEntry.count({ where: { sourceId: inv.id } })).toBe(1);

    // Edit the quantity: old entry reversed, new one posted, exactly one active.
    const doc = (await agent.get(`/api/documents/${inv.id}`)).body.data;
    const edit = await agent.put(`/api/documents/${inv.id}`).send({
      type: "INVOICE",
      customerId: c,
      issueDate: "2026-12-05",
      groups: [{ name: "Plants", items: [{ productId: product.id, name: "Areca palm", sku: product.sku, quantity: "3", rate: "1000", taxRate: "18" }] }],
      layout: doc.layout,
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const all = await prisma.journalEntry.findMany({ where: { sourceId: inv.id }, orderBy: { createdAt: "asc" } });
    expect(all.map((x) => x.status)).toEqual(["REVERSED", "POSTED", "POSTED"]);
    expect(lineOf((await activeEntry("document", inv.id))!, "AR")?.debit.toString()).toBe("3540");

    expect((await agent.post(`/api/documents/${inv.id}/status`).send({ status: "CANCELLED" })).status).toBe(200);
    expect(await activeEntry("document", inv.id)).toBeNull();
  });

  it("uses IGST for a customer in another state, and Finalise posts without sending", async () => {
    const c = await customer("Delhi Customer", { gstin: DL_CUSTOMER_GSTIN });
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c } })).stateCode).toBe("07");
    const inv = await invoice(c, "2026-12-06", "1", "10000");
    const f = await agent.post(`/api/documents/${inv.id}/finalize`);
    expect(f.status).toBe(200);
    expect(f.body.data.posting.number).toMatch(/^SJ\/2026-27\//);
    const e = (await activeEntry("document", inv.id))!;
    expect(lineOf(e, "OUTPUT_IGST")?.credit.toString()).toBe("1800");
    expect(lineOf(e, "OUTPUT_CGST")).toBeUndefined();
    expect(f.body.data.igstTotal).toBe("1800");
  });
});

describe("receipts and allocations", () => {
  let c: string;
  let a: Awaited<ReturnType<typeof invoice>>;
  let b: Awaited<ReturnType<typeof invoice>>;

  beforeAll(async () => {
    c = await customer("Allocation Customer");
    a = await invoice(c, "2026-12-07", "1", "1000", "SENT"); // 1180
    b = await invoice(c, "2026-12-08", "1", "2000", "SENT"); // 2360
  });

  it("records a payment on an invoice, posts the receipt, and voiding reverses it", async () => {
    const r = await agent.post(`/api/payments/documents/${a.id}`).send({ amount: "500", method: "UPI", paidAt: "2026-12-09T10:00:00+05:30" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const e = (await activeEntry("payment", r.body.data.id))!;
    expect(e.voucherType).toBe("RECEIPT");
    expect(lineOf(e, "BANK_DEFAULT")?.debit.toString()).toBe("500");
    expect(lineOf(e, "AR")?.credit.toString()).toBe("500");
    const doc = (await agent.get(`/api/documents/${a.id}`)).body.data;
    expect(doc.status).toBe("PARTIALLY_PAID");
    expect(doc.payments[0].amount).toBe("500");

    expect((await agent.post(`/api/payments/${r.body.data.id}/void`).send({ reason: "Bounced" })).status).toBe(200);
    expect(await activeEntry("payment", r.body.data.id)).toBeNull();
    expect((await agent.get(`/api/documents/${a.id}`)).body.data.status).toBe("SENT");
  });

  it("splits one receipt across invoices, keeps the rest as an advance, and allocates it later", async () => {
    const r = await agent.post("/api/payments").send({
      direction: "RECEIVED",
      customerId: c,
      accountId: acc.BANK_DEFAULT,
      amount: "3000",
      method: "BANK_TRANSFER",
      reference: "UTR 991",
      paidAt: "2026-12-10",
      allocations: [{ documentId: a.id, amount: "1180" }, { documentId: b.id, amount: "1000" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.number).toMatch(/^RCT\/2026-27\//);
    expect((await agent.get(`/api/documents/${a.id}`)).body.data.status).toBe("PAID");
    const open = (await agent.get("/api/payments/open-items").query({ customerId: c })).body.data;
    expect(open.advances[0].unallocated).toBe("820.00");
    expect(open.items.find((i: { id: string }) => i.id === b.id).balance).toBe("1360");

    const over = await agent.post(`/api/payments/${r.body.data.id}/allocate`).send({ allocations: [{ documentId: b.id, amount: "900" }] });
    expect(over.status).toBe(400);
    const ok = await agent.post(`/api/payments/${r.body.data.id}/allocate`).send({ allocations: [{ documentId: b.id, amount: "820" }] });
    expect(ok.status).toBe(200);
    expect((await agent.get(`/api/documents/${b.id}`)).body.data.balanceDue).toBe("540");

    // Allocation moves no money: the customer's ledger shows the receipt once, in full.
    const led = (await agent.get("/api/accounting/ledger").query({ customerId: c })).body.data;
    expect(led.closing).toBe(String((1180 + 2360 - 3000).toFixed(2)));
  });

  it("rejects allocating more than an invoice's balance", async () => {
    const r = await agent.post("/api/payments").send({ direction: "RECEIVED", customerId: c, accountId: acc.CASH, amount: "5000", method: "CASH", paidAt: "2026-12-11", allocations: [{ documentId: b.id, amount: "5000" }] });
    expect(r.status).toBe(400);
  });
});

describe("credit notes", () => {
  it("credits returned items: sales return, GST and receivable reversed, stock back, invoice balance reduced", async () => {
    const c = await customer("Return Customer");
    const inv = await invoice(c, "2026-12-12", "4", "500", "SENT"); // 2000 + 360
    const stockBefore = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity;
    const itemId = inv.groups[0]!.items[0]!.id;
    const tooMany = await agent.post(`/api/documents/${inv.id}/credit-note`).send({ date: "2026-12-14", reason: "Damaged in transit", lines: [{ itemId, quantity: "5" }] });
    expect(tooMany.status).toBe(400);
    const cn = await agent.post(`/api/documents/${inv.id}/credit-note`).send({ date: "2026-12-14", reason: "Damaged in transit", lines: [{ itemId, quantity: "1" }] });
    expect(cn.status, JSON.stringify(cn.body)).toBe(201);
    expect(cn.body.data.type).toBe("CREDIT_NOTE");
    const e = (await activeEntry("document", cn.body.data.id))!;
    expect(e.voucherType).toBe("CREDIT_NOTE");
    expect(lineOf(e, "SALES_RETURNS")?.debit.toString()).toBe("500");
    expect(lineOf(e, "OUTPUT_CGST")?.debit.toString()).toBe("45");
    expect(lineOf(e, "AR")?.credit.toString()).toBe("590");
    const after = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity;
    expect(after.minus(stockBefore).toString()).toBe("1");
    const docAfter = (await agent.get(`/api/documents/${inv.id}`)).body.data;
    expect(docAfter.creditedTotal).toBe("590");
    expect(docAfter.balanceDue).toBe("1770");
  });
});

describe("vendors", () => {
  it("validates GSTIN check digits and refuses a second vendor with the same GSTIN", async () => {
    const bad = await agent.post("/api/vendors").send({ name: "Typo Nursery", gstin: `${HR_VENDOR_GSTIN.slice(0, 14)}${HR_VENDOR_GSTIN[14] === "A" ? "B" : "A"}` });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toMatch(/Check digit/);
    const ok = await agent.post("/api/vendors").send({ name: "Green Nursery", gstin: HR_VENDOR_GSTIN, phone: "98100 11223", creditDays: 15 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.stateCode).toBe("06");
    expect(ok.body.data.pan).toBe("AABCG1234K");
    expect((await agent.post("/api/vendors").send({ name: "Copy", gstin: HR_VENDOR_GSTIN })).status).toBe(409);
  });
});

describe("purchase bills", () => {
  let vendorId: string;
  let billId: string;

  beforeAll(async () => {
    vendorId = (await prisma.vendor.findFirstOrThrow({ where: { gstin: HR_VENDOR_GSTIN } })).id;
  });

  const billBody = (over: Record<string, unknown> = {}) => ({
    kind: "PURCHASE",
    vendorId,
    vendorInvoiceNumber: "GN/1029",
    billDate: "2026-12-15",
    dueDate: "2026-12-30",
    items: [
      { productId: product.id, name: "ARECA PALM 6IN", quantity: "10", rate: "300", gstRate: "18" },
      { accountId: acc.TRANSPORT, name: "Freight", quantity: "1", rate: "500", gstRate: "0" },
    ],
    ...over,
  });

  it("drafts don't touch books or stock; approving posts payable, input GST and stock once", async () => {
    const stock0 = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity;
    const d = await agent.post("/api/purchases").send(billBody());
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    billId = d.body.data.id;
    expect(d.body.data.grandTotal).toBe("4040"); // 3000 + 540 GST + 500 freight
    expect(await activeEntry("purchaseBill", billId)).toBeNull();

    const a = await agent.post(`/api/purchases/${billId}/approve`).send({});
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data.status).toBe("POSTED");
    const e = (await activeEntry("purchaseBill", billId))!;
    expect(lineOf(e, "PURCHASES")?.debit.toString()).toBe("3000");
    expect(e.lines.find((l) => l.accountId === acc.TRANSPORT)?.debit.toString()).toBe("500");
    expect(lineOf(e, "INPUT_CGST")?.debit.toString()).toBe("270");
    expect(lineOf(e, "INPUT_SGST")?.debit.toString()).toBe("270");
    expect(lineOf(e, "AP")?.credit.toString()).toBe("4040");
    expect(lineOf(e, "AP")?.vendorId).toBe(vendorId);

    const p = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.stockQuantity.minus(stock0).toString()).toBe("10");
    expect(p.costPrice?.toString()).toBe("300");
    expect(await prisma.vendorProductMap.count({ where: { vendorId, productId: product.id } })).toBe(1);

    expect((await agent.post(`/api/purchases/${billId}/approve`).send({})).status).toBe(409);
  });

  it("flags the same vendor invoice entered twice", async () => {
    const d = await agent.post("/api/purchases").send(billBody({ vendorInvoiceNumber: "gn-1029" }));
    const a = await agent.post(`/api/purchases/${d.body.data.id}/approve`).send({});
    expect(a.status).toBe(409);
    expect(a.body.code).toBe("DUPLICATE_BILL");
    const dups = await agent.get("/api/purchases/duplicates").query({ vendorId, vendorInvoiceNumber: "GN 1029" });
    expect(dups.body.data.map((x: { id: string }) => x.id)).toContain(billId);
    await agent.delete(`/api/purchases/${d.body.data.id}`);
  });

  it("pays part of the bill, then a debit note returns goods and reduces what's owed", async () => {
    const pay = await agent.post("/api/payments").send({ direction: "PAID", vendorId, accountId: acc.BANK_DEFAULT, amount: "2000", method: "BANK_TRANSFER", paidAt: "2026-12-16", allocations: [{ purchaseBillId: billId, amount: "2000" }] });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    const pe = (await activeEntry("payment", pay.body.data.id))!;
    expect(lineOf(pe, "AP")?.debit.toString()).toBe("2000");
    expect(lineOf(pe, "BANK_DEFAULT")?.credit.toString()).toBe("2000");
    let bill = (await agent.get(`/api/purchases/${billId}`)).body.data;
    expect(bill.status).toBe("PARTIALLY_PAID");
    expect(bill.balanceDue).toBe("2040");

    const stock0 = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity;
    const item = bill.items.find((i: { productId: string | null }) => i.productId === product.id);
    expect((await agent.post(`/api/purchases/${billId}/debit-note`).send({ date: "2026-12-17", reason: "Two plants dead on arrival", lines: [{ itemId: item.id, quantity: "11" }] })).status).toBe(400);
    const dn = await agent.post(`/api/purchases/${billId}/debit-note`).send({ date: "2026-12-17", reason: "Two plants dead on arrival", lines: [{ itemId: item.id, quantity: "2" }] });
    expect(dn.status, JSON.stringify(dn.body)).toBe(201);
    const de = (await activeEntry("purchaseBill", dn.body.data.id))!;
    expect(de.voucherType).toBe("DEBIT_NOTE");
    expect(lineOf(de, "AP")?.debit.toString()).toBe("708");
    expect(lineOf(de, "PURCHASE_RETURNS")?.credit.toString()).toBe("600");
    expect(lineOf(de, "INPUT_CGST")?.credit.toString()).toBe("54");
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity.minus(stock0).toString()).toBe("-2");
    bill = (await agent.get(`/api/purchases/${billId}`)).body.data;
    expect(bill.balanceDue).toBe("1332");

    expect((await agent.post(`/api/purchases/${billId}/cancel`).send({ reason: "Wrong vendor" })).status).toBe(409);
    const vendor = (await agent.get(`/api/vendors/${vendorId}`)).body.data;
    expect(vendor.summary.payable).toBe("1332.00");
  });

  it("an edited posted bill moves only the stock difference and keeps one active entry", async () => {
    const d = await agent.post("/api/purchases").send(billBody({ vendorInvoiceNumber: "GN/2001", items: [{ productId: product.id, name: "ARECA PALM 6IN", quantity: "5", rate: "300", gstRate: "18" }] }));
    await agent.post(`/api/purchases/${d.body.data.id}/approve`).send({});
    const stock0 = (await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity;
    const u = await agent.put(`/api/purchases/${d.body.data.id}`).send(billBody({ vendorInvoiceNumber: "GN/2001", items: [{ productId: product.id, name: "ARECA PALM 6IN", quantity: "8", rate: "300", gstRate: "18" }] }));
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity.minus(stock0).toString()).toBe("3");
    expect(await prisma.journalEntry.count({ where: { sourceId: d.body.data.id, status: "POSTED", reversalOfId: null } })).toBe(1);
  });
});

describe("expenses", () => {
  it("a cash expense with no vendor posts straight to cash and is paid", async () => {
    const d = await agent.post("/api/purchases").send({ kind: "EXPENSE", billDate: "2026-12-18", paidFromAccountId: acc.CASH, items: [{ accountId: acc.RENT, name: "December rent", quantity: "1", rate: "15000", gstRate: "0" }] });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const a = await agent.post(`/api/purchases/${d.body.data.id}/approve`).send({});
    expect(a.status).toBe(200);
    expect(a.body.data.status).toBe("PAID");
    const e = (await activeEntry("purchaseBill", d.body.data.id))!;
    expect(e.voucherType).toBe("EXPENSE");
    expect(e.lines.find((l) => l.accountId === acc.RENT)?.debit.toString()).toBe("15000");
    expect(lineOf(e, "CASH")?.credit.toString()).toBe("15000");
  });

  it("a recurring expense creates one draft copy per period and never posts it", async () => {
    const d = await agent.post("/api/purchases").send({ kind: "EXPENSE", billDate: "2026-12-03", paidFromAccountId: acc.BANK_DEFAULT, recurEvery: "MONTHLY", items: [{ accountId: acc.RENT, name: "Internet", quantity: "1", rate: "999", gstRate: "18" }] });
    expect(d.body.data.recurNextDate).toBe("2027-01-03");
    expect(await generateRecurringBills("2027-01-03")).toBe(1);
    expect(await generateRecurringBills("2027-01-03")).toBe(0);
    const copy = await prisma.purchaseBill.findFirstOrThrow({ where: { recurFromId: d.body.data.id } });
    expect(copy.status).toBe("DRAFT");
    expect(copy.billDate.toISOString().slice(0, 10)).toBe("2027-01-03");
  });
});

describe("invoice scanning (recorded responses)", () => {
  // The scanned invoices are dated December 2026; "today" for the date-sanity check is after that.
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-15T10:00:00+05:30"));
    agent = (await login()) as unknown as Agent; // a session issued "now"
  });
  afterAll(async () => {
    vi.useRealTimers();
    agent = (await login()) as unknown as Agent;
  });

  const f = (value: string | null, confidence = 0.95) => ({ value, confidence });
  const page = (over: Partial<ExtractedPage> = {}): ExtractedPage => ({
    documentType: "TAX_INVOICE",
    language: "en",
    vendor: { name: f("Green Nursery Pvt Ltd"), gstin: f(HR_VENDOR_GSTIN), address: f("Sohna Road, Gurugram"), phone: f(null, 0), email: f(null, 0) },
    invoice: { number: f("GN/3007"), date: f("2026-12-20"), dueDate: f(null, 0), poNumber: f(null, 0), placeOfSupply: f("06-Haryana"), paymentTerms: f(null, 0) },
    lines: [{ name: "ARECA PALM 6IN", description: null, hsnSac: "0602", quantity: "4", unit: "pcs", mrp: null, rate: "300.00", discount: null, taxableAmount: "1,200.00", gstRate: "18%", cgst: "108.00", sgst: "108.00", igst: null, total: "1416.00", confidence: 0.9 }],
    totals: { subtotal: f("1200.00"), discount: f(null, 0), taxable: f("1200.00"), cgst: f("108.00"), sgst: f("108.00"), igst: f(null, 0), otherCharges: f(null, 0), roundOff: f(null, 0), grandTotal: f("1416.00"), amountPaid: f(null, 0), balanceDue: f(null, 0) },
    payment: { bankName: f(null, 0), accountNumber: f(null, 0), ifsc: f(null, 0), upiId: f(null, 0), reference: f(null, 0) },
    notes: null,
    ...over,
  });
  let next: ExtractedPage = page();
  const fake: OcrProvider = {
    name: "fake",
    configured: true,
    model: "recorded",
    async extractPage() {
      return { page: next, raw: { recorded: true }, model: "recorded" };
    },
  };
  const hash = createHash("sha256").update("scan-1").digest("hex");
  const IMG = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

  it("reads a page into a draft bill: vendor by GSTIN, product remembered from the earlier bill, checks pass", async () => {
    setOcrProvider(fake);
    const s = await agent.post("/api/ocr/scans").send({ fileName: "gn-3007.pdf", mimeType: "application/pdf", fileSize: 123456, fileHash: hash, pageCount: 1 });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const scanId = s.body.data.scan.id;
    expect((await agent.post(`/api/ocr/scans/${scanId}/pages/1`).send({ image: IMG, text: "TAX INVOICE GN/3007" })).body.data.ok).toBe(true);
    const fin = await agent.post(`/api/ocr/scans/${scanId}/finish`).send({});
    expect(fin.status, JSON.stringify(fin.body)).toBe(200);
    expect(fin.body.data.scan.status).toBe("EXTRACTED");
    expect(fin.body.data.checks.filter((c: { ok: boolean; severity: string }) => !c.ok && c.severity === "error")).toEqual([]);
    expect(fin.body.data.matching.vendorMatch).toBe("gstin");
    expect(fin.body.data.matching.lineMatches[0].how).toBe("remembered");
    const bill = (await agent.get(`/api/purchases/${fin.body.data.billId}`)).body.data;
    expect(bill.status).toBe("DRAFT");
    expect(bill.vendorInvoiceNumber).toBe("GN/3007");
    expect(bill.billDate).toBe("2026-12-20");
    expect(bill.grandTotal).toBe("1416");
    expect(bill.items[0].productId).toBe(product.id);
    expect(await activeEntry("purchaseBill", bill.id)).toBeNull(); // never posted by the scan

    // Retry reads again into the SAME draft bill.
    next = page({ totals: { ...page().totals, grandTotal: f("1500.00") } });
    await agent.post(`/api/ocr/scans/${scanId}/retry`).send({});
    await agent.post(`/api/ocr/scans/${scanId}/pages/1`).send({ image: IMG });
    const again = await agent.post(`/api/ocr/scans/${scanId}/finish`).send({});
    expect(again.body.data.billId).toBe(fin.body.data.billId);
    expect(again.body.data.scan.status).toBe("NEEDS_REVIEW");
    expect(again.body.data.checks.find((c: { key: string }) => c.key === "grand").ok).toBe(false);
    expect(await prisma.purchaseBill.count({ where: { fileHash: hash } })).toBe(1);

    // Approval is a person's decision, through the normal bill approval.
    const ap = await agent.post(`/api/purchases/${fin.body.data.billId}/approve`).send({});
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect((await prisma.ocrDocument.findUniqueOrThrow({ where: { id: scanId } })).status).toBe("POSTED");
  });

  it("spots the same file scanned twice, and flags an invalid GSTIN", async () => {
    const dup = await agent.post("/api/ocr/scans").send({ fileName: "again.pdf", mimeType: "application/pdf", fileSize: 1, fileHash: hash, pageCount: 1 });
    expect(dup.body.data.duplicateOf.fileName).toBe("gn-3007.pdf");
    expect(dup.body.data.scan).toBeNull();

    next = page({ vendor: { ...page().vendor, gstin: f(`${HR_VENDOR_GSTIN.slice(0, 14)}${HR_VENDOR_GSTIN[14] === "A" ? "B" : "A"}`) }, invoice: { ...page().invoice, number: f("GN/3100") } });
    const s = await agent.post("/api/ocr/scans").send({ fileName: "misread.jpg", mimeType: "image/jpeg", fileSize: 1, fileHash: createHash("sha256").update("scan-2").digest("hex"), pageCount: 1 });
    await agent.post(`/api/ocr/scans/${s.body.data.scan.id}/pages/1`).send({ image: IMG });
    const fin = await agent.post(`/api/ocr/scans/${s.body.data.scan.id}/finish`).send({});
    const g = fin.body.data.checks.find((c: { key: string }) => c.key === "gstin");
    expect(g.ok).toBe(false);
    expect(g.detail).toMatch(/Check digit/);
    expect(fin.body.data.scan.status).toBe("NEEDS_REVIEW");
  });

  it("says scanning isn't set up when there's no API key", async () => {
    setOcrProvider({ ...fake, configured: false });
    const r = await agent.post("/api/ocr/scans").send({ fileName: "x.pdf", mimeType: "application/pdf", fileSize: 1, fileHash: createHash("sha256").update("scan-3").digest("hex"), pageCount: 1 });
    expect(r.status).toBe(503);
    setOcrProvider(fake);
  });
});

describe("banking", () => {
  it("imports a statement once, suggests matches, matches, and creates missing entries without editing the ledger", async () => {
    const tbBefore = (await agent.get("/api/accounting/trial-balance")).body.data;
    const rows = [
      { date: "2026-12-10", description: "NEFT IN Allocation Customer", reference: "UTR 991", credit: "3000" },
      { date: "2026-12-31", description: "SMS charges", debit: "17.70" },
    ];
    const fileHash = createHash("sha256").update("stmt-dec").digest("hex");
    const imp = await agent.post(`/api/banking/accounts/${acc.BANK_DEFAULT}/statements`).send({ fileName: "dec.csv", fileHash, rows });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body.data).toEqual({ imported: 2, skipped: 0 });
    expect((await agent.post(`/api/banking/accounts/${acc.BANK_DEFAULT}/statements`).send({ fileName: "dec.csv", fileHash, rows })).body.data).toEqual({ imported: 0, skipped: 2 });

    const rec = (await agent.get(`/api/banking/accounts/${acc.BANK_DEFAULT}/reconcile`).query({ from: "2026-12-01", to: "2026-12-31" })).body.data;
    const neft = rec.statement.find((s: { description: string }) => s.description.startsWith("NEFT"));
    expect(neft.suggestions.length).toBeGreaterThan(0);
    const m = await agent.post("/api/banking/match").send({ statementLineId: neft.id, journalLineIds: [neft.suggestions[0]] });
    expect(m.status, JSON.stringify(m.body)).toBe(200);
    expect(m.body.data.status).toBe("MATCHED");

    const sms = rec.statement.find((s: { description: string }) => s.description === "SMS charges");
    const ce = await agent.post(`/api/banking/statement-lines/${sms.id}/create-entry`).send({ accountId: acc.BANK_CHARGES });
    expect(ce.status, JSON.stringify(ce.body)).toBe(201);
    const after = (await agent.get(`/api/banking/accounts/${acc.BANK_DEFAULT}/reconcile`).query({ from: "2026-12-01", to: "2026-12-31" })).body.data;
    expect(after.statement.every((s: { status: string }) => s.status === "MATCHED")).toBe(true);

    expect((await agent.post(`/api/banking/statement-lines/${neft.id}/unmatch`).send({})).status).toBe(200);
    // Matching and unmatching never touch the books; only the bank-charges entry was added.
    const entries = await prisma.journalEntry.count({ where: { sourceType: "bankLine" } });
    expect(entries).toBe(1);
    const charges = (await agent.get("/api/accounting/ledger").query({ accountId: acc.BANK_CHARGES })).body.data;
    expect(charges.closing).toBe("17.70");
    expect((await agent.get("/api/accounting/trial-balance")).body.data.balanced).toBe(true);
    void tbBefore;
  });
});

describe("reports tie out", () => {
  const period = { from: "2026-12-01", to: "2027-01-31" };

  it("trial balance balances, balance sheet balances, cash flow reconciles", async () => {
    expect((await agent.get("/api/accounting/trial-balance")).body.data.balanced).toBe(true);
    const bs = (await agent.get("/api/accounting/reports/balance-sheet").query({ asOf: "2027-01-31" })).body.data.current;
    expect(bs.balanced, JSON.stringify({ a: bs.totalAssets, l: bs.totalLiabilitiesAndEquity })).toBe(true);
    const cf = (await agent.get("/api/accounting/reports/cash-flow").query(period)).body.data;
    expect(cf.reconciles).toBe(true);
  });

  it("profit and loss: sales net of returns, cost of goods sold from stock, net profit consistent with the balance sheet", async () => {
    const pl = (await agent.get("/api/accounting/reports/profit-and-loss").query({ from: "2026-12-02", to: "2027-01-31" })).body.data.current;
    expect(Number(pl.sales.total)).toBeGreaterThan(0);
    expect(pl.sales.rows.some((r: { name: string }) => r.name === "Sales Returns")).toBe(true);
    const bs = (await agent.get("/api/accounting/reports/balance-sheet").query({ asOf: "2027-01-31" })).body.data.current;
    const thisYear = bs.equity.find((s: { key: string }) => s.key === "profit").rows.find((r: { id: string }) => r.id === "pl_year");
    expect(thisYear.amount).toBe(pl.netProfit);
  });

  it("GST summary matches the GST accounts in the books", async () => {
    const g = (await agent.get("/api/accounting/reports/gst-summary").query({ from: "2026-12-02", to: "2027-01-31" })).body.data;
    expect(g.ledgerCheck.partial).toBe(false);
    expect(g.ledgerCheck.outputMatches, JSON.stringify(g.ledgerCheck)).toBe(true);
    expect(g.ledgerCheck.inputMatches, JSON.stringify(g.ledgerCheck)).toBe(true);
    expect(Number(g.output.igst)).toBeGreaterThan(0);
    expect(g.note).toMatch(/doesn't file/);
  });

  it("ageing buckets and registers", async () => {
    const r = (await agent.get("/api/accounting/reports/receivables-ageing").query({ asOf: "2027-01-31" })).body.data;
    const total = Object.entries(r.totals).filter(([k]) => ["notDue", "d0_30", "d31_60", "d61_90", "d90plus"].includes(k)).reduce((s, [, v]) => s + Number(v), 0);
    expect(total).toBeCloseTo(Number(r.totals.total), 2);
    const p = (await agent.get("/api/accounting/reports/payables-ageing").query({ asOf: "2027-01-31" })).body.data;
    const open = await prisma.purchaseBill.aggregate({ where: { vendor: { name: "Green Nursery" }, status: { in: ["POSTED", "PARTIALLY_PAID"] }, kind: { not: "DEBIT_NOTE" } }, _sum: { balanceDue: true } });
    expect(p.parties.find((x: { name: string }) => x.name === "Green Nursery").total).toBe(open._sum.balanceDue!.toFixed(2));
    const reg = (await agent.get("/api/accounting/reports/purchase-register").query(period)).body.data;
    expect(reg.rows.some((x: { type: string }) => x.type === "DEBIT_NOTE")).toBe(true);
  });

  it("dashboard figures come from the same books", async () => {
    const d = (await agent.get("/api/accounting/dashboard").query({ from: "2026-12-02", to: "2027-01-31" })).body.data;
    const pl = (await agent.get("/api/accounting/reports/profit-and-loss").query({ from: "2026-12-02", to: "2027-01-31" })).body.data.current;
    expect(d.metrics.netProfit).toBe(pl.netProfit);
    expect(d.series).toHaveLength(12);
    expect(Number(d.metrics.bank)).toBeGreaterThan(0);
  });
});
