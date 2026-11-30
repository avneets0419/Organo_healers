-- CreateEnum
CREATE TYPE "LabourType" AS ENUM ('REGULAR', 'OCCASIONAL');

-- CreateEnum
CREATE TYPE "LabourWageType" AS ENUM ('DAILY', 'MONTHLY');

-- CreateEnum
CREATE TYPE "LabourPayFrequency" AS ENUM ('WEEKLY', 'FORTNIGHTLY', 'MONTHLY', 'PER_JOB');

-- CreateEnum
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'ABSENT', 'HALF_DAY', 'PAID_LEAVE', 'UNPAID_LEAVE', 'WEEKLY_OFF', 'HOLIDAY');

-- CreateEnum
CREATE TYPE "LabourJobWageType" AS ENUM ('PER_PERSON', 'PER_DAY', 'PER_JOB', 'HOURLY');

-- CreateEnum
CREATE TYPE "LabourJobStatus" AS ENUM ('DRAFT', 'ASSIGNED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LabourPayrollStatus" AS ENUM ('APPROVED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "LabourPaymentKind" AS ENUM ('WAGE', 'ADVANCE');

-- CreateTable
CREATE TABLE "LabourSettings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "standardHours" DECIMAL(5,2) NOT NULL DEFAULT 8,
    "halfDayMultiplier" DECIMAL(5,4) NOT NULL DEFAULT 0.5,
    "overtimeMultiplier" DECIMAL(5,4) NOT NULL DEFAULT 1,
    "weeklyOffPaid" BOOLEAN NOT NULL DEFAULT false,
    "holidayPaid" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LabourSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LabourWorker" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT,
    "address" TEXT,
    "type" "LabourType" NOT NULL,
    "designation" TEXT,
    "joiningDate" DATE,
    "photoUrl" TEXT,
    "wageType" "LabourWageType" NOT NULL DEFAULT 'DAILY',
    "wageRate" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "payFrequency" "LabourPayFrequency" NOT NULL DEFAULT 'MONTHLY',
    "outletId" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LabourWorker_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LabourAttendance" (
    "id" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "status" "AttendanceStatus" NOT NULL,
    "inTime" TEXT,
    "outTime" TEXT,
    "overtimeHours" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "dayRate" DECIMAL(12,2) NOT NULL,
    "dayFactor" DECIMAL(5,4) NOT NULL,
    "overtimeAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "wageAmount" DECIMAL(12,2) NOT NULL,
    "remarks" TEXT,
    "payrollId" TEXT,
    "markedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LabourAttendance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LabourJob" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "outletId" TEXT NOT NULL,
    "customerId" TEXT,
    "documentId" TEXT,
    "location" TEXT,
    "wageType" "LabourJobWageType" NOT NULL DEFAULT 'PER_PERSON',
    "extraExpenses" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "status" "LabourJobStatus" NOT NULL DEFAULT 'ASSIGNED',
    "remarks" TEXT,
    "completedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LabourJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LabourJobWorker" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "rate" DECIMAL(12,2) NOT NULL,
    "units" DECIMAL(8,2) NOT NULL DEFAULT 1,
    "amount" DECIMAL(12,2) NOT NULL,
    "remarks" TEXT,

    CONSTRAINT "LabourJobWorker_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LabourPayroll" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "periodFrom" DATE NOT NULL,
    "periodTo" DATE NOT NULL,
    "status" "LabourPayrollStatus" NOT NULL DEFAULT 'APPROVED',
    "basic" DECIMAL(12,2) NOT NULL,
    "overtime" DECIMAL(12,2) NOT NULL,
    "allowances" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "deductions" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "total" DECIMAL(12,2) NOT NULL,
    "summary" JSONB NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedById" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "cancelReason" TEXT,

    CONSTRAINT "LabourPayroll_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LabourPayment" (
    "id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "kind" "LabourPaymentKind" NOT NULL,
    "workerId" TEXT NOT NULL,
    "outletId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "paidAt" DATE NOT NULL,
    "recordedById" TEXT,
    "voidedAt" TIMESTAMP(3),
    "voidReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LabourPayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LabourPaymentAllocation" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "payrollId" TEXT,
    "jobWorkerId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LabourPaymentAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LabourWorker_code_key" ON "LabourWorker"("code");

-- CreateIndex
CREATE INDEX "LabourWorker_outletId_active_idx" ON "LabourWorker"("outletId", "active");

-- CreateIndex
CREATE INDEX "LabourWorker_type_active_idx" ON "LabourWorker"("type", "active");

-- CreateIndex
CREATE INDEX "LabourAttendance_outletId_date_idx" ON "LabourAttendance"("outletId", "date");

-- CreateIndex
CREATE INDEX "LabourAttendance_payrollId_idx" ON "LabourAttendance"("payrollId");

-- CreateIndex
CREATE UNIQUE INDEX "LabourAttendance_workerId_date_key" ON "LabourAttendance"("workerId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "LabourJob_number_key" ON "LabourJob"("number");

-- CreateIndex
CREATE INDEX "LabourJob_outletId_date_idx" ON "LabourJob"("outletId", "date");

-- CreateIndex
CREATE INDEX "LabourJob_status_idx" ON "LabourJob"("status");

-- CreateIndex
CREATE INDEX "LabourJob_customerId_idx" ON "LabourJob"("customerId");

-- CreateIndex
CREATE INDEX "LabourJobWorker_workerId_idx" ON "LabourJobWorker"("workerId");

-- CreateIndex
CREATE UNIQUE INDEX "LabourJobWorker_jobId_workerId_key" ON "LabourJobWorker"("jobId", "workerId");

-- CreateIndex
CREATE UNIQUE INDEX "LabourPayroll_number_key" ON "LabourPayroll"("number");

-- CreateIndex
CREATE INDEX "LabourPayroll_workerId_outletId_periodFrom_idx" ON "LabourPayroll"("workerId", "outletId", "periodFrom");

-- CreateIndex
CREATE INDEX "LabourPayroll_outletId_periodTo_idx" ON "LabourPayroll"("outletId", "periodTo");

-- CreateIndex
CREATE UNIQUE INDEX "LabourPayment_number_key" ON "LabourPayment"("number");

-- CreateIndex
CREATE UNIQUE INDEX "LabourPayment_idempotencyKey_key" ON "LabourPayment"("idempotencyKey");

-- CreateIndex
CREATE INDEX "LabourPayment_workerId_paidAt_idx" ON "LabourPayment"("workerId", "paidAt");

-- CreateIndex
CREATE INDEX "LabourPayment_outletId_paidAt_idx" ON "LabourPayment"("outletId", "paidAt");

-- CreateIndex
CREATE INDEX "LabourPaymentAllocation_paymentId_idx" ON "LabourPaymentAllocation"("paymentId");

-- CreateIndex
CREATE INDEX "LabourPaymentAllocation_payrollId_idx" ON "LabourPaymentAllocation"("payrollId");

-- CreateIndex
CREATE INDEX "LabourPaymentAllocation_jobWorkerId_idx" ON "LabourPaymentAllocation"("jobWorkerId");

-- AddForeignKey
ALTER TABLE "LabourWorker" ADD CONSTRAINT "LabourWorker_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourAttendance" ADD CONSTRAINT "LabourAttendance_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "LabourWorker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourAttendance" ADD CONSTRAINT "LabourAttendance_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourAttendance" ADD CONSTRAINT "LabourAttendance_payrollId_fkey" FOREIGN KEY ("payrollId") REFERENCES "LabourPayroll"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourJob" ADD CONSTRAINT "LabourJob_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourJob" ADD CONSTRAINT "LabourJob_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourJob" ADD CONSTRAINT "LabourJob_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourJobWorker" ADD CONSTRAINT "LabourJobWorker_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "LabourJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourJobWorker" ADD CONSTRAINT "LabourJobWorker_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "LabourWorker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPayroll" ADD CONSTRAINT "LabourPayroll_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "LabourWorker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPayroll" ADD CONSTRAINT "LabourPayroll_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPayment" ADD CONSTRAINT "LabourPayment_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "LabourWorker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPayment" ADD CONSTRAINT "LabourPayment_outletId_fkey" FOREIGN KEY ("outletId") REFERENCES "Outlet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPayment" ADD CONSTRAINT "LabourPayment_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPaymentAllocation" ADD CONSTRAINT "LabourPaymentAllocation_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "LabourPayment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPaymentAllocation" ADD CONSTRAINT "LabourPaymentAllocation_payrollId_fkey" FOREIGN KEY ("payrollId") REFERENCES "LabourPayroll"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LabourPaymentAllocation" ADD CONSTRAINT "LabourPaymentAllocation_jobWorkerId_fkey" FOREIGN KEY ("jobWorkerId") REFERENCES "LabourJobWorker"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

