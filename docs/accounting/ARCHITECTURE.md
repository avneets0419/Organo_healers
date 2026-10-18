# Accounting, Ledger and Invoice OCR: Architecture

Status: **Phases 2 to 9 built** (29 Nov 2026). Server: 84 tests, shared: 37 tests, all green.

What each phase delivered:
- **2 Foundation:** schema and database guards (migration `20261128165250_accounting_foundation`), default chart of accounts and roles, posting engine (`modules/accounting/engine.ts`), ledger and trial balance, journal and chart-of-accounts screens, Settings › Accounting.
- **3 Parties:** vendors with categories, contacts and GSTIN check; customer accounting profile (state, PAN, credit days and limit); opening balances screen; customer and vendor ledgers.
- **4 Purchases + OCR:** bills, expenses, vendor debit notes, recurring bills, approval posting with stock, duplicate detection, Groq scanner with review screen (`modules/ocr`, `integrations/ocr`). Migration `20261128190000_accounting_operations`.
- **5 Sales + payments:** invoice finalise/post/amend (`modules/accounting/posting.ts`), receipts and vendor payments with allocations and advances, sales credit and debit notes, backfill of existing payments into allocations.
- **6 Banking:** bank and cash accounts, CSV statement import with re-import dedupe, reconciliation that never changes the ledger.
- **7 GST + reports:** P&L, balance sheet, cash flow, day book, registers, ageing, GST summary with ledger check, stock valuation (`modules/accounting/reports.ts`).
- **8 Dashboard:** accounting dashboard built from the same report queries.
- **9 Hardening:** permissions on every route and nav item, end-to-end tests, browser check of every screen at desktop and phone width.

Change from §3.1: journal lines don't copy the entry's date or status. Ledger queries join the entry instead, so there's nothing to keep in sync.

Decisions taken (28 Nov 2026):
- **Invoices post** on Finalise, or automatically on the first send or first payment (§5.1).
- **Inventory** uses the periodic method for the accounts, with perpetual stock quantities (§6).
- **No document files are stored.** Only extracted details are saved, and a person reviews every scan before anything is posted (§7, §8).
- **OCR engine:** Groq API (free tier), vision model `qwen/qwen3.8-27b` (§7.2).
- **Books start 2 Dec 2026,** opening balances dated 1 Dec 2026 (§17).

## 1. What exists today and what we reuse

| Existing | Today | In the accounting design |
|---|---|---|
| `Customer` | CRM party, no state, no credit terms | **Reused as the customer party.** Gains `stateCode`, `pan`, `creditDays`, `creditLimit`. Its balance comes only from journal lines, never a stored field. |
| `Document` (`INVOICE`, `PROFORMA`, `QUOTATION`, `CREDIT_NOTE`) | Sales documents with snapshots, groups, items | **Reused as the sales voucher source.** `INVOICE` posts a sales journal. `CREDIT_NOTE` (already in the enum) becomes the sales credit note, and `DEBIT_NOTE` is added. Proformas and quotations never post. Gains `placeOfSupply`, `cgstTotal`, `sgstTotal`, `igstTotal` (per item too). |
| `Payment` | One payment against one invoice | **Evolved into the unified money voucher**, both received and paid, with a new `PaymentAllocation` table. Existing rows migrate to one allocation each. |
| `Product`, `InventoryMovement` | Stock with signed movements, document-linked | **Reused.** Movements gain `purchaseBillItemId`, uniquely indexed so a bill can never move stock twice. |
| `DocumentSequence` (`INSERT … ON CONFLICT … RETURNING`) | Race-free invoice numbering | **Pattern reused** for `VoucherSequence`, keyed by series and financial year. |
| `Role.permissions` (`"payments:write"`, `"*"`) | String-based permissions | **Reused.** New permission strings and two new roles (§11). |
| `Activity` | CRM timeline | **Kept for the timeline.** A new `AuditLog` stores before/after values for accounting changes. |
| `Asset` (bytes in Postgres, public URL) | Logo and photos | **Unchanged.** Scanned invoices are **not stored anywhere** (decision): only a SHA-256 fingerprint and the extracted data are kept (§8). |
| `packages/shared` `calc.ts` (decimal.js) | Invoice maths | **Reused and extended** with the GST split and bill maths, so the browser preview and the server use the same calculator. The server stays authoritative. |

Live data to migrate: **8 issued invoices** (6 overdue, partially paid or paid, plus 2 drafts), **5 payments**, **7 customers** and **125 products**. The database is 10 MB, so the migration is small and can be fully verified.

## 2. Core principles (enforced in code and in the database)

1. **Balances are derived, never stored.** Customer, vendor, bank and cash balances, and every report, come from `SUM(debit) − SUM(credit)` over **posted** journal lines. There is no `balance` column to drift.
2. **Every posted entry balances.** This is checked in the service and again by a **deferred Postgres constraint trigger** at commit, so a bug can't slip an unbalanced entry past the service.
3. **Posted entries are immutable.** A trigger rejects `UPDATE`/`DELETE` on posted entries and their lines. A correction is a **reversal entry plus a new entry**.
4. **Posting is idempotent.** Each business source (invoice, bill, payment…) can have at most **one active posted entry**. This is enforced by a partial unique index, so retries and double clicks can't double-post.
5. **Money is `Decimal(14,2)` throughout.** All maths uses decimal.js; JavaScript `number` is never used for money.
6. **The backend is the source of truth.** The UI previews totals with the shared calculator, but the server recomputes everything before posting.
7. **OCR never posts.** It produces a *draft* bill. A person with `purchases:approve` must review and approve it (human in the loop).

