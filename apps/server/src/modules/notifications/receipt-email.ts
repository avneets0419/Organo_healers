import { dec, formatDisplayDate, formatINR, PAYMENT_METHOD_LABEL, receiptAccountOutstanding, receiptKind, receiptRemaining, receiptStatusLine, receiptSubject, receiptText, type PaymentReceiptData } from "@organo/shared";
import type { EmailMessage } from "../../integrations/email/email.service";

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const row = (label: string, value: string, strong = false) =>
  `<tr><td style="padding:7px 0;font-size:14px;color:#5f6b5c;border-bottom:1px solid #eef1ea">${esc(label)}</td><td align="right" style="padding:7px 0;font-size:14px;color:#1c2419;border-bottom:1px solid #eef1ea;${strong ? "font-weight:700" : ""}">${esc(value)}</td></tr>`;

/**
 * Payment receipt email. Same table-and-inline-style approach as the invoice
 * email (works in Gmail, Outlook and Apple Mail), single column so it reads on a phone.
 */
export function buildReceiptEmail(
  r: PaymentReceiptData,
  opts: { to: string; logoUrl?: string | null; replyTo?: string | null; footer?: Array<string | null | undefined> },
): EmailMessage {
  const kind = receiptKind(r);
  const badge =
    kind === "FULL"
      ? { text: "Paid in full", bg: "#e6f2dc", fg: "#33521f" }
      : kind === "PARTIAL"
        ? { text: "Part payment", bg: "#fff4dc", fg: "#7a5300" }
        : kind === "ADVANCE"
          ? { text: "Advance received", bg: "#e8eef9", fg: "#24467a" }
          : { text: "Payment received", bg: "#e6f2dc", fg: "#33521f" };

  const details = [
    ...(r.allocations.length ? [row(r.allocations.length > 1 ? "Invoices" : "Invoice", r.allocations.map((a) => a.number).join(", "))] : []),
    row("Amount received", formatINR(r.amount), true),
    row("Payment mode", PAYMENT_METHOD_LABEL[r.method]),
    row("Payment date", formatDisplayDate(r.paidAt)),
    ...(r.reference ? [row("Transaction / reference ID", r.reference)] : []),
    ...(r.paymentNumber ? [row("Receipt no.", r.paymentNumber)] : []),
    ...(r.allocations.length === 1 ? [row("Outstanding before", formatINR(r.allocations[0]!.before))] : []),
    ...(r.allocations.length ? [row(r.allocations.length > 1 ? "Remaining on these invoices" : "Remaining balance", formatINR(receiptRemaining(r)), true)] : []),
    ...(receiptAccountOutstanding(r) ? [row("Total outstanding on your account", formatINR(receiptAccountOutstanding(r)!))] : []),
    ...(dec(r.advance).gt(0) && r.allocations.length ? [row("Kept as advance", formatINR(r.advance))] : []),
  ].join("");

  const breakdown =
    r.allocations.length > 1
      ? `<tr><td style="padding:4px 28px 8px"><div style="font-size:13px;font-weight:600;color:#1c2419;margin:6px 0">Invoice-wise breakdown</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px">
<tr><td style="padding:6px 0;color:#8b9588">Invoice</td><td align="right" style="padding:6px 0;color:#8b9588">Paid now</td><td align="right" style="padding:6px 0;color:#8b9588">Still due</td></tr>
${r.allocations
  .map(
    (a) =>
      `<tr><td style="padding:6px 0;border-top:1px solid #eef1ea">${esc(a.number)}</td><td align="right" style="padding:6px 0;border-top:1px solid #eef1ea">${esc(formatINR(a.amount))}</td><td align="right" style="padding:6px 0;border-top:1px solid #eef1ea">${dec(a.after).lte(0) ? "Paid in full" : esc(formatINR(a.after))}</td></tr>`,
  )
  .join("")}
</table></td></tr>`
      : "";

  const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f4f7f1;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1c2419">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7f1;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border:1px solid #e3e8df;border-radius:12px">
<tr><td style="padding:24px 28px 8px">${
    opts.logoUrl
      ? `<img src="${esc(opts.logoUrl)}" alt="${esc(r.businessName)}" height="40" style="display:block;height:40px;width:auto;border:0">`
      : `<div style="font-size:18px;font-weight:700;color:#33521f">${esc(r.businessName)}</div>`
  }</td></tr>
<tr><td style="padding:14px 28px 0"><span style="display:inline-block;background:${badge.bg};color:${badge.fg};font-size:12px;font-weight:600;padding:4px 10px;border-radius:999px">${badge.text}</span></td></tr>
<tr><td style="padding:12px 28px 4px;font-size:15px;line-height:1.55">
<p style="margin:0 0 10px">Hello ${esc(r.customerName)},</p>
<p style="margin:0 0 10px">We have successfully received your payment of <strong>${esc(formatINR(r.amount))}</strong>. Thank you!</p>
</td></tr>
<tr><td style="padding:4px 28px 8px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${details}</table></td></tr>
${breakdown}
<tr><td style="padding:8px 28px 4px"><p style="margin:0;padding:12px 14px;background:#f4f7f1;border-radius:10px;font-size:14px;line-height:1.5">${esc(receiptStatusLine(r))}</p></td></tr>
${r.link ? `<tr><td style="padding:14px 28px 4px"><a href="${esc(r.link)}" style="display:inline-block;background:#4b7330;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:11px 18px;border-radius:8px">View invoice</a></td></tr>` : ""}
<tr><td style="padding:16px 28px 26px;font-size:14px;color:#5f6b5c">Thank you for your business!<br><strong style="color:#1c2419">${esc(r.businessName)}</strong></td></tr>
</table>
<p style="font-size:12px;color:#8b9588;margin:14px 0 0">${esc((opts.footer ?? [r.businessName]).filter(Boolean).join("  |  "))}</p>
</td></tr></table></body></html>`;

  return {
    to: [{ email: opts.to, name: r.customerName || undefined }],
    subject: receiptSubject(r),
    text: receiptText(r) + (r.link ? `\n\nView invoice: ${r.link}` : ""),
    html,
    ...(opts.replyTo ? { replyTo: { email: opts.replyTo, name: r.businessName } } : {}),
    tags: ["payment-receipt"],
  };
}
