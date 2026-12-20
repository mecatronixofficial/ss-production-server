-- Dyed fabric back in the warehouse (received challan) before it is sent to compacting (delivery challan).
ALTER TYPE "DyeLotStatus" ADD VALUE 'DYED' AFTER 'AT_DYEING';

ALTER TABLE "DyeLot" ADD COLUMN "dyedChallanId" TEXT;
ALTER TABLE "DyeLot" ADD COLUMN "compactingSentDate" DATE;
ALTER TABLE "DyeLot" ADD COLUMN "compactingChallanId" TEXT;
