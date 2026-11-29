import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request, { type Agent } from "supertest";
import type { PaymentReceiptData } from "@organo/shared";
import { prisma } from "../src/lib/prisma";
import type { EmailMessage } from "../src/integrations/email/email.service";
import type { WhatsAppTemplateMessage } from "../src/integrations/whatsapp/whatsapp.service";
import { defaultAccountFor } from "../src/modules/accounting/posting";
import { renderDocumentHtml } from "../src/integrations/pdf/pdf.service";
import { getDocument, toRenderable } from "../src/modules/documents/documents.service";
import { flushNotifications, resetNotificationChannels, setNotificationChannels } from "../src/modules/notifications/payment-notifications";
import { app, login } from "./helpers";

/**
 * Collecting a customer's earlier unpaid invoices together with the current
 * POS bill: one payment, one allocation per invoice, balances checked on the
 * server under a row lock, one ledger credit, one receipt. Dates are inside
 * the books (they start 2 Dec 2026).
 */

let owner: Agent;
let productId: string;
let cash: string;
let mainOutlet: string;
const sentEmails: EmailMessage[] = [];
const sentWa: WhatsAppTemplateMessage[] = [];
let emailFail: Error | null = null;

setNotificationChannels({
  email: {
    configured: true,
    async send(m: EmailMessage) {
      if (emailFail) throw emailFail;
      sentEmails.push(m);
      return { messageId: `e-${sentEmails.length}` };
    },
  },
  whatsapp: {
    configured: true,
    async sendTemplate(m: WhatsAppTemplateMessage) {
      sentWa.push(m);
      return { messageId: `wamid.${sentWa.length}` };
    },
  },
});

