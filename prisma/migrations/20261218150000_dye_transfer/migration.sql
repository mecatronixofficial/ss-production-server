-- Dyed fabric goes straight from the dyeing company to the compacting company: the dyeing company's DC no for it,
-- and the company's own transfer challan number (for company use only) made when dyeing is completed.
ALTER TABLE "DyeLot" ADD COLUMN "dyedMillRef" TEXT;
ALTER TABLE "DyeLot" ADD COLUMN "transferNo" TEXT;
CREATE UNIQUE INDEX "DyeLot_transferNo_key" ON "DyeLot"("transferNo");
