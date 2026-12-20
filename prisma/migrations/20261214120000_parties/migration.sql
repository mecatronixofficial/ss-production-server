-- One party per firm. Its distributor (Supplier), mill and textile records point at it; the API links existing records
-- by GSTIN or name the first time the Parties list loads.
CREATE TABLE "Party" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "contactPerson" TEXT,
    "mobile" TEXT,
    "alternateMobile" TEXT,
    "email" TEXT,
    "gst" TEXT,
    "address" TEXT,
    "city" TEXT,
    "state" TEXT,
    "paymentTerms" TEXT,
    "notes" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Party_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Party_code_key" ON "Party"("code");
CREATE INDEX "Party_nameKey_idx" ON "Party"("nameKey");
CREATE INDEX "Party_gst_idx" ON "Party"("gst");
CREATE INDEX "Party_active_name_idx" ON "Party"("active", "name");

ALTER TABLE "Supplier" ADD COLUMN "partyId" TEXT;
CREATE UNIQUE INDEX "Supplier_partyId_key" ON "Supplier"("partyId");
ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Mill" ADD COLUMN "partyId" TEXT;
CREATE UNIQUE INDEX "Mill_partyId_key" ON "Mill"("partyId");
ALTER TABLE "Mill" ADD CONSTRAINT "Mill_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Textile" ADD COLUMN "partyId" TEXT;
CREATE UNIQUE INDEX "Textile_partyId_key" ON "Textile"("partyId");
ALTER TABLE "Textile" ADD CONSTRAINT "Textile_partyId_fkey" FOREIGN KEY ("partyId") REFERENCES "Party"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
