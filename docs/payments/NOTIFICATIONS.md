# Payment receipts (WhatsApp + email)

When a customer payment is recorded, the customer gets a receipt on WhatsApp and by email. It covers the invoice payment dialog and "Receive payment" on the Payments page.

## How it works

1. The payment and one receipt row per channel (`PaymentNotification`) are saved **in the same transaction**. If the payment fails or rolls back, no receipt exists.
2. Sending starts **only after the commit**. WhatsApp and email are sent independently: one failing never stops the other, and neither can undo or block the payment.
3. The receipt's content is frozen when the payment is saved: amount, mode, date, reference, and each invoice's balance before and after. A retry sends exactly the same thing.
4. **Statuses:**
   - `PENDING`: queued.
   - `SENDING`: an attempt is in progress.
   - `SENT`: the provider accepted it. This isn't proof of delivery.
   - `FAILED`: permanent error, or out of retries.
   - `SKIPPED`: no phone or email, the channel is turned off, the API isn't configured, or the payment was voided. The reason is stored and shown.
5. **Retries.** Temporary errors (network, provider 5xx, rate limits) are retried automatically after about 1, 5 and 30 minutes, with 4 attempts in all. Permanent errors (invalid address, template not approved, expired token) fail straight away.
   - A person with `payments:write` can press **Retry** on the payment page. Retrying re-reads the customer's current phone or email, so adding a missing one and retrying works.
   - An attempt cut off by a restart is marked FAILED ("may or may not have gone out"). It is never re-sent blindly.
6. **No duplicates:**
   - The receipt table is unique on (payment, channel).
   - Each attempt first claims its row (`PENDING → SENDING`).
   - Both payment dialogs send an `Idempotency-Key`, so a double click or a network retry returns the first payment instead of creating a second one, and queues no second receipt.
7. **One receipt per payment.** A payment that settles several invoices sends one receipt with an invoice-wise breakdown: amount applied and what is still due on each. A payment kept as an advance says so.
8. **Not sent:** payments to vendors, payments recorded with "Send the customer a receipt" unticked (for internal or test entries), and voided payments (a queued receipt is dropped). Applying an existing advance to an invoice later moves no money, so it sends nothing.

Every receipt sent is also written to the message log and the customer's activity timeline.

## Settings

**Settings › Payment › Payment receipts** has one switch for each channel (both on by default). It also shows whether each provider is connected.

## Email

Uses the existing Brevo setup (`BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`). Nothing new is needed.
- **Subject:** `Payment Received - Invoice INV-2026-0012 | Organo Healers`. With no invoice: `Payment Received | Organo Healers`.
- **Body:** a single-column HTML email that reads on phones. It includes the logo and a badge (Paid in full, Part payment, Advance received or Payment received), then the payment details and the balances. A "View invoice" link is added when the payment settles one invoice.
- **Reply-to:** the reply-to address from Settings › Email.

No PDF is attached: a receipt PDF doesn't exist yet, and making one per payment would start Chromium for every receipt.

## WhatsApp

Automatic WhatsApp receipts need the **WhatsApp Business Platform (Cloud API)**. A business may message a customer first only with a **template Meta has approved**, whatever the 24-hour window.

### Environment variables (server only, never sent to the browser)

| Variable | Value |
|---|---|
| `WHATSAPP_ACCESS_TOKEN` | A **permanent** system-user token with `whatsapp_business_messaging` |
| `WHATSAPP_PHONE_NUMBER_ID` | The phone number ID from WhatsApp Manager (not the phone number itself) |
| `WHATSAPP_PAYMENT_TEMPLATE` | Template name, default `payment_received` |
| `WHATSAPP_TEMPLATE_LANGUAGE` | Template language code, default `en` |
| `WHATSAPP_API_VERSION` | Graph API version, default `v21.0` |

Without the first two, WhatsApp receipts are marked "WhatsApp API isn't set up". The payment page and the dialog then offer **Open WhatsApp chat**, a wa.me link with the receipt text prefilled, and **I sent it** to record that it went out.

### Template to create in WhatsApp Manager

- **Category:** Utility
- **Name:** `payment_received`
- **Language:** English (`en`)
- **Body:** exactly 7 variables, in this order. The app fills them; the parameters are always single-line.

```
Hello {{1}},

We have successfully received your payment.

Payment Details:
- Business: Organo Healers
- Invoice: {{2}}
- Amount Received: {{3}}
- Payment Mode: {{4}}
- Payment Date: {{5}}
- Remaining Balance: {{6}}

{{7}}

Thank you for your business!

Organo Healers
```

| Variable | Filled with | Example |
|---|---|---|
| {{1}} | Customer name | Asha Verma |
| {{2}} | Invoice number(s), or "Advance payment" | INV-2026-0012 |
| {{3}} | Amount | ₹12,500 |
| {{4}} | Mode and reference | UPI (Ref 4521…) |
| {{5}} | Payment date | 05 Dec 2026 |
| {{6}} | Total still due on the invoices paid | ₹0 |
| {{7}} | Status line | Invoice INV-2026-0012 is now fully paid. |

If the approved template's variable count differs, Meta rejects the send (error 132000). The receipt is then marked FAILED with a plain explanation.

The customer's mobile number must be a valid Indian mobile number (stored as +91…), and the customer must be on WhatsApp.

## API

- `POST /api/payments` and `POST /api/payments/documents/:id` accept `notifyCustomer` (default `true`) and an `Idempotency-Key` header. A repeat returns `200` with `meta.replayed: true`.
- `GET /api/payments/:id/notifications` returns each channel's status.
- `POST /api/payments/:id/notifications/:channel/retry` retries a failed or skipped receipt (`payments:write`).
- `POST /api/payments/:id/notifications/:channel/mark-sent` records a receipt sent by hand (`payments:write`).
