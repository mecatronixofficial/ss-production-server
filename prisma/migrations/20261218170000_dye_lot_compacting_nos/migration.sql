-- The compacting company's inward no (dyed fabric received) and outward no (finished fabric sent back).
ALTER TABLE "DyeLot" ADD COLUMN IF NOT EXISTS "compactingInwardNo" TEXT;
ALTER TABLE "DyeLot" ADD COLUMN IF NOT EXISTS "compactingOutwardNo" TEXT;
