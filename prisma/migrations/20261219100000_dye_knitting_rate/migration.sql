-- Knitting charge per KG on a dye lot, set on the Fabric profit page.
ALTER TABLE "DyeLot" ADD COLUMN "knittingRatePerKg" DECIMAL(12,2);
