import type { MessageChannel, PaymentNotification, Prisma } from "@prisma/client";
import { dec, toWhatsAppNumber, receiptSubject, receiptTemplateParams, receiptText, type PaymentReceiptData } from "@organo/shared";
import { env } from "../../config/env";
import { emailService } from "../../integrations/email/brevo.service";
import { EmailProviderError, type EmailService } from "../../integrations/email/email.service";
import { whatsappService, WhatsAppError, type WhatsAppService } from "../../integrations/whatsapp/whatsapp.service";
import { logActivity } from "../../lib/activity";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { logger } from "../../lib/logger";
import { prisma, type Tx } from "../../lib/prisma";
import { buildReceiptEmail } from "./receipt-email";

/**
 * Payment receipts (WhatsApp + email) as an outbox:
 *
 * 1. `queuePaymentReceipt` runs INSIDE the payment's transaction and writes one
 *    row per channel with the receipt frozen (balances before/after). If the
 *    payment rolls back, so do the rows: nothing is ever sent for a payment
 *    that wasn't saved.
 * 2. After the commit the route calls `dispatchPaymentReceipt`, which sends each
 *    channel independently. A failure on one never stops the other, and never
 *    touches the payment.
 * 3. Temporary failures are retried with backoff by `sweepNotifications` (every
 *    minute); permanent ones stop at FAILED. People can retry from the payment page.
 *
 * Duplicates: one row per (payment, channel) by unique key, and each attempt
 * first claims the row (PENDING -> SENDING) so two workers can't both send it.
 */

export const RECEIPT_TEMPLATE = "payment_receipt";
const MAX_AUTO_ATTEMPTS = 4;
/** Wait before attempt n+1 (after attempt n failed temporarily). */
const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000];
/** An attempt still SENDING after this long was interrupted (restart); its outcome is unknown. */
const STUCK_MS = 5 * 60_000;

// Providers are swappable so tests can simulate failures without calling anyone.
let channels: { email: Pick<EmailService, "configured" | "send">; whatsapp: Pick<WhatsAppService, "configured" | "sendTemplate"> } = {
  email: emailService,
  whatsapp: whatsappService,
};
export function setNotificationChannels(next: Partial<typeof channels>) {
  channels = { ...channels, ...next };
}
export function resetNotificationChannels() {
  channels = { email: emailService, whatsapp: whatsappService };
}

/** Customer's WhatsApp number and email: their own, else their primary contact's. */
async function recipients(db: Tx | typeof prisma, customerId: string) {
  const c = await db.customer.findUniqueOrThrow({
    where: { id: customerId },
    select: { phone: true, email: true, contacts: { orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], select: { phone: true, email: true } } },
  });
  return {
    phone: c.phone || c.contacts.find((x) => x.phone)?.phone || null,
    email: c.email || c.contacts.find((x) => x.email)?.email || null,
  };
}

type Decision = { status: "PENDING" | "SKIPPED"; recipient: string | null; errorMessage: string | null };

function decide(channel: MessageChannel, enabled: boolean, recipient: string | null): Decision {
  const isWa = channel === "WHATSAPP";
  if (!enabled) return { status: "SKIPPED", recipient, errorMessage: `${isWa ? "WhatsApp" : "Email"} receipts are turned off in Settings › Payment` };
  if (!recipient) return { status: "SKIPPED", recipient: null, errorMessage: isWa ? "The customer has no mobile number" : "The customer has no email address" };
  if (isWa && !toWhatsAppNumber(recipient)) return { status: "SKIPPED", recipient, errorMessage: "The customer's mobile number isn't a valid WhatsApp number" };
  if (isWa && !channels.whatsapp.configured) return { status: "SKIPPED", recipient, errorMessage: "WhatsApp API isn't set up; send the receipt from the chat button" };
  if (!isWa && !channels.email.configured) return { status: "SKIPPED", recipient, errorMessage: "Email isn't configured on the server" };
  return { status: "PENDING", recipient, errorMessage: null };
}

/**
 * Called inside recordMoney's transaction, after the invoice balances have been
 * refreshed, so "before" and "after" are exact.
 */
/** What the customer still owes on all their issued invoices (all outlets: it's their whole account). */
async function customerOutstanding(tx: Tx, customerId: string): Promise<string> {
  const r = await tx.document.aggregate({
    where: {
      customerId,
      type: { in: ["INVOICE", "DEBIT_NOTE"] },
      OR: [{ status: { notIn: ["DRAFT", "CANCELLED"] } }, { status: "DRAFT", finalizedAt: { not: null } }],
      balanceDue: { gt: 0 },
    },
    _sum: { balanceDue: true },
  });
  return (r._sum.balanceDue ?? 0).toString() === "0" ? "0.00" : r._sum.balanceDue!.toFixed(2);
}

