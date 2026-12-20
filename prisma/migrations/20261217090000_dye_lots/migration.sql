-- CreateEnum
CREATE TYPE "DyeLotStatus" AS ENUM ('AT_DYEING', 'AT_COMPACTING', 'COMPLETED');

-- CreateTable
CREATE TABLE "DyeLot" (
    "id" TEXT NOT NULL,
    "lotNo" TEXT NOT NULL,
    "status" "DyeLotStatus" NOT NULL DEFAULT 'AT_DYEING',
    "fabricName" TEXT NOT NULL,
    "colour" TEXT NOT NULL,
    "shade" TEXT,
    "process" TEXT,
    "notes" TEXT,
    "dyeingMill" TEXT NOT NULL,
    "dyeingMillRef" TEXT,
    "dyeingRatePerKg" DECIMAL(12,2),
    "sentDate" DATE NOT NULL,
    "greyKg" DECIMAL(14,3) NOT NULL,
    "greyRolls" INTEGER NOT NULL DEFAULT 0,
    "dyedDate" DATE,
    "dyedKg" DECIMAL(14,3),
    "dyedRolls" INTEGER,
    "dyeingCharge" DECIMAL(14,2),
    "dyeingNotes" TEXT,
    "compactingMill" TEXT,
    "compactingMillRef" TEXT,
    "compactingRatePerKg" DECIMAL(12,2),
    "finishedDate" DATE,
    "finishedKg" DECIMAL(14,3),
    "finishedRolls" INTEGER,
    "finishedGsm" TEXT,
    "finishedWidth" TEXT,
    "compactingCharge" DECIMAL(14,2),
    "compactingNotes" TEXT,
    "finishedChallanId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DyeLot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DyeLotGrey" (
    "id" TEXT NOT NULL,
    "lotId" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "weightKg" DECIMAL(14,3) NOT NULL,
    "rolls" INTEGER NOT NULL DEFAULT 0,
    "challanId" TEXT,

    CONSTRAINT "DyeLotGrey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DyeLot_lotNo_key" ON "DyeLot"("lotNo");

-- CreateIndex
CREATE INDEX "DyeLot_status_idx" ON "DyeLot"("status");

-- CreateIndex
CREATE INDEX "DyeLot_sentDate_idx" ON "DyeLot"("sentDate");

-- CreateIndex
CREATE INDEX "DyeLotGrey_lotId_idx" ON "DyeLotGrey"("lotId");

-- CreateIndex
CREATE INDEX "DyeLotGrey_itemId_idx" ON "DyeLotGrey"("itemId");

-- AddForeignKey
ALTER TABLE "DyeLotGrey" ADD CONSTRAINT "DyeLotGrey_lotId_fkey" FOREIGN KEY ("lotId") REFERENCES "DyeLot"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DyeLotGrey" ADD CONSTRAINT "DyeLotGrey_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "StoreItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

