-- The price of a yarn count is entered as the line's amount, not per KG. Existing lines get rate × weight.
ALTER TABLE "YarnReceiptLine" ADD COLUMN "amount" DECIMAL(14,2);
UPDATE "YarnReceiptLine" SET "amount" = ROUND("ratePerKg" * "weightKg", 2) WHERE "ratePerKg" IS NOT NULL;