export async function queuePaymentReceipt(tx: Tx, paymentId: string) {
  const p = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    include: {
      customer: { select: { id: true, name: true } },
      allocations: { where: { documentId: { not: null } }, include: { document: { select: { id: true, number: true, grandTotal: true, balanceDue: true, publicToken: true } } } },
    },
  });
  if (p.direction !== "RECEIVED" || !p.customer) return;
  const settings = await tx.businessSettings.findUnique({ where: { id: "default" }, select: { businessName: true, notifyPaymentEmail: true, notifyPaymentWhatsapp: true } });

  // Several allocations to one invoice (rare) are reported as one line.
  const byDoc = new Map<string, PaymentReceiptData["allocations"][number]>();
  for (const a of p.allocations) {
    const d = a.document!;
    const cur = byDoc.get(d.id);
    const amount = dec(a.amount.toString()).plus(cur?.amount ?? 0);
    const after = dec(d.balanceDue.toString());
    byDoc.set(d.id, { documentId: d.id, number: d.number, total: d.grandTotal.toFixed(2), amount: amount.toFixed(2), after: after.toFixed(2), before: after.plus(amount).toFixed(2) });
  }
  const allocations = [...byDoc.values()];
  const allocated = p.allocations.reduce((s, a) => s.plus(dec(a.amount.toString())), dec(0));
  const only = allocations.length === 1 ? p.allocations[0]!.document! : null;
  const payload: PaymentReceiptData = {
    businessName: settings?.businessName ?? "Organo Healers",
    customerName: p.customer.name,
    paymentNumber: p.number,
    amount: p.amount.toFixed(2),
    method: p.method,
    paidAt: p.paidAt.toISOString(),
    reference: p.reference,
    allocations,
    advance: dec(p.amount.toString()).minus(allocated).toFixed(2),
    link: only ? `${env.APP_URL}/i/${only.publicToken}` : null,
    customerOutstanding: await customerOutstanding(tx, p.customer.id),
  };

  const to = await recipients(tx, p.customer.id);
  const rows: Prisma.PaymentNotificationCreateManyInput[] = (
    [
      ["WHATSAPP", settings?.notifyPaymentWhatsapp ?? true, to.phone],
      ["EMAIL", settings?.notifyPaymentEmail ?? true, to.email],
    ] as const
  ).map(([channel, enabled, recipient]) => {
    const d = decide(channel, enabled, recipient);
    return {
      paymentId,
      documentId: only?.id ?? null,
      customerId: p.customer!.id,
      channel,
      recipient: d.recipient,
      templateName: channel === "WHATSAPP" ? env.WHATSAPP_PAYMENT_TEMPLATE : RECEIPT_TEMPLATE,
      status: d.status,
      errorMessage: d.errorMessage,
      payload: payload as unknown as Prisma.InputJsonValue,
      nextAttemptAt: d.status === "PENDING" ? new Date() : null,
    };
  });
  await tx.paymentNotification.createMany({ data: rows, skipDuplicates: true });
}

// ─── Sending ─────────────────────────────────────────────────────────────────

const inFlight = new Set<Promise<unknown>>();
function track<T>(p: Promise<T>): Promise<T> {
  inFlight.add(p);
  void p.finally(() => inFlight.delete(p)).catch(() => undefined);
  return p;
}
/** Waits for every send started so far (tests, graceful shutdown). */
export async function flushNotifications() {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

/** Start sending a payment's receipts. Call only after the payment's transaction committed. Never throws. */
export function dispatchPaymentReceipt(paymentId: string): Promise<void> {
  return track(
    (async () => {
      const due = await prisma.paymentNotification.findMany({ where: { paymentId, status: "PENDING", nextAttemptAt: { lte: new Date() } }, select: { id: true } });
      await Promise.allSettled(due.map((n) => attempt(n.id)));
    })().catch((err) => logger.error({ err, paymentId }, "payment receipt dispatch failed")),
  );
}

async function send(n: PaymentNotification): Promise<string | null> {
  const r = n.payload as unknown as PaymentReceiptData;
  if (n.channel === "WHATSAPP") {
    const res = await channels.whatsapp.sendTemplate({ to: toWhatsAppNumber(n.recipient) ?? n.recipient!, template: n.templateName, language: env.WHATSAPP_TEMPLATE_LANGUAGE, bodyParams: receiptTemplateParams(r) });
    return res.messageId;
  }
  const settings = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { logoUrl: true, emailSenderName: true, emailReplyTo: true, email: true, phone: true, gstNumber: true } });
  const logoUrl = settings?.logoUrl?.startsWith("/") ? `${env.APP_URL}${settings.logoUrl}` : settings?.logoUrl;
  const msg = buildReceiptEmail(r, { to: n.recipient!, logoUrl, replyTo: settings?.emailReplyTo ?? settings?.email, footer: [r.businessName, settings?.phone, settings?.gstNumber ? `GSTIN ${settings.gstNumber}` : null] });
  const res = await channels.email.send(msg, settings?.emailSenderName ?? r.businessName);
  return res.messageId;
}

