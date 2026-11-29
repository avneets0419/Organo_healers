# Collecting previous dues in the POS

When a customer is chosen in the POS and they still owe money on earlier invoices, a **Previous pending ₹X** toggle appears next to **Customise**. It is off by default. Turning it on opens a list of those invoices. The cashier ticks the ones being settled now; nothing is added without that choice.

**Collect payment** saves the bill (when it's an invoice) and opens one payment screen:

- **Current invoice** first, with its amount.
- **Include previous pending payments? Yes / No**, then each ticked earlier invoice with its own amount. The amount defaults to the full outstanding; it can be lowered, or set to zero with "None".
- Payment mode, reference, the account the money went into, and the date.
- A summary (current, each previous invoice, total) before **Record**.

The result is **one payment** with one allocation per invoice. Each invoice becomes Paid or Partly paid from its own allocation only. The success screen shows each invoice's balance before, the amount allocated, the balance after, and its status as saved by the server.

## What counts as "pending"

An invoice (or sales debit note) is listed when all of these hold:

- it is issued: sent, or a finalised draft;
- it isn't cancelled or fully paid;
- it isn't the bill being made now.

Proformas and quotations are never listed: they aren't receivables. Outstanding is the stored balance, which is:

> invoice total − payments allocated (voided ones excluded) − posted credit notes

The owner sees invoices of every outlet. An outlet manager sees only their outlets' invoices.

## Safety

- **Re-checked on save.** Every amount is checked again on the server when the payment is saved. Each invoice's row is locked first, so two cashiers paying the same invoice at once can't overpay it: the second one is refused with the new balance.
- **Must add up.** The POS sends `keepAdvance: false`, so the invoice amounts must add up exactly to the amount received. Nothing turns into an advance by accident. (The Payments page can still keep an advance, as before.)
- **No duplicates.**
  - The same invoice can't appear twice in one payment.
  - A double click or retry returns the first payment (Idempotency-Key). This holds even when both requests arrive together.
- **Allowed invoices only.** Invoices of another customer or another outlet you can't see are refused, and so are proformas and cancelled invoices.

## Books, ledger, receipt

- **Books:** one receipt voucher for the whole amount, with a single credit to the customer. It is not posted once per invoice. Its narration reads "Against INV-… ₹… · INV-… ₹…".
- **Ledger:** the customer ledger shows that one line. Outstanding and collection reports read the same allocations.
- **Receipt:** one WhatsApp message and one email for the payment. They list each invoice (paid now, still due) and, when other invoices are still open, the customer's **total outstanding**. Sent only after the payment is saved; a failed message never affects the payment.

## API

- `GET /api/payments/open-items?customerId=…&excludeDocumentId=…&outletId=all`. Each invoice includes `total`, `paid`, `credited`, `balance`, `status` and `outletName`.
- `POST /api/payments` with `allocations` and `keepAdvance: false`. One payment, several invoices.
