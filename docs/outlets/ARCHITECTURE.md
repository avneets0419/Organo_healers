# Multi-outlet: architecture

Status: **built** (29 Nov 2026). Migration `20261129120000_multi_outlet`. Server 99 tests (15 new in `tests/outlets.test.ts`), shared 37.

Organo Healers is one legal business (one legal name, one GSTIN, one PAN) with several outlets. Customers, vendors, products, the chart of accounts and the books are shared. Each outlet has its own stock, sales, purchases, expenses, payments, cash and team.

## A. What existed (audit summary)

- **Single tenant.** One business row, `BusinessSettings`, holds identity, numbering and defaults. There is no organisation table and no tenant column anywhere.
- **Auth.** JWT cookie, then `loadUser` caches the user, then `requirePermission`. Roles are permission lists: owner `*`, manager, sales, inventory, accountant, viewer.
- **Stock.** `Product.stockQuantity` was one number. Every change went through `recordMovement` (`InventoryMovement` ledger). Invoices, credit notes and bills reconcile stock idempotently.
- **Books.** A double-entry engine with DB guards. Every invoice, bill or payment has one active posting, found by `sourceType`/`sourceId`. Reports are summed from journal lines.
- **Numbering.** `DocumentSequence` per (type, year). GST invoice numbers are unique within the year.

## B. Models changed

| Model | Change |
|---|---|
| `BusinessSettings` | `pan` added. This row *is* the organisation (see Decision 1). |
| `User` | `outletAccess` ALL / ASSIGNED, plus memberships. |
| `Document` | `outletId` (required): where the sale happened. |
| `PurchaseBill` | `outletId` (required): the receiving outlet. |
| `Payment` | `outletId` (required): whose till or account. |
| `InventoryMovement` | `outletId` (required); `balanceAfter` is now the outlet's balance; `transferId`. |
| `JournalEntry` | `outletId` (nullable): outlet dimension / cost centre. Null means organisation level. |
| `Account` | `outletId` (nullable): an outlet's own cash till or bank account. |
| `AuditLog` | `outletId` (nullable). |
| `OcrDocument` | `outletId` (nullable). |
| `DocumentSequence` | `scope`; unique key is now (type, year, scope). |
| `MovementType` | `TRANSFER_OUT`, `TRANSFER_IN` added. |

## C. New models

- `Outlet` (code unique, address, state, contacts, optional `invoiceSeries`, `isActive`)
- `OutletMember` (outlet, user, role MANAGER/STAFF, active; unique per outlet and user)
- `OutletStock` (outlet, product, quantity, own low-stock level; unique per outlet and product)
- `StockTransfer`, `StockTransferItem`

## D. API

