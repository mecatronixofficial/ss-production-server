-- CreateEnum
CREATE TYPE "StoreSection" AS ENUM ('YARN', 'GREY_FABRIC', 'FINISHED_FABRIC', 'MATERIAL');

-- CreateEnum
CREATE TYPE "StoreChallanKind" AS ENUM ('RECEIVED', 'DELIVERY');

-- CreateEnum
CREATE TYPE "StoreRateOn" AS ENUM ('KG', 'UNIT');

-- CreateTable
CREATE TABLE "StoreItem" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "section" "StoreSection" NOT NULL,
    "name" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "weightKg" DECIMAL(14,3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "balanceKg" DECIMAL(14,3) NOT NULL,
    "balanceCount" INTEGER NOT NULL DEFAULT 0,
    "rate" DECIMAL(14,2),
    "rateOn" "StoreRateOn" NOT NULL DEFAULT 'KG',
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreChallan" (
    "id" TEXT NOT NULL,
    "challanNo" TEXT NOT NULL,
    "kind" "StoreChallanKind" NOT NULL,
    "section" "StoreSection" NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "party" TEXT NOT NULL,
    "partyRef" TEXT,
    "vehicleNo" TEXT,
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StoreChallan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "StoreChallanLine" (
    "id" TEXT NOT NULL,
    "challanId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "weightKg" DECIMAL(14,3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "rate" DECIMAL(14,2),
    "amount" DECIMAL(16,2),

    CONSTRAINT "StoreChallanLine_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StoreItem_code_key" ON "StoreItem"("code");

-- CreateIndex
CREATE INDEX "StoreItem_section_createdAt_idx" ON "StoreItem"("section", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "StoreChallan_challanNo_key" ON "StoreChallan"("challanNo");

-- CreateIndex
CREATE INDEX "StoreChallan_kind_date_idx" ON "StoreChallan"("kind", "date");

-- CreateIndex
CREATE INDEX "StoreChallan_section_date_idx" ON "StoreChallan"("section", "date");

-- CreateIndex
CREATE INDEX "StoreChallanLine_challanId_idx" ON "StoreChallanLine"("challanId");

-- CreateIndex
CREATE INDEX "StoreChallanLine_itemId_idx" ON "StoreChallanLine"("itemId");

-- AddForeignKey
ALTER TABLE "StoreChallanLine" ADD CONSTRAINT "StoreChallanLine_challanId_fkey" FOREIGN KEY ("challanId") REFERENCES "StoreChallan"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreChallanLine" ADD CONSTRAINT "StoreChallanLine_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "StoreItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

