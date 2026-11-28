-- Day-end entries record the Day and Night shifts separately (older days stay whole-day only).
ALTER TABLE "KnittingDayEntry" ADD COLUMN "dayKg" DECIMAL(14,3),
ADD COLUMN "dayRolls" INTEGER,
ADD COLUMN "nightKg" DECIMAL(14,3),
ADD COLUMN "nightRolls" INTEGER;