## 3. Entity model

```mermaid
erDiagram
  AccountGroup ||--o{ AccountGroup : parent
  AccountGroup ||--o{ Account : contains
  Account ||--o| BankAccount : "details (bank/cash)"
  JournalEntry ||--|{ JournalLine : lines
  JournalEntry |o--o| JournalEntry : "reversal of"
  Account ||--o{ JournalLine : posts
  Customer ||--o{ JournalLine : "AR sub-ledger"
  Vendor ||--o{ JournalLine : "AP sub-ledger"
  Vendor }o--|| VendorCategory : category
  Vendor ||--o{ VendorContact : contacts
  Vendor ||--o{ PurchaseBill : bills
  PurchaseBill ||--|{ PurchaseBillItem : items
  PurchaseBillItem }o--o| Product : "stock item"
  PurchaseBillItem }o--o| Account : "expense account"
  Customer ||--o{ Document : "sales invoices / notes"
  Payment ||--o{ PaymentAllocation : allocates
  PaymentAllocation }o--o| Document : "to invoice"
  PaymentAllocation }o--o| PurchaseBill : "to bill"
  BankAccount ||--o{ BankStatementLine : imported
  BankStatementLine ||--o{ BankMatch : matched
  BankMatch }o--|| JournalLine : "to ledger line"
  OcrDocument ||--o{ OcrExtraction : attempts
  OcrDocument |o--o| PurchaseBill : "draft bill"
  AccountingPeriod ||--o{ JournalEntry : "lock date"
```

### 3.1 Ledger core (new)

```prisma
enum AccountNature { ASSET LIABILITY EQUITY INCOME EXPENSE }
enum AccountKind {            // drives posting rules and screens
  GENERAL BANK CASH RECEIVABLE PAYABLE
  TAX_INPUT_CGST TAX_INPUT_SGST TAX_INPUT_IGST
  TAX_OUTPUT_CGST TAX_OUTPUT_SGST TAX_OUTPUT_IGST
  ROUND_OFF OPENING_BALANCE STOCK SALES PURCHASES
}

model AccountGroup {          // tree: Assets > Current Assets > Bank Accounts
  id        String        @id @default(cuid())
  name      String
  nature    AccountNature
  parentId  String?
  sortOrder Int           @default(0)
  isSystem  Boolean       @default(false)
}

model Account {
  id          String        @id @default(cuid())
  code        String        @unique          // "1100", shown in pickers
  name        String
  groupId     String
  nature      AccountNature                  // copied from group, indexed for reports
  kind        AccountKind   @default(GENERAL)
  systemKey   String?       @unique          // "AR", "AP", "OUTPUT_CGST"… used by posting rules
  description String?
  active      Boolean       @default(true)   // deactivate; delete only if no lines
  @@index([nature, active])
}

enum VoucherType { SALES PURCHASE PAYMENT RECEIPT CONTRA JOURNAL CREDIT_NOTE DEBIT_NOTE EXPENSE OPENING }
enum EntryStatus { DRAFT POSTED REVERSED }

model JournalEntry {
  id            String      @id @default(cuid())
  number        String      @unique          // JV/2026-27/0001, backend sequence
  voucherType   VoucherType
  date          DateTime    @db.Date
  status        EntryStatus @default(DRAFT)
  narration     String?
  reference     String?                      // vendor invoice no., cheque no., UTR
  sourceType    String?                      // "document" | "purchaseBill" | "payment" | "manual" …
  sourceId      String?
  reversalOfId  String?     @unique          // this entry reverses that one
  totalDebit    Decimal     @db.Decimal(14,2) // denormalised for lists; trigger-checked = credit
  totalCredit   Decimal     @db.Decimal(14,2)
  createdById   String?
  postedById    String?
  postedAt      DateTime?
  createdAt     DateTime    @default(now())
  lines         JournalLine[]
  @@index([date])
  @@index([voucherType, date])
  @@index([sourceType, sourceId])
  // SQL migration adds: UNIQUE (sourceType, sourceId) WHERE status='POSTED' AND reversalOfId IS NULL
}

model JournalLine {
  id            String   @id @default(cuid())
  entryId       String
  position      Int
  accountId     String
  debit         Decimal  @default(0) @db.Decimal(14,2)
  credit        Decimal  @default(0) @db.Decimal(14,2)
  customerId    String?                     // required when account.kind = RECEIVABLE
  vendorId      String?                     // required when account.kind = PAYABLE
  documentId    String?                     // drill-down to invoice / note
  purchaseBillId String?
  paymentId     String?
  narration     String?
  date          DateTime @db.Date           // copy of entry date: ledger queries need no join
  posted        Boolean  @default(false)    // copy of entry status for index-only ledger scans
  @@index([accountId, date])
  @@index([customerId, date])
  @@index([vendorId, date])
  // SQL: CHECK (debit >= 0 AND credit >= 0 AND (debit = 0) <> (credit = 0))
}

model VoucherSequence {       // same race-free pattern as DocumentSequence
  series    String           // "JV", "PB", "PV", "RV", "CV", "EXP", "DN", "CN"
  fyStart   Int              // 2026 = FY 2026-27
  lastValue Int @default(0)
  @@id([series, fyStart])
}

model AccountingPeriod {      // lock date: nothing can post on or before lockedThrough
  id            String   @id @default("default")
  fyStartMonth  Int      @default(4)        // April
  lockedThrough DateTime? @db.Date
}
```

