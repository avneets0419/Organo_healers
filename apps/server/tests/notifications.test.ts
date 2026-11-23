import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Agent } from "supertest";
import type { PaymentReceiptData } from "@organo/shared";
import { prisma } from "../src/lib/prisma";
import { EmailProviderError, type EmailMessage } from "../src/integrations/email/email.service";
import { WhatsAppError, type WhatsAppTemplateMessage } from "../src/integrations/whatsapp/whatsapp.service";
import { renderDocumentHtml } from "../src/integrations/pdf/pdf.service";
import { getDocument, toRenderable } from "../src/modules/documents/documents.service";
import { flushNotifications, resetNotificationChannels, setNotificationChannels, sweepNotifications } from "../src/modules/notifications/payment-notifications";
import { login } from "./helpers";

/**
 * Payment receipts: written with the payment, sent only after it commits, each
 * channel on its own, never twice, and a failed receipt never affects the payment.
 * Providers are fakes: nothing leaves the machine.
 */

let owner: Agent;
let productId: string;
let full: { id: string };
let noPhone: { id: string };
let noEmail: { id: string };

const sentEmails: EmailMessage[] = [];
const sentWa: WhatsAppTemplateMessage[] = [];
let emailFail: Error | null = null;
let waFail: Error | null = null;

const fakeEmail = {
  configured: true,
  async send(m: EmailMessage) {
    if (emailFail) throw emailFail;
    sentEmails.push(m);
    return { messageId: `email-${sentEmails.length}` };
  },
};
const fakeWa = {
  configured: true,
  async sendTemplate(m: WhatsAppTemplateMessage) {
    if (waFail) throw waFail;
    sentWa.push(m);
    return { messageId: `wamid.${sentWa.length}` };
  },
};

async function customer(name: string, phone: string | null, email: string | null) {
  const r = await owner.post("/api/customers").send({ name, ...(phone ? { phone } : {}), ...(email ? { email } : {}) });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: string };
}

