-- The fabric name master: the fabric types the knitting start form offers. A new name typed there is added to it.
CREATE TABLE "FabricName" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "FabricName_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FabricName_key_key" ON "FabricName"("key");
CREATE INDEX "FabricName_active_name_idx" ON "FabricName"("active", "name");

-- Seed it from the fabric types already used, written as src/common/fabric-names.ts writes them.
WITH used AS (
    SELECT "fabricType" AS raw FROM "FabricProductionFlow" WHERE "fabricType" IS NOT NULL
    UNION ALL SELECT "fabricType" FROM "KnittingRun" WHERE "fabricType" IS NOT NULL
), named AS (
    SELECT regexp_replace(btrim(raw), '\s+', ' ', 'g') AS name FROM used WHERE btrim(raw) <> ''
), keyed AS (
    SELECT name, regexp_replace(lower(name), '\s', '', 'g') AS key FROM named
)
INSERT INTO "FabricName" ("id", "name", "key")
SELECT gen_random_uuid()::text, min(name), key FROM keyed GROUP BY key;