function classify(err: unknown): { temporary: boolean; message: string } {
  if (err instanceof WhatsAppError) return { temporary: err.temporary, message: err.message };
  if (err instanceof EmailProviderError) return { temporary: !err.status || err.status >= 500 || err.status === 429, message: err.message };
  // fetch threw (network, timeout): the provider may be briefly unreachable.
  return { temporary: true, message: "Couldn't reach the provider; will retry." };
}

/** One attempt. Claims the row first, so a row is never sent twice at once. */
async function attempt(id: string): Promise<void> {
  const now = new Date();
  const claimed = await prisma.paymentNotification.updateMany({ where: { id, status: "PENDING", payment: { voidedAt: null } }, data: { status: "SENDING", attemptCount: { increment: 1 }, lastAttemptAt: now } });
  if (claimed.count === 0) return;
  const n = await prisma.paymentNotification.findUniqueOrThrow({ where: { id } });
  try {
    const messageId = await send(n);
    const r = n.payload as unknown as PaymentReceiptData;
    await prisma.$transaction(async (tx) => {
      await tx.paymentNotification.update({ where: { id }, data: { status: "SENT", sentAt: new Date(), providerMessageId: messageId, errorMessage: null, nextAttemptAt: null } });
      await tx.messageLog.create({
        data: {
          channel: n.channel,
          status: "SENT",
          to: n.recipient!,
          subject: n.channel === "EMAIL" ? receiptSubject(r) : null,
          body: receiptText(r),
          providerMessageId: messageId,
          documentId: n.documentId,
          customerId: n.customerId,
        },
      });
      await logActivity(tx, {
        type: n.channel === "EMAIL" ? "EMAIL_SENT" : "WHATSAPP_SENT",
        description: `Payment receipt${r.paymentNumber ? ` ${r.paymentNumber}` : ""} sent by ${n.channel === "EMAIL" ? "email" : "WhatsApp"} to ${n.recipient}`,
        customerId: n.customerId,
        documentId: n.documentId,
        entityType: "payment",
        entityId: n.paymentId,
        metadata: { notificationId: id, messageId },
        touchCustomer: false,
      });
    });
    logger.info({ notificationId: id, channel: n.channel, paymentId: n.paymentId }, "payment receipt sent");
  } catch (err) {
    const { temporary, message } = classify(err);
    const retry = temporary && n.attemptCount < MAX_AUTO_ATTEMPTS;
    await prisma.paymentNotification.update({
      where: { id },
      data: retry
        ? { status: "PENDING", errorMessage: message, nextAttemptAt: new Date(Date.now() + BACKOFF_MS[Math.min(n.attemptCount - 1, BACKOFF_MS.length - 1)]!) }
        : { status: "FAILED", errorMessage: message, nextAttemptAt: null },
    });
    logger.warn({ notificationId: id, channel: n.channel, paymentId: n.paymentId, attempt: n.attemptCount, temporary, reason: message }, retry ? "payment receipt will retry" : "payment receipt failed");
  }
}

/** Periodic: send due retries; give up on attempts interrupted by a restart. */
export async function sweepNotifications(): Promise<void> {
  await prisma.paymentNotification.updateMany({
    where: { status: "SENDING", lastAttemptAt: { lt: new Date(Date.now() - STUCK_MS) } },
    // We can't know whether the provider got it: re-sending blindly could duplicate it.
    data: { status: "FAILED", errorMessage: "Interrupted while sending; it may or may not have gone out. Check with the customer before retrying." },
  });
  const due = await prisma.paymentNotification.findMany({ where: { status: "PENDING", nextAttemptAt: { lte: new Date() } }, select: { id: true }, take: 50, orderBy: { nextAttemptAt: "asc" } });
  await track(Promise.allSettled(due.map((n) => attempt(n.id))));
}

export function startNotificationSweeper() {
  const run = () => void sweepNotifications().catch((err) => logger.warn({ err }, "notification sweep failed"));
  run();
  return setInterval(run, 60_000).unref();
}