### 3.2 Parties (new: vendors; extended: customers)

```prisma
model VendorCategory { id String @id @default(cuid()); name String @unique; sortOrder Int @default(0); active Boolean @default(true) }

model Vendor {
  id              String   @id @default(cuid())
  name            String
  legalName       String?
  gstin           String?  // validated: 15 chars, state code, checksum
  pan             String?
  stateCode       String?  // "06" Haryana; derived from GSTIN when present
  billingAddress  String?
  shippingAddress String?
  phone           String?  // E.164, same normaliser as customers
  email           String?
  bankName        String?
  accountName     String?
  accountNumber   String?
  ifsc            String?
  upiId           String?
  creditDays      Int?
  creditLimit     Decimal? @db.Decimal(14,2)
  paymentTerms    String?
  notes           String?
  categoryId      String?
  active          Boolean  @default(true)
  // Opening balance is an OPENING journal entry, not a column.
  @@index([gstin])
  @@index([name(ops: raw("gin_trgm_ops"))], type: Gin)
}
model VendorContact { id String @id @default(cuid()); vendorId String; name String; role String?; phone String?; email String?; isPrimary Boolean @default(false) }
```

`Customer` gains `stateCode`, `pan`, `creditDays`, `creditLimit`. **"All Parties"** is a read view over both tables. There's no merged party table, which keeps the existing customer code untouched.

**Party balance** = posted lines on the AR (or AP) control account for that `customerId` (or `vendorId`). **Debit/credit convention**, shown on every statement:
- **Customer:** debit increases what they owe you. **Dr balance = receivable**, and a Cr balance is an advance they paid.
- **Vendor:** credit increases what you owe them. **Cr balance = payable**, and a Dr balance is an advance you paid.

### 3.3 Purchases and expenses (new, one table)

Purchase bills and expenses have the same shape (party, lines, GST, due date, payments, attachment, OCR source). They share **one table** with a `kind`, so duplicate detection, OCR, payments and ageing work the same way for both.

```prisma
enum BillKind   { PURCHASE EXPENSE DEBIT_NOTE }   // DEBIT_NOTE = purchase return / debit note to vendor
enum BillStatus { DRAFT APPROVED POSTED PARTIALLY_PAID PAID CANCELLED }

model PurchaseBill {
  id                  String     @id @default(cuid())
  kind                BillKind   @default(PURCHASE)
  number              String     @unique         // our internal PB/2026-27/0001
  vendorInvoiceNumber String?                    // preserved exactly as printed
  vendorId            String?                    // optional only for cash expenses without a vendor
  vendorSnapshot      Json
  billDate            DateTime   @db.Date
  dueDate             DateTime?  @db.Date
  placeOfSupply       String?                    // state code
  reverseCharge       Boolean    @default(false)
  status              BillStatus @default(DRAFT)
  subtotal / discountTotal / taxableTotal / cgstTotal / sgstTotal / igstTotal
  otherCharges / roundOff / grandTotal          Decimal(14,2)
  originalDocumentId  String?                    // linked bill for DEBIT_NOTE
  customerId          String?                    // expense charged to a customer project
  fileHash            String?                    // sha256 of the scanned file: duplicate check only, the file itself is not stored
  notes               String?
  approvedById String?; approvedAt DateTime?; postedAt DateTime?; cancelledAt DateTime?
  items               PurchaseBillItem[]
  @@index([vendorId, billDate])
  @@index([status, dueDate])
  // SQL: UNIQUE (vendorId, lower(vendorInvoiceNumber)) WHERE status <> 'CANCELLED' AND kind = 'PURCHASE'
}

model PurchaseBillItem {
  id            String   @id @default(cuid())
  billId        String
  position      Int
  productId     String?  // stock item: posting moves stock
  accountId     String?  // non-stock: Transportation, Labour… (one of productId/accountId)
  name          String; description String?; hsnSac String?; unit String?
  quantity      Decimal  @db.Decimal(12,3)
  mrp           Decimal? @db.Decimal(14,2)
  rate          Decimal  @db.Decimal(14,2)
  discountAmount Decimal @default(0) @db.Decimal(14,2)
  taxableAmount Decimal  @db.Decimal(14,2)
  gstRate       Decimal  @default(0) @db.Decimal(5,2)
  cgst / sgst / igst / total   Decimal(14,2)
}
```

**Recurring expenses:** a `RecurringBillTemplate` (vendor, lines, cadence, next date) creates a **draft** each period and never posts on its own.

### 3.4 Money in and out (evolved `Payment`)

```prisma
enum PaymentDirection { RECEIVED PAID }
enum PaymentStatus    { POSTED REVERSED }

model Payment {                      // existing table, new columns
  id          String
  number      String  @unique        // RV/2026-27/0001 or PV/2026-27/0001 (backfilled)
  direction   PaymentDirection       // existing rows → RECEIVED
  customerId  String?                // now optional
  vendorId    String?
  accountId   String                 // the Bank / Cash account the money moved through
  amount      Decimal
  method      PaymentMethod          // + CARD
  reference   String?; notes String?; paidAt DateTime   // proof = reference no. / UTR; no file stored
  status      PaymentStatus
  documentId  String?                // DEPRECATED: kept during migration, then dropped
  allocations PaymentAllocation[]
}

model PaymentAllocation {
  id             String  @id @default(cuid())
  paymentId      String
  documentId     String?  // sales invoice
  purchaseBillId String?  // purchase bill / expense
  amount         Decimal  @db.Decimal(14,2)
  // CHECK exactly one target; service ensures Σ allocations ≤ payment.amount
}
```

