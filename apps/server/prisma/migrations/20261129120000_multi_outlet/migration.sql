-- CreateEnum
CREATE TYPE "OutletAccess" AS ENUM ('ALL', 'ASSIGNED');

-- CreateEnum
CREATE TYPE "OutletRole" AS ENUM ('MANAGER', 'STAFF');

-- CreateEnum
CREATE TYPE "TransferStatus" AS ENUM ('PENDING', 'APPROVED', 'DISPATCHED', 'RECEIVED', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "MovementType" ADD VALUE 'TRANSFER_OUT';
ALTER TYPE "MovementType" ADD VALUE 'TRANSFER_IN';

-- DropIndex
DROP INDEX "DocumentSequence_type_year_key";

-- AlterTable
ALTER TABLE "Account" ADD COLUMN     "outletId" TEXT;

-- AlterTable
ALTER TABLE "AuditLog" ADD COLUMN     "outletId" TEXT;

-- AlterTable
ALTER TABLE "BusinessSettings" ADD COLUMN     "pan" TEXT;

-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "outletId" TEXT;

-- AlterTable
ALTER TABLE "DocumentSequence" ADD COLUMN     "scope" TEXT NOT NULL DEFAULT '';

-- AlterTable
ALTER TABLE "InventoryMovement" ADD COLUMN     "outletId" TEXT,
ADD COLUMN     "transferId" TEXT;

-- AlterTable
ALTER TABLE "JournalEntry" ADD COLUMN     "outletId" TEXT;

-- AlterTable
ALTER TABLE "OcrDocument" ADD COLUMN     "outletId" TEXT;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "outletId" TEXT;

-- AlterTable
ALTER TABLE "PurchaseBill" ADD COLUMN     "outletId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "outletAccess" "OutletAccess" NOT NULL DEFAULT 'ASSIGNED';

-- CreateTable
CREATE TABLE "Outlet" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT,
    "city" TEXT,
    "state" TEXT,
    "stateCode" TEXT,
    "pincode" TEXT,
    "phone" TEXT,
    "email" TEXT,
    "invoiceSeries" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Outlet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutletMember" (
    "id" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "OutletRole" NOT NULL DEFAULT 'STAFF',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutletMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutletStock" (
    "id" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL DEFAULT 0,
    "lowStockThreshold" DECIMAL(12,3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutletStock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockTransfer" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "fromOutletId" TEXT NOT NULL,
    "toOutletId" TEXT NOT NULL,
    "status" "TransferStatus" NOT NULL DEFAULT 'PENDING',
    "notes" TEXT,
    "createdById" TEXT,
    "approvedById" TEXT,
    "approvedAt" TIMESTAMP(3),
    "dispatchedById" TEXT,
    "dispatchedAt" TIMESTAMP(3),
    "receivedById" TEXT,
    "receivedAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StockTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StockTransferItem" (
    "id" TEXT NOT NULL,
    "transferId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "StockTransferItem_pkey" PRIMARY KEY ("id")
);

-- ─── Backfill: the existing business becomes the first outlet ──────────────
-- Nothing is renumbered, re-dated or re-valued: every existing record is simply
-- attributed to the first outlet.

INSERT INTO "Outlet" ("id", "code", "name", "address", "city", "state", "stateCode", "pincode", "phone", "email", "isActive", "createdAt", "updatedAt")
SELECT 'outlet_' || substr(md5(random()::text || clock_timestamp()::text), 1, 20), 'MAIN', 'Main outlet',
       NULLIF(concat_ws(', ', NULLIF(b."addressLine1", ''), NULLIF(b."addressLine2", '')), ''),
       b."city", b."state",
       CASE WHEN b."gstNumber" ~ '^[0-9]{2}' THEN substr(b."gstNumber", 1, 2) END,
       b."postalCode", b."phone", b."email", true, NOW() AT TIME ZONE 'UTC', NOW() AT TIME ZONE 'UTC'
FROM (SELECT 1) one LEFT JOIN "BusinessSettings" b ON b."id" = 'default';

UPDATE "Document" SET "outletId" = (SELECT "id" FROM "Outlet" WHERE "code" = 'MAIN');
UPDATE "PurchaseBill" SET "outletId" = (SELECT "id" FROM "Outlet" WHERE "code" = 'MAIN');
UPDATE "Payment" p SET "outletId" = COALESCE((SELECT d."outletId" FROM "Document" d WHERE d."id" = p."documentId"), (SELECT "id" FROM "Outlet" WHERE "code" = 'MAIN'));
UPDATE "InventoryMovement" SET "outletId" = (SELECT "id" FROM "Outlet" WHERE "code" = 'MAIN');
UPDATE "OcrDocument" SET "outletId" = (SELECT "id" FROM "Outlet" WHERE "code" = 'MAIN');

ALTER TABLE "Document" ALTER COLUMN "outletId" SET NOT NULL;
ALTER TABLE "PurchaseBill" ALTER COLUMN "outletId" SET NOT NULL;
ALTER TABLE "Payment" ALTER COLUMN "outletId" SET NOT NULL;
ALTER TABLE "InventoryMovement" ALTER COLUMN "outletId" SET NOT NULL;

-- Stock on hand moves to the first outlet unchanged (the product total stays the organisation total).
INSERT INTO "OutletStock" ("id", "outletId", "productId", "quantity", "lowStockThreshold", "updatedAt")
SELECT 'ostk_' || substr(md5(p."id" || random()::text), 1, 20), o."id", p."id", p."stockQuantity", p."lowStockThreshold", NOW() AT TIME ZONE 'UTC'
FROM "Product" p CROSS JOIN "Outlet" o
WHERE o."code" = 'MAIN' AND (p."trackStock" OR p."stockQuantity" <> 0);

-- The cash till belongs to the first outlet; bank accounts stay shared.
UPDATE "Account" SET "outletId" = (SELECT "id" FROM "Outlet" WHERE "code" = 'MAIN') WHERE "kind" = 'CASH';

-- Everyone who can sign in today keeps seeing everything (owners/admins see all
-- outlets). New users default to ASSIGNED and see only outlets they're added to.
UPDATE "User" SET "outletAccess" = 'ALL';

-- Journal entries take the outlet of the document, bill or payment behind them.
-- Posted entries are immutable, so the guard is lifted for this one backfill only.
ALTER TABLE "JournalEntry" DISABLE TRIGGER USER;
UPDATE "JournalEntry" e SET "outletId" = d."outletId" FROM "Document" d WHERE e."sourceType" = 'document' AND e."sourceId" = d."id";
UPDATE "JournalEntry" e SET "outletId" = b."outletId" FROM "PurchaseBill" b WHERE e."sourceType" = 'purchaseBill' AND e."sourceId" = b."id";
UPDATE "JournalEntry" e SET "outletId" = p."outletId" FROM "Payment" p WHERE e."sourceType" = 'payment' AND e."sourceId" = p."id";
UPDATE "JournalEntry" e SET "outletId" = a."outletId" FROM "Account" a WHERE e."sourceType" = 'opening' AND e."sourceId" = 'account:' || a."id" AND a."outletId" IS NOT NULL;
UPDATE "JournalEntry" r SET "outletId" = o."outletId" FROM "JournalEntry" o WHERE r."reversalOfId" = o."id" AND o."outletId" IS NOT NULL;
ALTER TABLE "JournalEntry" ENABLE TRIGGER USER;

-- The outlet of a posted entry is as fixed as its lines.
CREATE OR REPLACE FUNCTION accounting_protect_entry() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'DRAFT' THEN
      RAISE EXCEPTION 'Posted journal entry % can''t be deleted; reverse it instead', OLD."number" USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD."status" = 'DRAFT' THEN
    RETURN NEW;
  END IF;
  IF OLD."status" = 'POSTED' AND NEW."status" = 'REVERSED'
     AND NEW."number" IS NOT DISTINCT FROM OLD."number"
     AND NEW."voucherType" = OLD."voucherType"
     AND NEW."date" = OLD."date"
     AND NEW."narration" IS NOT DISTINCT FROM OLD."narration"
     AND NEW."reference" IS NOT DISTINCT FROM OLD."reference"
     AND NEW."sourceType" IS NOT DISTINCT FROM OLD."sourceType"
     AND NEW."sourceId" IS NOT DISTINCT FROM OLD."sourceId"
     AND NEW."reversalOfId" IS NOT DISTINCT FROM OLD."reversalOfId"
     AND NEW."outletId" IS NOT DISTINCT FROM OLD."outletId"
     AND NEW."totalDebit" = OLD."totalDebit"
     AND NEW."totalCredit" = OLD."totalCredit"
     AND NEW."createdById" IS NOT DISTINCT FROM OLD."createdById"
     AND NEW."postedById" IS NOT DISTINCT FROM OLD."postedById"
     AND NEW."postedAt" IS NOT DISTINCT FROM OLD."postedAt"
     AND NEW."createdAt" = OLD."createdAt"
     AND EXISTS (SELECT 1 FROM "JournalEntry" r WHERE r."reversalOfId" = OLD."id") THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Posted journal entry % can''t be changed; reverse it and post a correction', OLD."number" USING ERRCODE = 'integrity_constraint_violation';
END
$$ LANGUAGE plpgsql;

-- Transfers move stock between two different outlets, in positive quantities.
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_distinct_outlets" CHECK ("fromOutletId" <> "toOutletId");
ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_quantity_positive" CHECK ("quantity" > 0);
ALTER TABLE "OutletMember" ADD CONSTRAINT "OutletMember_role_check" CHECK ("role" IN ('MANAGER', 'STAFF'));

-- CreateIndex
CREATE UNIQUE INDEX "Outlet_code_key" ON "Outlet"("code");

-- CreateIndex
CREATE INDEX "Outlet_isActive_idx" ON "Outlet"("isActive");

-- CreateIndex
CREATE INDEX "OutletMember_userId_idx" ON "OutletMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "OutletMember_outletId_userId_key" ON "OutletMember"("outletId", "userId");

-- CreateIndex
CREATE INDEX "OutletStock_productId_idx" ON "OutletStock"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "OutletStock_outletId_productId_key" ON "OutletStock"("outletId", "productId");

-- CreateIndex
CREATE UNIQUE INDEX "StockTransfer_number_key" ON "StockTransfer"("number");

-- CreateIndex
CREATE INDEX "StockTransfer_fromOutletId_status_idx" ON "StockTransfer"("fromOutletId", "status");

-- CreateIndex
CREATE INDEX "StockTransfer_toOutletId_status_idx" ON "StockTransfer"("toOutletId", "status");

-- CreateIndex
CREATE INDEX "StockTransfer_status_createdAt_idx" ON "StockTransfer"("status", "createdAt");

-- CreateIndex
CREATE INDEX "StockTransferItem_transferId_idx" ON "StockTransferItem"("transferId");

-- CreateIndex
CREATE INDEX "StockTransferItem_productId_idx" ON "StockTransferItem"("productId");

-- CreateIndex
CREATE INDEX "AuditLog_outletId_createdAt_idx" ON "AuditLog"("outletId", "createdAt");

-- CreateIndex
CREATE INDEX "Document_outletId_issueDate_idx" ON "Document"("outletId", "issueDate");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentSequence_type_year_scope_key" ON "DocumentSequence"("type", "year", "scope");

-- CreateIndex
CREATE INDEX "InventoryMovement_outletId_productId_createdAt_idx" ON "InventoryMovement"("outletId", "productId", "createdAt");

-- CreateIndex
CREATE INDEX "InventoryMovement_transferId_idx" ON "InventoryMovement"("transferId");

-- CreateIndex
CREATE INDEX "JournalEntry_outletId_date_idx" ON "JournalEntry"("outletId", "date");

-- CreateIndex
CREATE INDEX "Payment_outletId_paidAt_idx" ON "Payment"("outletId", "paidAt");

-- CreateIndex
CREATE INDEX "PurchaseBill_outletId_billDate_idx" ON "PurchaseBill"("outletId", "billDate");

-- AddForeignKey
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryMovement" ADD CONSTRAINT "InventoryMovement_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "StockTransfer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Account" ADD CONSTRAINT "Account_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseBill" ADD CONSTRAINT "PurchaseBill_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutletMember" ADD CONSTRAINT "OutletMember_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutletMember" ADD CONSTRAINT "OutletMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutletStock" ADD CONSTRAINT "OutletStock_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutletStock" ADD CONSTRAINT "OutletStock_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_fromOutletId_fkey" FOREIGN KEY ("fromOutletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_toOutletId_fkey" FOREIGN KEY ("toOutletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_dispatchedById_fkey" FOREIGN KEY ("dispatchedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_receivedById_fkey" FOREIGN KEY ("receivedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "StockTransfer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