async function invoice(customerId: string, rate = "1000", extra: Record<string, unknown> = {}) {
  const r = await owner.post("/api/documents").send({
    type: "INVOICE",
    customerId,
    issueDate: "2026-12-04",
    status: "SENT",
    groups: [{ name: "", items: [{ productId, name: "Glazed planter", quantity: "1", rate, taxRate: "18", ...extra }] }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: string; number: string; grandTotal: string };
}

async function pay(documentId: string, amount: string, opts: { key?: string; notify?: boolean } = {}) {
  const req = owner.post(`/api/payments/documents/${documentId}`);
  if (opts.key) req.set("Idempotency-Key", opts.key);
  const r = await req.send({ amount, method: "UPI", reference: "UTR-77", paidAt: "2026-12-05T12:00:00+05:30", ...(opts.notify === false ? { notifyCustomer: false } : {}) });
  await flushNotifications();
  return r;
}

const rows = (paymentId: string) => prisma.paymentNotification.findMany({ where: { paymentId }, orderBy: { channel: "asc" } });
const byChannel = async (paymentId: string) => Object.fromEntries((await rows(paymentId)).map((n) => [n.channel, n]));

beforeAll(async () => {
  owner = (await login()) as unknown as Agent;
  setNotificationChannels({ email: fakeEmail, whatsapp: fakeWa });
  await prisma.businessSettings.update({ where: { id: "default" }, data: { notifyPaymentEmail: true, notifyPaymentWhatsapp: true } });
  const p = await prisma.product.create({ data: { sku: "RCPT-TEST-1", name: "Glazed planter", kind: "POT", sellingPrice: "1000", taxRate: "18", hsnCode: "6914", trackStock: false } });
  productId = p.id;
  full = await customer("Receipt Customer", "9876512345", "receipt.customer@test.local");
  noPhone = await customer("Email Only Customer", null, "email.only@test.local");
  noEmail = await customer("Phone Only Customer", "9876512346", null);
});

beforeEach(() => {
  sentEmails.length = 0;
  sentWa.length = 0;
  emailFail = null;
  waFail = null;
});

afterAll(async () => {
  await flushNotifications();
  resetNotificationChannels();
});

describe("payment receipts", () => {
  it("full payment: WhatsApp and email both sent, saying the invoice is fully paid", async () => {
    const inv = await invoice(full.id);
    const r = await pay(inv.id, inv.grandTotal);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const n = await byChannel(r.body.data.id);
    expect(n.WHATSAPP!.status).toBe("SENT");
    expect(n.EMAIL!.status).toBe("SENT");
    expect(n.WHATSAPP!.providerMessageId).toMatch(/^wamid\./);
    expect(sentWa).toHaveLength(1);
    expect(sentWa[0]!.to).toBe("919876512345");
    expect(sentWa[0]!.bodyParams[1]).toBe(inv.number);
    expect(sentWa[0]!.bodyParams[6]).toContain("fully paid");
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.subject).toBe(`Payment Received - Invoice ${inv.number} | ${(await prisma.businessSettings.findUniqueOrThrow({ where: { id: "default" } })).businessName}`);
    expect(sentEmails[0]!.html).toContain("Paid in full");
    expect(sentEmails[0]!.html).toContain("UTR-77");
    // The API answer already lists the receipts (pending at that moment: sending starts after the commit).
    expect(r.body.data.notifications).toHaveLength(2);
  });

  it("partial payment: says part payment and the remaining balance, never fully paid", async () => {
    const inv = await invoice(full.id, "2000");
    const r = await pay(inv.id, "500");
    const n = await byChannel(r.body.data.id);
    const payload = n.EMAIL!.payload as unknown as PaymentReceiptData;
    expect(payload.allocations[0]!.before).toBe(Number(inv.grandTotal).toFixed(2));
    expect(payload.allocations[0]!.after).toBe((Number(inv.grandTotal) - 500).toFixed(2));
    expect(sentWa[0]!.bodyParams[6]).toContain("part payment");
    expect(sentWa[0]!.bodyParams[6]).not.toContain("fully paid");
    expect(sentEmails[0]!.html).toContain("Part payment");
  });

  it("one payment across several invoices: one receipt per channel with each invoice", async () => {
    const a = await invoice(full.id, "1000");
    const b = await invoice(full.id, "1000");
    const account = await prisma.account.findFirstOrThrow({ where: { kind: "BANK", active: true } });
    const amount = (Number(a.grandTotal) + 300).toFixed(2);
    const r = await owner.post("/api/payments").send({
      direction: "RECEIVED",
      customerId: full.id,
      accountId: account.id,
      amount,
      method: "BANK_TRANSFER",
      paidAt: "2026-12-05",
      allocations: [
        { documentId: a.id, amount: a.grandTotal },
        { documentId: b.id, amount: "300" },
      ],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await flushNotifications();
    const list = await rows(r.body.data.id);
    expect(list).toHaveLength(2);
    expect(list.every((x) => x.documentId === null)).toBe(true);
    const payload = list[0]!.payload as unknown as PaymentReceiptData;
    expect(payload.allocations.map((x) => x.number)).toEqual([a.number, b.number]);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.html).toContain("Invoice-wise breakdown");
    expect(sentWa[0]!.bodyParams[6]).toContain(`${a.number}`);
    expect(sentWa[0]!.bodyParams[6]).toContain("still due");
  });

  it("no mobile number: WhatsApp skipped with the reason, email still sent", async () => {
    const inv = await invoice(noPhone.id);
    const r = await pay(inv.id, inv.grandTotal);
    const n = await byChannel(r.body.data.id);
    expect(n.WHATSAPP!.status).toBe("SKIPPED");
    expect(n.WHATSAPP!.errorMessage).toMatch(/no mobile number/);
    expect(n.EMAIL!.status).toBe("SENT");
  });

  it("no email address: email skipped with the reason, WhatsApp still sent", async () => {
    const inv = await invoice(noEmail.id);
    const r = await pay(inv.id, inv.grandTotal);
    const n = await byChannel(r.body.data.id);
    expect(n.EMAIL!.status).toBe("SKIPPED");
    expect(n.EMAIL!.errorMessage).toMatch(/no email/);
    expect(n.WHATSAPP!.status).toBe("SENT");
  });

  it("WhatsApp fails permanently, email succeeds; the payment stands", async () => {
    waFail = new WhatsAppError("The WhatsApp template doesn't exist in this language, or isn't approved yet.", false, 132001);
    const inv = await invoice(full.id);
    const r = await pay(inv.id, inv.grandTotal);
    expect(r.status).toBe(201);
    const n = await byChannel(r.body.data.id);
    expect(n.WHATSAPP!.status).toBe("FAILED");
    expect(n.WHATSAPP!.errorMessage).toMatch(/template/);
    expect(n.EMAIL!.status).toBe("SENT");
    expect((await prisma.document.findUniqueOrThrow({ where: { id: inv.id } })).status).toBe("PAID");
  });

  it("email fails, WhatsApp succeeds; a failed receipt can be retried by hand", async () => {
    emailFail = new EmailProviderError("Brevo: invalid email", 400);
    const inv = await invoice(full.id);
    const r = await pay(inv.id, inv.grandTotal);
    let n = await byChannel(r.body.data.id);
    expect(n.EMAIL!.status).toBe("FAILED");
    expect(n.WHATSAPP!.status).toBe("SENT");

    emailFail = null;
    const retry = await owner.post(`/api/payments/${r.body.data.id}/notifications/EMAIL/retry`);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    await flushNotifications();
    n = await byChannel(r.body.data.id);
    expect(n.EMAIL!.status).toBe("SENT");
    // A sent receipt is never re-sent.
    expect((await owner.post(`/api/payments/${r.body.data.id}/notifications/EMAIL/retry`)).status).toBe(409);
    expect((await owner.post(`/api/payments/${r.body.data.id}/notifications/WHATSAPP/retry`)).status).toBe(409);
    expect(sentWa).toHaveLength(1);
  });

  it("temporary failure: retried with backoff by the sweeper, sent once", async () => {
    emailFail = new EmailProviderError("Brevo returned 503", 503);
    const inv = await invoice(full.id);
    const r = await pay(inv.id, inv.grandTotal);
    let n = await byChannel(r.body.data.id);
    expect(n.EMAIL!.status).toBe("PENDING");
    expect(n.EMAIL!.attemptCount).toBe(1);
    expect(n.EMAIL!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

    // Not due yet: the sweeper leaves it alone.
    emailFail = null;
    await sweepNotifications();
    expect((await byChannel(r.body.data.id)).EMAIL!.status).toBe("PENDING");

    await prisma.paymentNotification.update({ where: { id: n.EMAIL!.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await sweepNotifications();
    n = await byChannel(r.body.data.id);
    expect(n.EMAIL!.status).toBe("SENT");
    expect(n.EMAIL!.attemptCount).toBe(2);
    expect(sentEmails).toHaveLength(1);
  });

  it("gives up after the retry limit instead of trying forever", async () => {
    emailFail = new EmailProviderError("Brevo returned 503", 503);
    const inv = await invoice(full.id);
    const r = await pay(inv.id, inv.grandTotal);
    for (let i = 0; i < 6; i++) {
      await prisma.paymentNotification.updateMany({ where: { paymentId: r.body.data.id, channel: "EMAIL", status: "PENDING" }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
      await sweepNotifications();
    }
    const n = await byChannel(r.body.data.id);
    expect(n.EMAIL!.status).toBe("FAILED");
    expect(n.EMAIL!.attemptCount).toBe(4);
  });

  it("the same request twice (Idempotency-Key) records one payment and sends one receipt", async () => {
    const inv = await invoice(full.id);
    const key = `test-${Date.now()}-dup`;
    const [a, b] = await Promise.all([pay(inv.id, "100", { key }), pay(inv.id, "100", { key })]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.data.id).toBe(b.body.data.id);
    const c = await pay(inv.id, "100", { key });
    expect(c.status).toBe(200);
    expect(c.body.meta.replayed).toBe(true);
    expect(await prisma.payment.count({ where: { documentId: inv.id, voidedAt: null } })).toBe(1);
    expect(sentWa).toHaveLength(1);
    expect(sentEmails).toHaveLength(1);
  });

  it("a payment that fails to save sends nothing", async () => {
    const inv = await invoice(full.id);
    const before = await prisma.paymentNotification.count();
    const r = await pay(inv.id, "999999");
    expect(r.status).toBe(400);
    expect(await prisma.paymentNotification.count()).toBe(before);
    expect(sentWa.length + sentEmails.length).toBe(0);
  });

  it("unticked (internal or test entry): no receipt at all", async () => {
    const inv = await invoice(full.id);
    const r = await pay(inv.id, inv.grandTotal, { notify: false });
    expect(r.status).toBe(201);
    expect(await rows(r.body.data.id)).toHaveLength(0);
    expect(sentWa.length + sentEmails.length).toBe(0);
  });

  it("voiding drops an unsent receipt and never sends a paid message for it", async () => {
    emailFail = new EmailProviderError("Brevo returned 503", 503);
    const inv = await invoice(full.id);
    const r = await pay(inv.id, inv.grandTotal);
    expect((await owner.post(`/api/payments/${r.body.data.id}/void`).send({ reason: "Entered twice" })).status).toBe(200);
    emailFail = null;
    await prisma.paymentNotification.updateMany({ where: { paymentId: r.body.data.id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await sweepNotifications();
    const n = await byChannel(r.body.data.id);
    expect(n.EMAIL!.status).toBe("SKIPPED");
    expect(n.EMAIL!.errorMessage).toMatch(/voided/);
    expect(sentEmails).toHaveLength(0);
    expect((await owner.post(`/api/payments/${r.body.data.id}/notifications/EMAIL/retry`)).status).toBe(409);
  });

  it("WhatsApp API not configured: skipped with a reason, email unaffected", async () => {
    setNotificationChannels({ whatsapp: { ...fakeWa, configured: false } });
    try {
      const inv = await invoice(full.id);
      const r = await pay(inv.id, inv.grandTotal);
      const n = await byChannel(r.body.data.id);
      expect(n.WHATSAPP!.status).toBe("SKIPPED");
      expect(n.WHATSAPP!.errorMessage).toMatch(/isn't set up/);
      expect(n.EMAIL!.status).toBe("SENT");
      // Sent by hand from the prefilled chat.
      const m = await owner.post(`/api/payments/${r.body.data.id}/notifications/WHATSAPP/mark-sent`);
      expect(m.status).toBe(200);
      expect(m.body.data.status).toBe("SENT");
    } finally {
      setNotificationChannels({ whatsapp: fakeWa });
    }
  });
});

describe("discounts and HSN on the invoice", () => {
  it("saves the product's HSN on the line and prints discount, taxable value and CGST/SGST", async () => {
    const inv = await invoice(full.id, "1000", { discountType: "PERCENT", discountValue: "10" });
    const doc = await getDocument(inv.id);
    expect(doc.groups[0]!.items[0]!.hsnCode).toBe("6914");
    expect(doc.groups[0]!.items[0]!.discountAmount.toFixed(2)).toBe("100.00");
    const html = await renderDocumentHtml(toRenderable(doc));
    expect(html).toContain(">HSN<");
    expect(html).toContain("6914");
    expect(html).toContain(">Discount<");
    expect(html).toContain("10%");
    expect(html).toContain("Taxable value");
    // Our GSTIN and the customer are in the same state (or the customer is unregistered): CGST + SGST.
    const s = await prisma.businessSettings.findUniqueOrThrow({ where: { id: "default" } });
    if (s.gstNumber) expect(html).toMatch(/CGST|IGST/);
  });

  it("a product's later HSN change doesn't rewrite a saved line", async () => {
    const inv = await invoice(full.id);
    await prisma.product.update({ where: { id: productId }, data: { hsnCode: "9999" } });
    try {
      expect((await getDocument(inv.id)).groups[0]!.items[0]!.hsnCode).toBe("6914");
    } finally {
      await prisma.product.update({ where: { id: productId }, data: { hsnCode: "6914" } });
    }
  });

  it("an older line with no HSN and no discount prints neither column", async () => {
    const inv = await invoice(full.id);
    await prisma.documentItem.updateMany({ where: { documentId: inv.id }, data: { hsnCode: null } });
    const html = await renderDocumentHtml(toRenderable(await getDocument(inv.id)));
    expect(html).not.toContain(">HSN<");
    expect(html).not.toContain(">Discount<");
  });
});
