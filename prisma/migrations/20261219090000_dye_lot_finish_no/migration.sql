-- The company's compacting-completed challan number (company use only).
ALTER TABLE "DyeLot" ADD COLUMN "finishNo" TEXT;
CREATE UNIQUE INDEX "DyeLot_finishNo_key" ON "DyeLot"("finishNo");
