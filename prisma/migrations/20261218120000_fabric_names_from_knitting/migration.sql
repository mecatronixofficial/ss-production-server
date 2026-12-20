-- The fabric name master was first filled from Production batches only: add the fabrics knitted on the Knitting page
-- (each machine's fabric, and the job's own for jobs from before fabric was kept per machine, split on " + ").
WITH used AS (
    SELECT "fabricName" AS raw FROM "KnitJobMachine" WHERE "fabricName" IS NOT NULL
    UNION ALL
    SELECT unnest(string_to_array(j."fabricName", ' + '))
    FROM "KnitJob" j
    WHERE NOT EXISTS (SELECT 1 FROM "KnitJobMachine" m WHERE m."jobId" = j."id" AND m."fabricName" IS NOT NULL)
), named AS (
    SELECT regexp_replace(btrim(raw), '\s+', ' ', 'g') AS name FROM used WHERE btrim(raw) <> ''
), keyed AS (
    SELECT name, regexp_replace(lower(name), '\s', '', 'g') AS key FROM named
)
INSERT INTO "FabricName" ("id", "name", "key")
SELECT gen_random_uuid()::text, min(name), key FROM keyed GROUP BY key
ON CONFLICT ("key") DO NOTHING;