- An invoice's or bill's **amount paid** = Σ allocations from posted payments. The existing `Document.amountPaid`/`balanceDue` columns stay as **caches**, recomputed in the same transaction (today's `refreshPaymentStatus`), so current screens keep working.
- **Unallocated money is an advance.** The full payment always posts against the party's control account, so an advance shows naturally as a Cr customer (or Dr vendor) balance. It can be allocated later without any journal change, because allocation is bookkeeping between documents, not a ledger movement.
- **Refunds** are payments in the opposite direction (`PAID` to a customer, `RECEIVED` from a vendor).

### 3.5 Banking and reconciliation (new)

```prisma
model BankAccount {                 // 1:1 detail row for an Account of kind BANK or CASH
  accountId String @id; bankName String?; accountName String?; accountNumber String?
  ifsc String?; type String  // SAVINGS | CURRENT | CASH | WALLET
}
model BankStatementImport { id; bankAccountId; fileName; fileHash; rows Int; importedById; createdAt }   // CSV parsed, not stored
model BankStatementLine {
  id; importId; bankAccountId; date @db.Date; description; reference String?
  debit Decimal; credit Decimal; balance Decimal?
  hash String                       // date+amount+description+reference: duplicate rows skipped on re-import
  status String                     // UNMATCHED | MATCHED | PARTIAL | IGNORED | DUPLICATE
  @@unique([bankAccountId, hash])
}
model BankMatch { id; statementLineId; journalLineId; amount Decimal; matchedById; note String?; createdAt }
```

Reconciliation **only creates `BankMatch` rows**. It never edits journals. "Create missing transaction" opens the normal voucher form pre-filled from the statement line, and that posts through the regular engine. The reconciliation summary shows: book balance, statement closing balance, unmatched on each side, and the difference.

### 3.6 OCR records (new; no files stored)

```prisma
enum OcrStatus { UPLOADED QUEUED PROCESSING EXTRACTED NEEDS_REVIEW APPROVED POSTED FAILED DUPLICATE }

model OcrDocument {
  id             String    @id @default(cuid())
  fileName       String
  mimeType       String
  fileSize       Int
  fileHash       String              // sha256 of the original file, computed in the browser and on the server
  pageCount      Int
  status         OcrStatus @default(UPLOADED)
  attempts       Int       @default(0)
  lastError      String?
  purchaseBillId String?   @unique   // at most ONE bill per scan: retries can't duplicate
  duplicateOfId  String?             // earlier scan or bill it duplicates
  uploadedById   String?
  createdAt      DateTime  @default(now())
  updatedAt      DateTime  @updatedAt
  extractions    OcrExtraction[]
  @@index([fileHash])
  @@index([status, createdAt])
}

model OcrExtraction {               // immutable, one row per attempt (per page)
  id; ocrDocumentId; page Int; provider String; model String; promptVersion String
  pdfText String?                   // text layer sent with the page, when the PDF had one
  raw Json                          // provider output as returned
  normalized Json                   // validated against the zod schema, values + confidence per field
  checks Json                       // deterministic verification results (§7.3)
  inputTokens Int?; outputTokens Int?; durationMs Int; createdAt
}
```

The original OCR output (`OcrExtraction`, text only) and the human-corrected data (the `PurchaseBill`) are **stored separately**. Each field the reviewer changes is written to `AuditLog` with the old and new value.

### 3.7 Audit (new)

```prisma
model AuditLog {
  id; userId String?; action String   // "journal.posted", "bill.approved", "ocr.field_corrected"…
  entityType String; entityId String; before Json?; after Json?; ip String?; createdAt
  @@index([entityType, entityId]); @@index([createdAt]); @@index([userId, createdAt])
}
```

Written **inside the same transaction** as the change it records, so a change can't happen without its audit row.

## 4. Default chart of accounts

Codes are seeded once and editable later (except `systemKey` accounts, which can be renamed but not deleted or re-typed).

| Code | Account | Group | systemKey |
|---|---|---|---|
| 1000 | Cash in Hand | Assets › Current Assets › Cash | CASH |
| 1010 | Bank (from settings: bank name) | Assets › Current Assets › Bank | BANK_DEFAULT |
| 1100 | Accounts Receivable (Sundry Debtors) | Assets › Current Assets | AR |
| 1150 | Advances to Suppliers | Assets › Current Assets | |
| 1200 | Stock in Hand | Assets › Current Assets | STOCK |
| 1300–1302 | Input CGST / SGST / IGST | Assets › Duties & Taxes (Input) | INPUT_CGST… |
| 1500 | Fixed Assets | Assets › Fixed Assets | |
| 2000 | Accounts Payable (Sundry Creditors) | Liabilities › Current Liabilities | AP |
| 2100–2102 | Output CGST / SGST / IGST | Liabilities › Duties & Taxes (Output) | OUTPUT_CGST… |
| 2200 | Outstanding Expenses | Liabilities › Current Liabilities | |
| 2300 | Loans | Liabilities › Loans | |
| 3000 | Capital | Equity | CAPITAL |
| 3100 | Drawings | Equity | |
| 3200 | Retained Earnings | Equity | RETAINED |
| 3900 | Opening Balance Adjustment | Equity | OPENING_BALANCE |
| 4000 | Sales: Plants & Goods | Income › Sales | SALES |
| 4010 | Service Revenue (labour, installation) | Income › Sales | SALES_SERVICE |
| 4100 | Other Income | Income › Indirect | |
| 4900 | Sales Returns | Income › Sales (contra) | SALES_RETURNS |
| 5000 | Purchases | Expenses › Direct | PURCHASES |
| 5050 | Purchase Returns | Expenses › Direct (contra) | PURCHASE_RETURNS |
| 5100 | Transportation / Freight | Expenses › Direct | |
| 5110 | Labour | Expenses › Direct | |
| 5120 | Fertiliser, Soil & Media | Expenses › Direct | |
| 6000–6090 | Rent, Electricity, Internet, Marketing, Office, Repairs, Bank Charges, Other | Expenses › Indirect | |
| 6900 | Round Off | Expenses › Indirect | ROUND_OFF |

Expense categories (Transportation, Labour, Fertiliser…) **are** these expense accounts. A category picker is an account picker filtered to expense accounts, so there's no second list to keep in sync.

## 5. Posting rules (transaction flows)

Each source type has one posting function: `postInvoice`, `postBill`, `postPayment` and so on. Each one builds the lines, checks the balance, writes the entry in a transaction, and records the audit row. Amounts below are an intra-state example with 18% GST.

### 5.1 Sales invoice (Haryana business → Haryana customer)

Taxable ₹10,000, GST 18%, grand total ₹11,800:

| Account | Dr | Cr |
|---|---:|---:|
| Accounts Receivable · *Ashoka University* | 11,800 | |
| Sales | | 10,000 |
| Output CGST 9% | | 900 |
| Output SGST 9% | | 900 |

- Inter-state (customer state ≠ business state, decided from GSTIN or `stateCode`) posts one **Output IGST 1,800** line instead.
- A round-off adds a Round Off line to whichever side balances the entry.
- Service lines (kind `SERVICE`) credit Service Revenue.

**When an invoice posts (decided):** an invoice posts when it is **finalised**. Finalising is either explicit (a "Finalise" button) or implicit on the first send or first payment.
- **Drafts never post.** Proformas never post: they have no posting function at all.
- **Edit after posting:** the active entry is reversed and a new entry posted, in one transaction. The audit trail shows both.
- **Cancel:** reversal only.
- **Resending** is not a source change, so nothing posts again. The partial unique index makes a duplicate impossible even if code tried.

### 5.2 Customer receipt

Dr Bank (or Cash) 15,000 / Cr Accounts Receivable · *customer* 15,000.

Allocations to invoices update their paid status. Unallocated money remains a credit on the customer (an advance).

### 5.3 Purchase bill (stock goods)

Taxable ₹25,000 + 18% GST = ₹29,500:

| Account | Dr | Cr |
|---|---:|---:|
| Purchases | 25,000 | |
| Input CGST | 2,250 | |
| Input SGST | 2,250 | |
| Accounts Payable · *ABC Nursery* | | 29,500 |

- Lines with a `productId` also write an `InventoryMovement(PURCHASE, +qty, unitCost)` linked to the bill item. A unique index means a re-post or retry can never add stock twice. Edits write only the difference, as invoices do today.
- Lines with an `accountId` (labour, transport) debit that account and move no stock.
- **Reverse charge:** posts Input and Output GST together, so the tax liability is recorded.

### 5.4 Vendor payment
Dr Accounts Payable · *vendor* / Cr Bank or Cash. Allocations to bills work the same way as receipts.

### 5.5 Expense
- **Cash expense:** Dr Transportation (+ Input GST if a claimable tax invoice) / Cr Cash. This is one bill of kind `EXPENSE` plus an automatic payment, done in one step in the UI.
- **Credit expense:** same as a bill. Dr expense / Cr Accounts Payable · vendor.

### 5.6 Contra (bank ↔ cash), journal voucher
- **Contra:** Dr Cash / Cr Bank (cash withdrawal). Only BANK and CASH accounts are allowed.
- **Journal voucher:** free lines, any accounts, must balance. Party required on AR/AP lines.

### 5.7 Notes
- **Sales credit note** (a `Document` of type `CREDIT_NOTE` linked to its invoice): Dr Sales Returns + Dr Output CGST/SGST / Cr Accounts Receivable · customer. Returned stock comes back via `InventoryMovement(RETURN)`.
- **Sales debit note:** the mirror image (extra charge to the customer).
- **Purchase debit note / return** (a bill of kind `DEBIT_NOTE` linked to its bill): Dr Accounts Payable · vendor / Cr Purchase Returns + Cr Input GST. Returned stock goes out.

### 5.8 Opening balances
One `OPENING` entry per party or account, dated the day before the go-live date.
- Customer: Dr AR · customer / Cr Opening Balance Adjustment.
- Vendor: Dr Opening Balance Adjustment / Cr AP · vendor.
- Bank/cash/stock: Dr the asset / Cr Opening Balance Adjustment.

Once all openings are entered, Opening Balance Adjustment should net to the owner's capital. The setup screen shows the difference until it does.

### 5.9 Reversal
A new entry with every line's debit and credit swapped, `reversalOfId` set and dated the reversal date (not the original date). The original is marked `REVERSED`. Neither row is edited after that.

## 6. Inventory method (decided: periodic)

**Periodic inventory for the accounts, with perpetual quantities for stock.**
- Purchases post to **Purchases**, as in §5.3. Sales post revenue only, with **no cost-of-goods-sold line per sale**.
- The P&L shows Cost of Goods Sold = Opening stock + Purchases − Closing stock.
- Closing stock is valued from the existing stock quantities at **weighted average purchase cost**, which comes from purchase bills.

Why: many of the 125 products have no reliable cost price yet, and plants are often bought in lots. Posting cost of goods per sale would put guessed costs into the ledger. Periodic is also how Tally and most Indian small businesses report.

The alternative, perpetual (Dr COGS / Cr Stock on every sale), can be switched on later once every product has a purchase cost. The posting functions are written so this is one extra rule, not a redesign.

## 7. AI invoice scanner

### 7.1 Pipeline (file never leaves the reviewer's browser except as page images to Groq)

```
Browser: pick or photograph file(s) (PDF/JPG/PNG/HEIC, ≤ 15 MB, ≤ 10 pages)
  → sha256 of the original file
  → PDF: pdf.js renders each page to a JPEG (long side 1,600 px) and extracts its text layer if any
    Photo: auto-rotate (EXIF), downscale to 1,600 px, JPEG
  → POST /api/ocr/scan { fileName, size, hash, pages: [{ image, text? }] }
Server:
  → same hash scanned before? → DUPLICATE (link to the earlier scan / bill) unless the user forces a rescan
  → OcrDocument created                                              PROCESSING
  → per page, one Groq request (image + text layer + JSON schema), queued to stay
    within the free-tier token limits; 429 → wait for retry-after, max 3 attempts
  → merge pages (header fields from page 1, line items from all pages, totals from the last)
  → zod validation → deterministic checks (§7.3) → vendor / product matching (§7.5)
  → duplicate-bill check (§7.4)
  → DRAFT PurchaseBill created in the same transaction that sets
    OcrDocument.purchaseBillId (unique)                               NEEDS_REVIEW
  → page images are discarded; nothing of the file is kept but its hash
Browser (human in the loop):
  → split-screen review: the original from browser memory on the left (zoom, rotate, pages),
    the editable draft on the right, flagged fields highlighted
  → reviewer corrects, maps products, picks or creates the vendor, approves   APPROVED
  → posting engine posts the bill                                            POSTED
```

- **If the reviewer leaves before approving,** the draft bill stays in *Purchase Bills › Needs review*. The original isn't available any more because it was never stored. To see it again, the reviewer re-selects the file: the browser checks its hash matches and shows it again.
- **Retry after a failure** re-uses the file still in the browser, or re-selecting the same file. It re-extracts into the **same** draft, because the scan and its bill are linked one-to-one.
- **No background worker** is needed. Groq answers in a few seconds per page, so the scan runs in the request with a progress bar. The `OcrStatus` states are still recorded for history and retries.

### 7.2 Provider abstraction and engine

```ts
interface OcrProvider {
  readonly name: string;
  extractPage(input: { imageJpeg: Buffer; pdfText?: string; page: number; pageCount: number }): Promise<{
    raw: unknown;                      // stored verbatim (text)
    page: ExtractedInvoicePage;        // zod-validated, every field { value | null, confidence 0..1 }
    usage?: { inputTokens: number; outputTokens: number };
  }>;
}
```

`OCRService` composes the per-page calls, merging, checks and matching. `detectInvoiceType()` (tax invoice, bill of supply, cash memo, receipt) and `detectLanguage()` are fields of the same structured output, not extra calls.

**Chosen engine: Groq (free tier), model `qwen/qwen3.8-27b`.** Facts from Groq's docs (checked 28 Nov 2026):
- **Input:** text and images only, **not PDFs**, so PDFs are rendered to page images in the browser (§7.1). Up to 3 images per request. Each image costs a fixed 2,048 tokens. 131K context.
- **Output:** structured outputs with `strict: true` (constrained decoding to our JSON schema). Every property must be required, with `null` for missing values, which matches our "never invent" rule. If strict mode is rejected together with an image, the provider falls back to JSON-object mode plus zod validation. Streaming isn't available with structured outputs, so each page is one plain request.
- **Limits (Developer plan figures; free may be lower, so check your account's limits page):** 30 requests/min, 1K requests/day, **8K tokens/min**, **200K tokens/day**. One page is about 2,048 image + ~1,000 prompt/text + ~1,500 output, so about 4.5–5.5K tokens. That means **one page per request, processed one at a time**, and roughly **35–40 single-page invoices per day free**. The server reads Groq's rate-limit headers and waits instead of failing.
- **Data:** Groq states API inputs aren't used for training and aren't retained by default. Turn on **Zero Data Retention** in Groq Console › Data Controls.
- **Secret:** `GROQ_API_KEY` on Render only, never in the browser.

**Accuracy safeguards for a smaller model:**
- The PDF text layer is sent with each page whenever it exists, so digital invoices are read from exact text, not only pixels.
- Each page is rendered at a fixed 1,600 px. Very dense pages can be split into top and bottom halves (2 of the 3 images allowed).
- All arithmetic is verified by our own calculator (§7.3), and every scan is human-reviewed before posting.

**Alternatives (pluggable later via the same interface):** Claude (`claude-opus-5-5`, PDF input, ~$0.05–0.10 per invoice), Azure Document Intelligence, Google Document AI and AWS Textract. Switching is a new provider class plus an env var. The review UI and posting don't change.

### 7.3 Confidence: honest, not decorative

A language model's self-reported confidence is **not calibrated**. So each field's displayed confidence combines:
1. the model's own certainty and whether it says the value was printed, handwritten or not present (`null` if absent: **never invented**), and
2. **deterministic checks that the accounting engine runs independently:**
   - GSTIN format, state code and **checksum digit**
   - qty × rate − discount = taxable for every line
   - Σ lines = subtotal
   - taxable × rate = tax, and CGST = SGST for intra-state
   - IGST only when the vendor state ≠ the place of supply
   - subtotal + tax + other charges + round-off = grand total (±₹1)
   - dates parse and fall within the last 2 years
   - invoice number present

A failed check marks the field **red**. A low model certainty marks it **amber**. The reviewer can't approve while a red check is unresolved, unless they tick an explicit "accept as printed" override, which is audited. The totals shown in the review form always come from **our calculator**, never from the model's arithmetic.

### 7.4 Duplicate detection (before any bill is created)

The scan is flagged as a duplicate and links to the match if any of these hold:
- the same file hash,
- the same vendor (by GSTIN or vendor id) + the same vendor invoice number (case- and space-insensitive), or
- the same vendor + same date + same grand total.

The user sees the match side by side and must choose "Not a duplicate" (audited) to continue. A database partial unique index backs the vendor + invoice-number rule.

### 7.5 Matching
- **Vendor:** exact GSTIN match first, then fuzzy name match (pg_trgm, already enabled), else "Create vendor" pre-filled from the scan.
- **Products:** for each line, previous mappings from the same vendor come first (we remember "ABC Nursery 'Areca Palm 6in' → product X"), then HSN + fuzzy name. The reviewer confirms, picks a product, creates one, or marks the line as an expense account.

## 8. Files: not stored (decision)

- **Scanned invoices and receipts are not stored**, in the database or anywhere else. Only the extracted data, the model's raw text output, the file name, size, page count and **SHA-256 fingerprint** (for duplicate detection) are kept.
- **During review** the original is shown from the reviewer's browser memory, so it's never uploaded for storage.
- **Page images** are sent to Groq for reading and discarded straight after. They're never written to disk or the database.
- **Bank statement CSVs** are parsed into statement lines and the file is discarded.
- **Payment proof** is a reference number or UTR, not an uploaded file.
- **Trade-off accepted:** there's no "Download original" or Documents tab later, and the audit trail is the extracted data plus who approved it. Keep the paper or email original in your own records as usual.
- **Upload size:** only compressed page images (~200–500 KB each) are sent, well within Vercel's `/api` proxy limits.

## 9. GST

- **Place of supply:** stored on every invoice and bill, decided from the counterparty GSTIN's state code (or a chosen `stateCode`) against the business GSTIN's state (`06`, from settings).
- **Split:** intra-state → CGST + SGST (half each, rounded half-up per line, with the difference on SGST so the pair always adds up). Inter-state → IGST.
- **Rates:** configurable per product (`taxRate` exists) and per bill line. The supported-rates list is in settings.
- **Reports:** sales and purchase GST summaries, input vs output tax, net liability, HSN-wise summary. They're built from invoice and bill tax lines and **reconciled against the GST ledger balances** (any difference is shown).
- **No claim of statutory filing.** Reports are labelled "for preparing returns". The design keeps the data GSTR-1 and GSTR-3B need (counterparty GSTIN, place of supply, HSN, rate-wise taxable value) for a later integration.

## 10. Reports (all from posted journal lines)

| Report | Source |
|---|---|
| Trial balance | Σ debit / Σ credit per account up to a date. The totals must match; this is also a test invariant. |
| Profit & loss | INCOME and EXPENSE natures over a range, plus the periodic COGS block (§6). Comparison period supported. |
| Balance sheet | ASSET/LIABILITY/EQUITY at a date. Current-year profit is computed, not posted, until year-end closing posts it to Retained Earnings. Customer credit balances are shown as "Customer advances" and vendor debit balances as "Advances to suppliers". |
| Cash flow | Direct method: cash and bank movements grouped by the counterpart account's nature (operating / investing / financing). |
| General / account / customer / vendor ledger | Lines for one account or party, with opening balance (Σ before range), running balance and closing balance |
| Day book, cash book, bank book | Lines by date, or for cash or bank accounts |
| Sales / purchase / expense registers | Invoices and bills over a range, with tax columns |
| Receivables / payables ageing | Open invoice/bill balances bucketed Not due, 0–30, 31–60, 61–90, 90+ by due date |
| GST summary | §9 |
| Stock valuation | Quantity × weighted average cost per product |

All reports support financial year or custom range, CSV/Excel export, print, and PDF through the existing Puppeteer renderer. Ledger queries hit `JournalLine(accountId, date)` and `(customerId|vendorId, date)` indexes directly.

## 11. Permissions

New strings, checked by the existing middleware:

| Permission | Allows |
|---|---|
| `accounting:read` | ledgers, journals, chart of accounts, reports |
| `accounting:write` | draft manual journals and vouchers, edit the chart of accounts |
| `accounting:post` | post vouchers and journals, finalise invoices |
| `accounting:reverse` | reverse posted entries |
| `accounting:settings` | lock date, financial year, opening balances |
| `vendors:read` / `vendors:write` | vendors |
| `purchases:read` / `purchases:write` / `purchases:approve` | bills and expenses; approval posts them |
| `ocr:upload` / `ocr:review` | scanner |
| `banking:read` / `banking:write` / `banking:reconcile` | bank accounts, imports, matching |

New roles: **Accountant** (all of the above except settings) and **Viewer** (all `:read`). Existing roles keep exactly what they have today. Sales gains nothing new; Inventory gains `purchases:read`.

## 12. API layout

```
/api/accounting/{dashboard, accounts, account-groups, journals, journals/:id/{post,reverse}, ledger, reports/:report, periods}
/api/vendors, /api/vendors/:id/{ledger,statement}, /api/vendor-categories
/api/customers/:id/{ledger,statement}
/api/purchases, /api/purchases/:id/{approve,post,cancel,payments}     (kind=EXPENSE serves /api/expenses)
/api/payments  (direction=RECEIVED|PAID, allocations), /api/payments/:id/reverse
/api/bank-accounts, /api/bank-accounts/:id/{import,statement-lines}, /api/bank-reconciliation/{match,unmatch}
/api/ocr/upload, /api/ocr/:id/{status,extraction,retry,approve}, /api/files/:id
/api/gst/reports/:report
```

Each module has `*.routes.ts` (HTTP only), `*.service.ts` (business rules), `*.schemas.ts` (zod, shared with the web app) and, where queries are heavy, `*.queries.ts`. All posting goes through a single `accounting/engine.ts`, so no route ever writes journal lines itself.

## 13. Navigation

The full list in the brief would give 25+ sidebar items. Proposed grouping, keeping every existing item:

- **Sell:** Dashboard, POS, Proformas, Invoices, Customers, Follow-ups
- **Buy:** Vendors, Purchase Bills, **Scan Invoice** (with a pending-review count), Expenses
- **Money:** Payments & Receipts, Bank & Cash, Reconciliation
- **Accounts:** Accounting Dashboard, Ledgers, Journals & Vouchers, Chart of Accounts, Financial Reports (Trial balance, P&L, Balance sheet, Cash flow, Ageing, GST, Registers)
- **Stock:** Inventory
- **Settings:** with an Accounting tab for financial year, lock date, opening balances and GST rates

"All Parties" is a tab on the Vendors page (Customers | Vendors | All).

## 14. Migration plan for live data

All in one Prisma migration plus one idempotent backfill script, run against a **Neon branch first** (an instant copy of production) and verified there before production.

1. **Additive schema:** new tables and columns. The existing `Payment.documentId` and the document tax columns stay, so the current app keeps working at every step.
2. **Seed** account groups, chart of accounts, vendor categories, sequences, roles and permissions.
3. **Customers:** set `stateCode` from GSTIN where present, otherwise leave it empty. The invoice editor asks for state only when GST applies.
4. **Invoices:** compute and store `placeOfSupply` and the CGST/SGST/IGST split for existing invoices from their stored tax amounts.
5. **Payments:** add `direction = RECEIVED`, `accountId` = default bank (or Cash for `CASH` method) and a number, and create one `PaymentAllocation` per existing payment.
6. **Backfill journals:** post a sales entry for each of the 8 issued invoices (dated issue date) and a receipt entry for each of the 5 payments (dated `paidAt`). Drafts and proformas get none.
7. **Verify:**
   - the trial balance is equal,
   - each customer's ledger balance equals the sum of their invoices' `balanceDue`, and
   - for each invoice, `amountPaid` equals the sum of its allocations.

   The script fails loudly if any of these don't hold.
8. **Opening balances** for bank, cash, stock and vendors are entered by you on the setup screen. They can't be inferred from today's data.

## 15. Hosting impact

- **Render free (512 MB, 0.1 CPU):** PDF rendering happens in the browser, and the server only forwards small page images to Groq. That's network-bound and fits easily. Reports are SQL aggregates and don't load ledgers into memory.
- **Neon free (0.5 GB):** ledger rows and extraction JSON are small and no files are stored, so years of data fit.
- **New secret:** `GROQ_API_KEY` on Render.

## 16. Phase plan and test gates

| Phase | Delivers | Must pass before moving on |
|---|---|---|
| 2 Foundation | schema, CoA, engine (post/reverse/validate), sequences, lock date, audit, ledger queries, journal & CoA screens | DB rejects unbalanced or edited posted entries; concurrent numbering; reversal; trial balance invariant |
| 3 Parties | vendors, customer accounting profile, opening balances, statements | running balance; opening balances; party balance = Σ lines |
| 4 Purchases + OCR | bills/expenses, approval, stock link, browser PDF→image, Groq provider, review UI, duplicates | bill posting; stock moves exactly once on retry or edit; OCR schema validation (recorded Groq responses as fixtures, no live calls in tests); duplicate detection; approve → post |
| 5 Sales + payments | invoice finalise/post/amend, receipts & vendor payments with allocations, notes, backfill of live data | invoice posting idempotent on resend/edit; partial allocation; advances; credit note GST reversal; backfill verification |
| 6 Banking | bank & cash accounts, CSV import, reconciliation | duplicate rows skipped on re-import; matching never alters the ledger |
| 7 GST + reports | GST split reports, TB, P&L, BS, cash flow, ageing, registers, stock valuation | P&L and BS tie out (assets = liabilities + equity); GST report = GST ledger |
| 8 Dashboard & UX | accounting dashboard, ledgers UI polish | figures equal report totals |
| 9 Hardening | permissions matrix, end-to-end flows | full suite green; existing 39 + 29 tests still green |

Existing behaviour stays as-is through every phase: POS, invoices, proformas, payments screen, PDFs, WhatsApp/email, follow-ups and inventory.

## 17. Decisions

| # | Decision | Answer |
|---|---|---|
| 1 | When an invoice posts | On Finalise, or automatically on the first send or first payment |
| 2 | Inventory method | Periodic now, perpetual possible later |
| 3 | File storage | **None.** Extracted details only, with human review before posting |
| 4 | OCR engine | Groq free tier, `qwen/qwen3.8-27b` |
| 5 | Go-live date for opening balances | Books start **2 Dec 2026**; opening balances dated **1 Dec 2026** |
