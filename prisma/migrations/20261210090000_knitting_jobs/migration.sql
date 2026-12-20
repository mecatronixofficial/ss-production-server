-- CreateEnum
CREATE TYPE "KnitJobStatus" AS ENUM ('RUNNING', 'COMPLETED');

-- AlterTable
ALTER TABLE "StoreChallan" ADD COLUMN     "source" TEXT;

-- CreateTable
CREATE TABLE "KnitJob" (
    "id" TEXT NOT NULL,
    "jobNo" TEXT NOT NULL,
    "status" "KnitJobStatus" NOT NULL DEFAULT 'RUNNING',
    "fabricName" TEXT NOT NULL,
    "dia" TEXT,
    "gauge" TEXT,
    "gsm" TEXT,
    "loopLength" TEXT,
    "colour" TEXT,
    "notes" TEXT,
    "startDate" DATE NOT NULL,
    "completedAt" DATE,
    "issueChallanId" TEXT,
    "fabricChallanId" TEXT,
    "returnChallanId" TEXT,
    "yarnReturnKg" DECIMAL(14,3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnitJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnitJobMachine" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "stoppedAt" TIMESTAMP(3),

    CONSTRAINT "KnitJobMachine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnitJobYarn" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "weightKg" DECIMAL(14,3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "KnitJobYarn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnitEntry" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "shift" "KnittingShift" NOT NULL,
    "fabricKg" DECIMAL(14,3) NOT NULL,
    "rolls" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnitEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KnitJob_jobNo_key" ON "KnitJob"("jobNo");

-- CreateIndex
CREATE INDEX "KnitJob_status_idx" ON "KnitJob"("status");

-- CreateIndex
CREATE INDEX "KnitJobMachine_machineId_stoppedAt_idx" ON "KnitJobMachine"("machineId", "stoppedAt");

-- CreateIndex
CREATE UNIQUE INDEX "KnitJobMachine_jobId_machineId_key" ON "KnitJobMachine"("jobId", "machineId");

-- CreateIndex
CREATE INDEX "KnitJobYarn_jobId_idx" ON "KnitJobYarn"("jobId");

-- CreateIndex
CREATE INDEX "KnitEntry_date_idx" ON "KnitEntry"("date");

-- CreateIndex
CREATE INDEX "KnitEntry_machineId_date_idx" ON "KnitEntry"("machineId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "KnitEntry_jobId_machineId_date_shift_key" ON "KnitEntry"("jobId", "machineId", "date", "shift");

-- AddForeignKey
ALTER TABLE "KnitJobMachine" ADD CONSTRAINT "KnitJobMachine_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "KnitJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnitJobMachine" ADD CONSTRAINT "KnitJobMachine_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnitJobYarn" ADD CONSTRAINT "KnitJobYarn_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "KnitJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnitJobYarn" ADD CONSTRAINT "KnitJobYarn_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "StoreItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnitEntry" ADD CONSTRAINT "KnitEntry_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "KnitJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnitEntry" ADD CONSTRAINT "KnitEntry_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