New:
- `GET /outlets`, `GET /outlets/directory`, `POST /outlets`, `GET|PATCH /outlets/:id`, `PATCH /outlets/:id/status`
- `GET|POST /outlets/:id/members`, `PATCH|DELETE /outlets/:id/members/:memberId`
- `GET|PATCH /organizations/current` (reads and writes the identity fields of `BusinessSettings`)
- `GET|POST /stock-transfers`, `GET /stock-transfers/:id`, `POST /stock-transfers/:id/{approve,dispatch,receive,cancel}`
- `GET /reports/outlets`, `GET /reports/consolidated`
- `PATCH /products/:id/outlets/:outletId` (an outlet's low-stock level)

Changed (scoped or attributed): documents, messaging (PDF, send), payments, purchases, OCR, inventory, products, dashboard, sales reports, accounting (journals, ledger, trial balance, every report, dashboard), opening balances, banking, customers, vendors, search, activities, users, and `GET /auth/me` (now returns `allOutlets` and `outlets`).

## E. Frontend

- **Header outlet switcher** (`components/shell/outlet-switcher.tsx`). "All outlets" is offered only to people who see every outlet. The choice is remembered per person on the device and sent as `x-outlet-id`; switching refetches every query.
- **Settings › Outlets:** list, add or edit, deactivate, manager and team.
- **Users & roles:** outlet access, a new person's outlet, and permission labels.
- **Stock transfers** (`/inventory/transfers`, plus detail): list, create, approve, dispatch, receive, cancel, with a progress timeline and the stock movements.
- **Inventory:** stock for the outlet in view, or per-outlet breakdown under All outlets; a "Stock by outlet" card with editable low-stock levels; the outlet on each movement.
- **Dashboards and reports:** a scope label ("All outlets · consolidated" or "X only"); an "Outlets compared" table on the overview.
- **Forms:** POS, bills, payments, stock adjustments, new products and invoice scans pick an outlet when "All outlets" is in view. The bank account list offers only that outlet's accounts and shared ones.
- **Opening balances:** "Stock by outlet" tab. Journal editor: outlet field.
- **Invoices:** outlet shown on lists and detail; the PDF shows the outlet as place of business.

## F. Migration (backward compatible, no data rewritten)

1. Create the outlet tables. Add new columns as **nullable**.
2. Insert **one** outlet, code `MAIN`, copying the business address.
3. Attribute every document, bill, movement and scan to it. Payments take their invoice's outlet. Stock moves into `OutletStock` unchanged, and the product total still equals the sum. The cash account belongs to MAIN; bank accounts stay shared.
4. Make the required columns NOT NULL.
5. Every existing user gets `outletAccess = ALL`, so nobody loses access. New users default to ASSIGNED.
6. Journal entries take their source's outlet:
   - The immutability trigger is disabled for this one statement block, then re-enabled.
   - The trigger is redefined so a posted entry's outlet can never change afterwards.
   - Reversals follow the entry they reverse.
7. Add CHECKs: a transfer's two outlets differ, and quantities are positive.

No amount, date or number changes. Nothing is deleted. The migration's `INSERT`s use UTC timestamps.

## G. Decisions

1. **No separate Organisation table.** The app serves one legal entity, and `BusinessSettings` already holds its identity. A second table would duplicate it, and an `organizationId` on every row would be a column that never varies. `GET|PATCH /organizations/current` exposes it under that name. Turning this into true multi-tenancy later means adding a tenant column; nothing here prevents it.
2. **Roles are reused.** Org-level role = the existing `Role`; the outlet role is MANAGER/STAFF on `OutletMember`.
   - Owner always sees everything.
   - Admin is a new role, with outlets, users and transfers, but no accounting settings.
   - New owners, admins and accountants default to all outlets.
   - Managers get `transfers:write`; only `transfers:approve` approves.
3. **Server-side scope everywhere.** `lib/outlets.ts` is the single place that:
   - resolves what a request may see (`requestScope`, `scopeWhere`, `scopeSql`)
   - resolves where a write goes (`resolveWriteOutlet`: access and active checks)
   - 404s on other outlets' ids (`outletParamGuard`).
   A forged header, query or body outlet returns 403; a guessed id returns 404.
4. **Stock.** `recordMovement` updates `OutletStock` and the product total in one transaction. Document and bill stock sync are keyed by (outlet, product), so they stay idempotent. Stock can't go to another outlet except by transfer. A document or bill can't be moved to another outlet after creation.
5. **Transfers.** No sale, purchase, GST or journal entry: the stock stays the business's asset.
   - Stock leaves on dispatch and arrives on receipt.
   - Each step is `UPDATE … WHERE status = expected` in the same transaction as its movements.
   - The source rows are locked and checked for enough stock.
   - Cancelling in transit returns the goods.
   - Closing stock for the whole business includes goods in transit.
6. **Accounting.** One chart of accounts and one set of books, with an outlet dimension per entry.
   - An entry belongs to one outlet, so each outlet's trial balance balances on its own.
   - Outlets add up to the business except for organisation-level entries. These are customer and vendor openings, shared-account vouchers, and manual journals without an outlet. They appear once, in the consolidated view.
   - Receivables and payables are never duplicated.
   - Outlet staff see only their outlets' entries, and no org-level ones.
   - GST is filed once for the GSTIN. The GST summary under an outlet says it's that outlet's share.
7. **Opening balances (Phase 3).** Dated 1 Dec 2026, books from 2 Dec 2026 (unchanged).
   - Stock is entered per outlet (`stock:<outletId>`).
   - An outlet's till or bank opening carries that outlet.
   - Customers, vendors, capital and shared accounts stay at organisation level.
   - Only people who see every outlet can set them.
8. **Invoice numbering.** Default: the existing single series continues (INV-2026-…), so numbers stay unique for the GSTIN.
   - An outlet can have its own series (`invoiceSeries` "B2" gives INVB2-2026-0001, at most 15 characters, within GST's 16).
   - The series is fixed once that outlet has issued a GST document, and series can't collide.
   - GST lets one GSTIN keep several series, provided each is consecutive and unique within the financial year. Confirm with your accountant before turning on outlet series.
9. **Deactivated outlets** take no new invoices, bills, movements, adjustments, scans or transfers; their history and reports stay.
   - Dues on their existing invoices can still be collected (`recordInvoicePayment` uses the invoice's outlet without the active check), because closing a branch shouldn't block collecting its money.
   - The last active outlet can't be deactivated, nor one with open transfers.
10. **Place of business.** The invoice keeps the legal name and GSTIN. Its business snapshot records the outlet, and the PDF adds "Place of business: …" when the outlet's address differs from the registered one.

## H. Risks and compatibility

- **Existing data:** one outlet; same numbers, dates and amounts. Every existing user keeps full access. Single-outlet businesses see no new UI: the switcher, outlet labels and pickers appear only with two or more outlets.
- **Outlet profit vs business profit:** periodic COGS per outlet uses that outlet's closing stock. Goods in transit and organisation-level entries show as a separate line in `/reports/consolidated`, so the totals reconcile.
- **Receipts at another outlet:** a payment belongs to the outlet whose till took it. Invoice payments take the invoice's outlet, which keeps outlet receivables meaningful.
- **Deploy:** `prisma migrate deploy` runs on Render's start. The backfill runs once and is safe on an empty or populated database.

## Tests (`apps/server/tests/outlets.test.ts`)

1. Owner sees all outlets.
2. Manager sees only theirs.
3. URL, header and body tampering are refused.
4. Stock is per outlet, and totals equal the sum.
5. Transfer dispatch and receive move stock with no posting.
6. Double or concurrent dispatch and receive are refused; insufficient stock is refused; cancelling in transit returns the goods.
7. and 8. Shared customer; history carries the outlet; a manager sees only their outlet's history.
9. Consolidated sales = sum of outlets (outlet report, dashboard).
10. Outlet reports are outlet-only.
11. Outlet series numbering; a document can't move outlet.
12. PDF renders with place of business.
13. Postings carry the outlet; trial balances balance per outlet and in total; P&L sums.
14. Per-outlet opening stock; customer openings at business level; managers can't set openings.
15. Deactivated outlet refuses new transactions; the last outlet can't be deactivated.

Plus: audit log entries for outlet, member, transfer and stock actions. The previous 84 tests still pass, covering invoices, PDF and accounting.