async function customer(name: string, phone = "9876522001") {
  const r = await owner.post("/api/customers").send({ name, phone, email: `prev.${phone}@test.local` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as string;
}

/** A tax-free line so totals are round: invoice of exactly `rate`. */
async function doc(customerId: string, rate: string, opts: { type?: "INVOICE" | "PROFORMA"; status?: "SENT" | "DRAFT"; agent?: Agent; outletId?: string } = {}) {
  const req = (opts.agent ?? owner).post("/api/documents");
  if (opts.outletId) req.set("x-outlet-id", opts.outletId);
  const r = await req.send({
    type: opts.type ?? "INVOICE",
    customerId,
    issueDate: "2026-12-08",
    status: opts.status ?? "SENT",
    groups: [{ name: "", items: [{ productId, name: "Pending test plant", quantity: "1", rate, taxRate: "0" }] }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: string; number: string; grandTotal: string; outlet: { id: string } };
}

function collect(customerId: string, amount: string, allocations: Array<{ documentId: string; amount: string }>, extra: Record<string, unknown> = {}, key?: string, agent: Agent = owner) {
  const req = agent.post("/api/payments");
  if (key) req.set("Idempotency-Key", key);
  return req.send({ direction: "RECEIVED", customerId, accountId: cash, amount, method: "UPI", reference: "UTR-PREV", paidAt: "2026-12-09", allocations, keepAdvance: false, ...extra });
}

const status = async (id: string) => prisma.document.findUniqueOrThrow({ where: { id }, select: { status: true, balanceDue: true, amountPaid: true } });
const openItems = async (customerId: string, exclude?: string, agent: Agent = owner) =>
  (await agent.get("/api/payments/open-items").query({ customerId, outletId: "all", ...(exclude ? { excludeDocumentId: exclude } : {}) })).body.data.items as Array<{ id: string; number: string; paid: string; balance: string; total: string }>;

beforeAll(async () => {
  owner = (await login()) as unknown as Agent;
  await prisma.businessSettings.update({ where: { id: "default" }, data: { notifyPaymentEmail: true, notifyPaymentWhatsapp: true } });
  productId = (await prisma.product.create({ data: { sku: "PREV-PENDING-1", name: "Pending test plant", kind: "PLANT", sellingPrice: "1000", taxRate: "0", trackStock: false } })).id;
  mainOutlet = (await prisma.outlet.findFirstOrThrow({ where: { isActive: true }, orderBy: { createdAt: "asc" } })).id;
  cash = await defaultAccountFor("UPI", mainOutlet);
});

beforeEach(() => {
  sentEmails.length = 0;
  sentWa.length = 0;
  emailFail = null;
});

afterAll(async () => {
  await flushNotifications();
  resetNotificationChannels();
});

describe("previous outstanding with the current bill", () => {
  it("the worked example: ₹3,000 + ₹2,000 on old invoices and ₹10,000 on the current one, as one ₹15,000 payment", async () => {
    const c = await customer("ABC Enterprises");
    const inv1 = await doc(c, "5000");
    const inv2 = await doc(c, "4000");
    const settled = await doc(c, "2000");
    const proforma = await doc(c, "7000", { type: "PROFORMA" });
    const cancelled = await doc(c, "900");
    await owner.post(`/api/documents/${cancelled.id}/status`).send({ status: "CANCELLED" });
    // Earlier payments: ₹2,000 on INV-1, INV-3 paid off.
    expect((await owner.post(`/api/payments/documents/${inv1.id}`).send({ amount: "2000", method: "CASH", paidAt: "2026-12-08T12:00:00+05:30", notifyCustomer: false })).status).toBe(201);
    expect((await owner.post(`/api/payments/documents/${settled.id}`).send({ amount: "2000", method: "CASH", paidAt: "2026-12-08T12:00:00+05:30", notifyCustomer: false })).status).toBe(201);
    // The bill being made in the POS: a saved draft invoice.
    const current = await doc(c, "10000", { status: "DRAFT" });

    // Outstanding comes from the server: remaining balance, not the invoice total.
    const open = await openItems(c, current.id);
    expect(open.map((i) => i.number)).toEqual([inv1.number, inv2.number]);
    expect(open[0]).toMatchObject({ total: "5000", paid: "2000", balance: "3000" });
    expect(open[1]).toMatchObject({ balance: "4000" });
    expect(open.some((i) => [settled.id, proforma.id, cancelled.id, current.id].includes(i.id))).toBe(false);

    const r = await collect(c, "15000", [
      { documentId: current.id, amount: "10000" },
      { documentId: inv1.id, amount: "3000" },
      { documentId: inv2.id, amount: "2000" },
    ]);
    await flushNotifications();
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const pay = r.body.data;
    expect(pay.amount).toBe("15000");
    expect(pay.allocations).toHaveLength(3);

    expect(await status(inv1.id)).toMatchObject({ status: "PAID" });
    expect((await status(inv2.id)).status).toBe("PARTIALLY_PAID");
    expect((await status(inv2.id)).balanceDue.toString()).toBe("2000");
    expect((await status(current.id)).status).toBe("PAID");
    // The success screen reads the saved status straight from the answer.
    const byId = Object.fromEntries(pay.allocations.map((a: { document: { id: string; status: string; balanceDue: string } }) => [a.document.id, a.document]));
    expect(byId[inv2.id]).toMatchObject({ status: "PARTIALLY_PAID", balanceDue: "2000" });

    // Ledger: the customer is credited ₹15,000 once, labelled with where it went.
    const entry = await prisma.journalEntry.findFirstOrThrow({ where: { sourceType: "payment", sourceId: pay.id }, include: { lines: { include: { account: true } } } });
    const ar = entry.lines.filter((l) => l.customerId === c);
    expect(ar).toHaveLength(1);
    expect(ar[0]!.credit.toString()).toBe("15000");
    for (const n of [current.number, inv1.number, inv2.number]) expect(entry.narration).toContain(n);
    const ledger = (await owner.get(`/api/accounting/ledger?customerId=${c}&pageSize=100`)).body.data;
    const paymentCredits = ledger.rows.filter((row: { sourceType: string }) => row.sourceType === "payment").map((row: { credit: string }) => Number(row.credit));
    // ₹2,000 + ₹2,000 earlier, then this payment once (not ₹45,000 from three allocations).
    expect(paymentCredits.sort((a: number, b: number) => a - b)).toEqual([2000, 2000, 15000]);
    // Only INV-2's ₹2,000 is still owed (the proforma and the cancelled invoice are not receivables).
    expect(ledger.closing).toBe("2000.00");

    // One consolidated receipt per channel, with each invoice and the account total.
    expect(sentWa).toHaveLength(1);
    expect(sentEmails).toHaveLength(1);
    const n = await prisma.paymentNotification.findFirstOrThrow({ where: { paymentId: pay.id, channel: "EMAIL" } });
    const payload = n.payload as unknown as PaymentReceiptData;
    expect(payload.allocations.map((a) => [a.number, a.amount, a.after])).toEqual(
      expect.arrayContaining([
        [current.number, "10000.00", "0.00"],
        [inv1.number, "3000.00", "0.00"],
        [inv2.number, "2000.00", "2000.00"],
      ]),
    );
    expect(payload.customerOutstanding).toBe("2000.00");
    expect(sentEmails[0]!.html).toContain("Invoice-wise breakdown");
    expect(sentWa[0]!.bodyParams[2]).toBe("₹15,000");
    expect(sentWa[0]!.bodyParams[6]).toContain(`${inv2.number} ₹2,000 (₹2,000 still due)`);
  });

  it("rejects more than an invoice's outstanding, and changes nothing", async () => {
    const c = await customer("Over Allocator", "9876522002");
    const old = await doc(c, "3000");
    const r = await collect(c, "3001", [{ documentId: old.id, amount: "3001" }]);
    expect(r.status).toBe(400);
    expect(r.body.message).toContain("balance");
    expect((await status(old.id)).status).toBe("SENT");
    expect(await prisma.payment.count({ where: { customerId: c } })).toBe(0);
  });

  it("the invoice amounts must add up to the amount received: no silent advance", async () => {
    const c = await customer("Mismatch Customer", "9876522003");
    const old = await doc(c, "3000");
    const r = await collect(c, "5000", [{ documentId: old.id, amount: "3000" }]);
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain("add up");
    expect(await prisma.payment.count({ where: { customerId: c } })).toBe(0);
  });

  it("the same invoice twice in one payment is refused (each line alone would pass the balance check)", async () => {
    const c = await customer("Duplicate Lines", "9876522004");
    const old = await doc(c, "3000");
    const r = await collect(c, "6000", [
      { documentId: old.id, amount: "3000" },
      { documentId: old.id, amount: "3000" },
    ]);
    expect(r.status).toBe(400);
    expect((await status(old.id)).amountPaid.toString()).toBe("0");
  });

  it("another customer's invoice, a proforma and a cancelled invoice can't take the money", async () => {
    const a = await customer("Customer A", "9876522005");
    const b = await customer("Customer B", "9876522006");
    const theirs = await doc(b, "1000");
    expect((await collect(a, "1000", [{ documentId: theirs.id, amount: "1000" }])).status).toBe(400);
    const proforma = await doc(a, "1000", { type: "PROFORMA" });
    expect((await collect(a, "1000", [{ documentId: proforma.id, amount: "1000" }])).status).toBe(400);
    const cancelled = await doc(a, "1000");
    await owner.post(`/api/documents/${cancelled.id}/status`).send({ status: "CANCELLED" });
    expect((await collect(a, "1000", [{ documentId: cancelled.id, amount: "1000" }])).status).toBe(400);
    expect(await prisma.payment.count({ where: { customerId: { in: [a, b] } } })).toBe(0);
  });

  it("two cashiers paying the same invoice at once: one succeeds, the other is refused, never overpaid", async () => {
    const c = await customer("Race Customer", "9876522007");
    const old = await doc(c, "4000");
    const results = await Promise.all([
      collect(c, "4000", [{ documentId: old.id, amount: "4000" }], { notifyCustomer: false }),
      collect(c, "4000", [{ documentId: old.id, amount: "4000" }], { notifyCustomer: false }),
      collect(c, "4000", [{ documentId: old.id, amount: "4000" }], { notifyCustomer: false }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400, 400]);
    const s = await status(old.id);
    expect(s.amountPaid.toString()).toBe("4000");
    expect(s.status).toBe("PAID");
    const allocated = await prisma.paymentAllocation.aggregate({ where: { documentId: old.id, payment: { voidedAt: null } }, _sum: { amount: true } });
    expect(allocated._sum.amount?.toString()).toBe("4000");
  });

  it("a submission sent twice records one payment and one receipt", async () => {
    const c = await customer("Double Submit", "9876522008");
    const a = await doc(c, "1500");
    const b = await doc(c, "500");
    const allocs = [
      { documentId: a.id, amount: "1500" },
      { documentId: b.id, amount: "500" },
    ];
    const [r1, r2] = await Promise.all([collect(c, "2000", allocs, {}, "pos-collect-0001"), collect(c, "2000", allocs, {}, "pos-collect-0001")]);
    await flushNotifications();
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    expect(r1.body.data.id).toBe(r2.body.data.id);
    expect(await prisma.payment.count({ where: { customerId: c } })).toBe(1);
    expect(sentEmails).toHaveLength(1);
  });

  it("previous invoices only, with nothing on the current bill (e.g. the bill is a proforma)", async () => {
    const c = await customer("Old Dues Only", "9876522009");
    const old = await doc(c, "2500");
    await doc(c, "8000", { type: "PROFORMA" });
    const r = await collect(c, "1000", [{ documentId: old.id, amount: "1000" }]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await status(old.id)).status).toBe("PARTIALLY_PAID");
    expect((await openItems(c)).map((i) => i.balance)).toEqual(["1500"]);
  });

  it("a credit note lowers what can be collected", async () => {
    const c = await customer("Credited Customer", "9876522010");
    const inv = await doc(c, "3000");
    const full = (await owner.get(`/api/documents/${inv.id}`)).body.data;
    const cn = await owner.post(`/api/documents/${inv.id}/credit-note`).send({ date: "2026-12-09", reason: "One plant returned", lines: [{ itemId: full.groups[0].items[0].id, quantity: "1" }] });
    expect(cn.status, JSON.stringify(cn.body)).toBe(201);
    expect(await openItems(c)).toEqual([]);
    expect((await collect(c, "3000", [{ documentId: inv.id, amount: "3000" }])).status).toBe(400);
  });

  it("a failed receipt never undoes the payment", async () => {
    const c = await customer("Receipt Fails", "9876522011");
    const a = await doc(c, "700");
    emailFail = new Error("mailbox unavailable");
    const r = await collect(c, "700", [{ documentId: a.id, amount: "700" }]);
    await flushNotifications();
    expect(r.status).toBe(201);
    expect((await status(a.id)).status).toBe("PAID");
    expect(sentWa).toHaveLength(1);
  });
});

describe("previous outstanding printed on the bill", () => {
  const bill = (customerId: string, rate: string, previousDueIds: string[], type: "INVOICE" | "PROFORMA" = "INVOICE") =>
    owner.post("/api/documents").send({
      type,
      customerId,
      issueDate: "2026-12-10",
      status: "DRAFT",
      previousDueIds,
      groups: [{ name: "", items: [{ productId, name: "Pending test plant", quantity: "1", rate, taxRate: "0" }] }],
    });
  const html = async (id: string) => renderDocumentHtml(toRenderable(await getDocument(id)));

  it("lists the earlier invoices under the total, without changing the invoice's own total", async () => {
    const c = await customer("Printed Dues", "9876522013");
    const a = await doc(c, "5000");
    await owner.post(`/api/payments/documents/${a.id}`).send({ amount: "2000", method: "CASH", paidAt: "2026-12-08T12:00:00+05:30", notifyCustomer: false });
    const b = await doc(c, "4000");
    const r = await bill(c, "10000", [a.id, b.id]);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.grandTotal).toBe("10000");
    expect(r.body.data.previousDues.map((p: { dueDocumentId: string; balanceAtBill: string }) => [p.dueDocumentId, p.balanceAtBill])).toEqual([
      [a.id, "3000"],
      [b.id, "4000"],
    ]);
    const before = await html(r.body.data.id);
    expect(before).toContain("Previous outstanding");
    expect(before).toContain(a.number);
    expect(before).toContain("₹17,000"); // 10,000 + 3,000 + 4,000
    expect(before).not.toContain("Received against previous");

    // Collected together: the bill now shows what came in and what's left.
    const pay = await collect(c, "15000", [
      { documentId: r.body.data.id, amount: "10000" },
      { documentId: a.id, amount: "3000" },
      { documentId: b.id, amount: "2000" },
    ], { notifyCustomer: false });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    const after = await html(r.body.data.id);
    expect(after).toContain("Received against previous");
    expect(after).toContain("₹5,000");
    expect(after).toMatch(/Total due incl\. previous<\/td><td[^>]*>₹2,000/);
    // Saving the bill again keeps the collected invoices on it.
    const again = await owner.put(`/api/documents/${r.body.data.id}`).send({ type: "INVOICE", customerId: c, issueDate: "2026-12-10", previousDueIds: [a.id, b.id], groups: [{ name: "", items: [{ productId, name: "Pending test plant", quantity: "1", rate: "10000", taxRate: "0" }] }] });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data.previousDues).toHaveLength(2);
  });

  it("refuses another customer's invoice; a proforma carries its previous dues to the invoice", async () => {
    const c = await customer("Proforma Dues", "9876522014");
    const other = await customer("Someone Else", "9876522015");
    const theirs = await doc(other, "1000");
    expect((await bill(c, "500", [theirs.id])).status).toBe(400);
    const old = await doc(c, "1200");
    const pf = await bill(c, "800", [old.id], "PROFORMA");
    expect(pf.status, JSON.stringify(pf.body)).toBe(201);
    const inv = await owner.post(`/api/documents/${pf.body.data.id}/convert`).send({});
    expect(inv.status, JSON.stringify(inv.body)).toBeLessThan(300);
    expect(inv.body.data.previousDues.map((p: { dueDocumentId: string }) => p.dueDocumentId)).toEqual([old.id]);
  });
});

describe("outlet access", () => {
  let branch: string;
  let manager: Agent;

  beforeAll(async () => {
    const b = await owner.post("/api/outlets").send({ name: "Pending Test Branch", code: "PTB" });
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    branch = b.body.data.id;
    const role = await prisma.role.findUniqueOrThrow({ where: { key: "manager" } });
    const u = await owner.post("/api/users").send({ name: "PTB Manager", email: "ptb.manager@test.local", roleId: role.id, password: "ptb-manager-pass-1" });
    expect(u.status, JSON.stringify(u.body)).toBe(201);
    expect((await owner.post(`/api/outlets/${branch}/members`).send({ userId: u.body.data.id, role: "MANAGER" })).status).toBe(201);
    manager = request.agent(app) as unknown as Agent;
    expect((await manager.post("/api/auth/login").send({ email: "ptb.manager@test.local", password: "ptb-manager-pass-1" })).status).toBe(200);
  });

  afterAll(async () => {
    if (branch) await prisma.outlet.update({ where: { id: branch }, data: { isActive: false } });
  });

  it("the owner sees pending invoices of every outlet; a branch manager only their own and can't pay the others", async () => {
    const c = await customer("Two Shop Customer", "9876522012");
    const atMain = await doc(c, "1200", { outletId: mainOutlet });
    const atBranch = await doc(c, "800", { outletId: branch });
    expect((await openItems(c)).map((i) => i.id).sort()).toEqual([atMain.id, atBranch.id].sort());
    expect((await openItems(c, undefined, manager)).map((i) => i.id)).toEqual([atBranch.id]);

    const branchCash = await defaultAccountFor("CASH", branch);
    const refused = await manager.post("/api/payments").send({
      direction: "RECEIVED",
      customerId: c,
      accountId: branchCash,
      amount: "2000",
      method: "CASH",
      paidAt: "2026-12-09",
      keepAdvance: false,
      allocations: [
        { documentId: atBranch.id, amount: "800" },
        { documentId: atMain.id, amount: "1200" },
      ],
    });
    expect(refused.status).toBe(404);
    expect((await status(atMain.id)).status).toBe("SENT");
    expect((await status(atBranch.id)).status).toBe("SENT");

    // The owner collects both at the branch till: each invoice keeps its own outlet, the money is the branch's.
    const ok = await collect(c, "2000", [
      { documentId: atBranch.id, amount: "800" },
      { documentId: atMain.id, amount: "1200" },
    ], { outletId: branch, accountId: branchCash, method: "CASH" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data.outletId).toBe(branch);
    expect((await prisma.document.findUniqueOrThrow({ where: { id: atMain.id } })).outletId).toBe(mainOutlet);
  });
});
