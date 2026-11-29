-- Earlier unpaid invoices shown on a later bill ("previous outstanding"). Additive only.

-- CreateTable
CREATE TABLE "DocumentPreviousDue" (
    "id" TEXT NOT NULL,
    "billId" TEXT NOT NULL,
    "dueDocumentId" TEXT NOT NULL,
    "balanceAtBill" DECIMAL(14,2) NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentPreviousDue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DocumentPreviousDue_dueDocumentId_idx" ON "DocumentPreviousDue"("dueDocumentId");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentPreviousDue_billId_dueDocumentId_key" ON "DocumentPreviousDue"("billId", "dueDocumentId");

-- AddForeignKey
ALTER TABLE "DocumentPreviousDue" ADD CONSTRAINT "DocumentPreviousDue_billId_fkey" FOREIGN KEY ("billId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentPreviousDue" ADD CONSTRAINT "DocumentPreviousDue_dueDocumentId_fkey" FOREIGN KEY ("dueDocumentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;
