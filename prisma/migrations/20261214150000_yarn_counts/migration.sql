-- The yarn count master: the counts the yarn received form offers. A new count typed on a receipt is added to it.
CREATE TABLE "YarnCount" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "YarnCount_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "YarnCount_key_key" ON "YarnCount"("key");
CREATE INDEX "YarnCount_active_name_idx" ON "YarnCount"("active", "name");

-- Seed it from the counts already received, written as src/common/yarn-counts.ts writes them (24S → 24'S).
WITH named AS (
    SELECT regexp_replace(upper(regexp_replace(btrim("count"), '\s+', ' ', 'g')), '^([0-9]+(/[0-9]+)?)\s*[''`’]?\s*S(\s|$)', '\1''S\3') AS name
    FROM "YarnReceiptLine"
    WHERE btrim("count") <> ''
), keyed AS (
    SELECT name, regexp_replace(name, '[\s''`’]', '', 'g') AS key FROM named
)
INSERT INTO "YarnCount" ("id", "name", "key")
SELECT gen_random_uuid()::text, min(name), key FROM keyed GROUP BY key;