// ─── People's actions ────────────────────────────────────────────────────────

export const notificationSelect = {
  id: true,
  channel: true,
  recipient: true,
  status: true,
  errorMessage: true,
  attemptCount: true,
  nextAttemptAt: true,
  sentAt: true,
  templateName: true,
  updatedAt: true,
} satisfies Prisma.PaymentNotificationSelect;

export function listForPayment(paymentId: string) {
  return prisma.paymentNotification.findMany({ where: { paymentId }, select: { ...notificationSelect, payload: true }, orderBy: { channel: "asc" } });
}

/**
 * Try again after a failure or a skip (e.g. the customer's email was added since).
 * Recipient and configuration are re-checked; a SENT receipt is never re-sent.
 */
export async function retryNotification(paymentId: string, channel: MessageChannel, userId?: string | null) {
  const n = await prisma.paymentNotification.findUnique({ where: { paymentId_channel: { paymentId, channel } }, include: { payment: { select: { voidedAt: true } } } });
  if (!n) throw ApiError.notFound("Receipt");
  if (n.payment.voidedAt) throw ApiError.conflict("This payment was voided; its receipt can't be sent");
  if (n.status === "SENT") throw ApiError.conflict("This receipt was already sent");
  if (n.status === "PENDING" || n.status === "SENDING") throw ApiError.conflict("This receipt is already being sent");
  const settings = await prisma.businessSettings.findUnique({ where: { id: "default" }, select: { notifyPaymentEmail: true, notifyPaymentWhatsapp: true } });
  const to = await recipients(prisma, n.customerId);
  const d = decide(channel, channel === "WHATSAPP" ? (settings?.notifyPaymentWhatsapp ?? true) : (settings?.notifyPaymentEmail ?? true), channel === "WHATSAPP" ? to.phone : to.email);
  if (d.status === "SKIPPED") throw ApiError.badRequest(d.errorMessage ?? "Can't send this receipt");
  // Only a FAILED/SKIPPED row moves back to PENDING, so two retries can't both queue it.
  const moved = await prisma.paymentNotification.updateMany({
    where: { id: n.id, status: { in: ["FAILED", "SKIPPED"] } },
    data: { status: "PENDING", recipient: d.recipient, errorMessage: null, attemptCount: 0, nextAttemptAt: new Date() },
  });
  if (moved.count === 0) throw ApiError.conflict("This receipt is already being sent");
  await audit(prisma, { action: "notification.retried", entityType: "payment", entityId: paymentId, after: { channel, recipient: d.recipient }, userId });
  await dispatchPaymentReceipt(paymentId);
  return prisma.paymentNotification.findUniqueOrThrow({ where: { id: n.id }, select: notificationSelect });
}

/** The person sent the receipt themselves from a WhatsApp chat (no API configured). */
export async function markSentManually(paymentId: string, channel: MessageChannel, userId?: string | null) {
  const n = await prisma.paymentNotification.findUnique({ where: { paymentId_channel: { paymentId, channel } } });
  if (!n) throw ApiError.notFound("Receipt");
  if (n.status === "SENT") return prisma.paymentNotification.findUniqueOrThrow({ where: { id: n.id }, select: notificationSelect });
  if (n.status === "PENDING" || n.status === "SENDING") throw ApiError.conflict("This receipt is being sent automatically");
  const to = await recipients(prisma, n.customerId);
  const r = n.payload as unknown as PaymentReceiptData;
  return prisma.$transaction(async (tx) => {
    const out = await tx.paymentNotification.update({
      where: { id: n.id },
      data: { status: "SENT", sentAt: new Date(), recipient: n.recipient ?? (channel === "WHATSAPP" ? to.phone : to.email), templateName: "manual", errorMessage: "Sent manually from the chat", nextAttemptAt: null },
      select: notificationSelect,
    });
    await logActivity(tx, {
      type: channel === "WHATSAPP" ? "WHATSAPP_SENT" : "EMAIL_SENT",
      description: `Payment receipt${r.paymentNumber ? ` ${r.paymentNumber}` : ""} sent manually on ${channel === "WHATSAPP" ? "WhatsApp" : "email"}`,
      customerId: n.customerId,
      documentId: n.documentId,
      entityType: "payment",
      entityId: paymentId,
      metadata: { confirmedByUser: true },
      userId,
      touchCustomer: false,
    });
    await audit(tx, { action: "notification.marked_sent", entityType: "payment", entityId: paymentId, after: { channel }, userId });
    return out;
  });
}
