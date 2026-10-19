-- CreateEnum
CREATE TYPE "AccountNature" AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE');

-- CreateEnum
CREATE TYPE "AccountKind" AS ENUM ('GENERAL', 'BANK', 'CASH', 'RECEIVABLE', 'PAYABLE', 'STOCK', 'SALES', 'PURCHASES', 'TAX_INPUT_CGST', 'TAX_INPUT_SGST', 'TAX_INPUT_IGST', 'TAX_OUTPUT_CGST', 'TAX_OUTPUT_SGST', 'TAX_OUTPUT_IGST', 'ROUND_OFF', 'OPENING_BALANCE');

-- CreateEnum
CREATE TYPE "VoucherType" AS ENUM ('SALES', 'PURCHASE', 'PAYMENT', 'RECEIPT', 'CONTRA', 'JOURNAL', 'CREDIT_NOTE', 'DEBIT_NOTE', 'EXPENSE', 'OPENING');

-- CreateEnum
CREATE TYPE "EntryStatus" AS ENUM ('DRAFT', 'POSTED', 'REVERSED');

-- CreateTable
CREATE TABLE "AccountGroup" (
    "id" TEXT NOT NULL,
    "key" TEXT,
    "name" TEXT NOT NULL,
    "nature" "AccountNature" NOT NULL,
    "parentId" TEXT,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Account" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "nature" "AccountNature" NOT NULL,
    "kind" "AccountKind" NOT NULL DEFAULT 'GENERAL',
    "systemKey" TEXT,
    "description" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JournalEntry" (
    "id" TEXT NOT NULL,
    "number" TEXT,
    "voucherType" "VoucherType" NOT NULL,
    "date" DATE NOT NULL,
    "status" "EntryStatus" NOT NULL DEFAULT 'DRAFT',
    "narration" TEXT,
    "reference" TEXT,
    "sourceType" TEXT,
    "sourceId" TEXT,
    "reversalOfId" TEXT,
    "totalDebit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "totalCredit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "postedById" TEXT,
    "postedAt" TIMESTAMP(3),
    "reversedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "JournalEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JournalLine" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "accountId" TEXT NOT NULL,
    "debit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "credit" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "customerId" TEXT,
    "vendorId" TEXT,
    "documentId" TEXT,
    "purchaseBillId" TEXT,
    "paymentId" TEXT,
    "narration" TEXT,

    CONSTRAINT "JournalLine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VoucherSequence" (
    "series" TEXT NOT NULL,
    "fyStart" INTEGER NOT NULL,
    "lastValue" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VoucherSequence_pkey" PRIMARY KEY ("series","fyStart")
);

-- CreateTable
CREATE TABLE "AccountingSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "fyStartMonth" INTEGER NOT NULL DEFAULT 4,
    "lockedThrough" DATE,
    "booksFrom" DATE,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AccountingSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "userId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AccountGroup_key_key" ON "AccountGroup"("key");

-- CreateIndex
CREATE INDEX "AccountGroup_parentId_idx" ON "AccountGroup"("parentId");

-- CreateIndex
CREATE UNIQUE INDEX "Account_code_key" ON "Account"("code");

-- CreateIndex
CREATE UNIQUE INDEX "Account_systemKey_key" ON "Account"("systemKey");

-- CreateIndex
CREATE INDEX "Account_groupId_idx" ON "Account"("groupId");

-- CreateIndex
CREATE INDEX "Account_nature_active_idx" ON "Account"("nature", "active");

-- CreateIndex
CREATE INDEX "Account_kind_idx" ON "Account"("kind");

-- CreateIndex
CREATE UNIQUE INDEX "JournalEntry_number_key" ON "JournalEntry"("number");

-- CreateIndex
CREATE UNIQUE INDEX "JournalEntry_reversalOfId_key" ON "JournalEntry"("reversalOfId");

-- CreateIndex
CREATE INDEX "JournalEntry_date_idx" ON "JournalEntry"("date");

-- CreateIndex
CREATE INDEX "JournalEntry_status_date_idx" ON "JournalEntry"("status", "date");

-- CreateIndex
CREATE INDEX "JournalEntry_voucherType_date_idx" ON "JournalEntry"("voucherType", "date");

-- CreateIndex
CREATE INDEX "JournalEntry_sourceType_sourceId_idx" ON "JournalEntry"("sourceType", "sourceId");

-- CreateIndex
CREATE INDEX "JournalLine_entryId_position_idx" ON "JournalLine"("entryId", "position");

-- CreateIndex
CREATE INDEX "JournalLine_accountId_idx" ON "JournalLine"("accountId");

-- CreateIndex
CREATE INDEX "JournalLine_customerId_idx" ON "JournalLine"("customerId");

-- CreateIndex
CREATE INDEX "JournalLine_vendorId_idx" ON "JournalLine"("vendorId");

-- CreateIndex
CREATE INDEX "JournalLine_documentId_idx" ON "JournalLine"("documentId");

-- CreateIndex
CREATE INDEX "AuditLog_entityType_entityId_idx" ON "AuditLog"("entityType", "entityId");

-- CreateIndex
CREATE INDEX "AuditLog_createdAt_idx" ON "AuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_userId_createdAt_idx" ON "AuditLog"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "AccountGroup" ADD CONSTRAINT "AccountGroup_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "AccountGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Account" ADD CONSTRAINT "Account_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "AccountGroup"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "JournalEntry"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_postedById_fkey" FOREIGN KEY ("postedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "JournalEntry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ─── Accounting guards (beyond what Prisma can express) ─────────────────────
-- The service validates everything first; these make the rules impossible to
-- break even by a bug or a manual SQL session.

-- A line is a debit or a credit: never both, never neither, never negative.
ALTER TABLE "JournalLine" ADD CONSTRAINT "JournalLine_one_side_chk"
  CHECK ("debit" >= 0 AND "credit" >= 0 AND (("debit" = 0) <> ("credit" = 0)));
ALTER TABLE "JournalEntry" ADD CONSTRAINT "JournalEntry_totals_chk"
  CHECK ("totalDebit" >= 0 AND "totalCredit" >= 0);

-- One active posted entry per business source (invoice, bill, payment...):
-- retries, resends and double clicks can never post the same thing twice.
-- A reversed original (status REVERSED) and reversal entries (reversalOfId set)
-- don't count, so an amended source can be re-posted after its reversal.
CREATE UNIQUE INDEX "JournalEntry_active_source_key" ON "JournalEntry"("sourceType", "sourceId")
  WHERE "status" = 'POSTED' AND "reversalOfId" IS NULL AND "sourceId" IS NOT NULL;

-- A posted entry must balance, have at least two lines and match its stored totals.
-- Deferred to commit so an entry and its lines can be written in any order.
CREATE FUNCTION accounting_check_balanced() RETURNS trigger AS $$
DECLARE
  eid TEXT;
  st "EntryStatus";
  td NUMERIC;
  tc NUMERIC;
  d NUMERIC;
  c NUMERIC;
  n INT;
BEGIN
  IF TG_TABLE_NAME = 'JournalEntry' THEN
    eid := NEW."id";
  ELSIF TG_OP = 'DELETE' THEN
    eid := OLD."entryId";
  ELSE
    eid := NEW."entryId";
  END IF;
  SELECT "status", "totalDebit", "totalCredit" INTO st, td, tc FROM "JournalEntry" WHERE "id" = eid;
  IF NOT FOUND OR st = 'DRAFT' THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(SUM("debit"), 0), COALESCE(SUM("credit"), 0), COUNT(*) INTO d, c, n
    FROM "JournalLine" WHERE "entryId" = eid;
  IF n < 2 THEN
    RAISE EXCEPTION 'Journal entry % needs at least two lines', eid USING ERRCODE = 'check_violation';
  END IF;
  IF d <> c THEN
    RAISE EXCEPTION 'Journal entry % is unbalanced: debits % <> credits %', eid, d, c USING ERRCODE = 'check_violation';
  END IF;
  IF d = 0 THEN
    RAISE EXCEPTION 'Journal entry % has no amount', eid USING ERRCODE = 'check_violation';
  END IF;
  IF td <> d OR tc <> c THEN
    RAISE EXCEPTION 'Journal entry % totals (% / %) don''t match its lines (% / %)', eid, td, tc, d, c USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "JournalEntry_balanced"
  AFTER INSERT OR UPDATE ON "JournalEntry"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION accounting_check_balanced();
CREATE CONSTRAINT TRIGGER "JournalLine_balanced"
  AFTER INSERT OR UPDATE OR DELETE ON "JournalLine"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION accounting_check_balanced();

-- Posted entries are immutable. The only allowed change is POSTED -> REVERSED
-- (setting reversedAt), and only once a reversal entry pointing at it exists.
CREATE FUNCTION accounting_protect_entry() RETURNS trigger AS $$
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

CREATE TRIGGER "JournalEntry_protect"
  BEFORE UPDATE OR DELETE ON "JournalEntry"
  FOR EACH ROW EXECUTE FUNCTION accounting_protect_entry();

-- Lines of a posted (or reversed) entry can't be added, changed or removed.
CREATE FUNCTION accounting_protect_line() RETURNS trigger AS $$
DECLARE
  st "EntryStatus";
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT "status" INTO st FROM "JournalEntry" WHERE "id" = OLD."entryId";
    IF FOUND AND st <> 'DRAFT' THEN
      RAISE EXCEPTION 'Lines of a posted journal entry can''t be changed' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT "status" INTO st FROM "JournalEntry" WHERE "id" = NEW."entryId";
    IF FOUND AND st <> 'DRAFT' THEN
      RAISE EXCEPTION 'Lines can''t be added to a posted journal entry' USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
  END IF;
  RETURN OLD;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "JournalLine_protect"
  BEFORE INSERT OR UPDATE OR DELETE ON "JournalLine"
  FOR EACH ROW EXECUTE FUNCTION accounting_protect_line();

-- The audit log is append-only.
CREATE FUNCTION accounting_protect_audit() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Audit log entries can''t be changed or deleted' USING ERRCODE = 'integrity_constraint_violation';
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AuditLog_append_only"
  BEFORE UPDATE OR DELETE ON "AuditLog"
  FOR EACH ROW EXECUTE FUNCTION accounting_protect_audit();
