-- Fabric weighed when a machine stopped (beyond its shift entries) was kept only as the machine's final weight, so the
-- reports, built from shift entries, missed it. Spread the difference evenly over the shifts not entered: from the one
-- after the machine's last entry (or the job's first shift) to its stop shift. Shift number = days since 1970 × 2,
-- + 1 for Night.
WITH links AS (
  SELECT m."jobId", m."machineId", m."finalKg", m."finalRolls",
         ((COALESCE(m."stopDate", m."stoppedAt"::date) - DATE '1970-01-01') * 2
           + CASE WHEN COALESCE(m."stopShift", 'NIGHT'::"KnittingShift") = 'NIGHT' THEN 1 ELSE 0 END) AS "stopNo",
         ((j."startDate" - DATE '1970-01-01') * 2 + CASE WHEN j."startShift" = 'NIGHT' THEN 1 ELSE 0 END) AS "startNo"
  FROM "KnitJobMachine" m
  JOIN "KnitJob" j ON j."id" = m."jobId"
  WHERE m."finalKg" IS NOT NULL AND (m."stopDate" IS NOT NULL OR m."stoppedAt" IS NOT NULL)
),
gap AS (
  SELECT l."jobId", l."machineId", l."stopNo",
         LEAST(l."stopNo", GREATEST(l."startNo", COALESCE(MAX((e."date" - DATE '1970-01-01') * 2 + CASE WHEN e."shift" = 'NIGHT' THEN 1 ELSE 0 END) + 1, l."startNo"))) AS "fromNo",
         ROUND((l."finalKg" - COALESCE(SUM(e."fabricKg"), 0)) * 1000)::bigint AS "grams",
         GREATEST(COALESCE(l."finalRolls", 0) - COALESCE(SUM(e."rolls"), 0), 0)::bigint AS "rolls"
  FROM links l
  LEFT JOIN "KnitEntry" e ON e."jobId" = l."jobId" AND e."machineId" = l."machineId"
  GROUP BY l."jobId", l."machineId", l."stopNo", l."startNo", l."finalKg", l."finalRolls"
),
shares AS (
  SELECT g."jobId", g."machineId", n,
         (g."grams" / (g."stopNo" - g."fromNo" + 1) + CASE WHEN n > g."stopNo" - g."grams" % (g."stopNo" - g."fromNo" + 1) THEN 1 ELSE 0 END) AS "grams",
         (g."rolls" / (g."stopNo" - g."fromNo" + 1) + CASE WHEN n > g."stopNo" - g."rolls" % (g."stopNo" - g."fromNo" + 1) THEN 1 ELSE 0 END) AS "rolls"
  FROM gap g, generate_series(g."fromNo", g."stopNo") AS n
  WHERE g."grams" > 0
)
INSERT INTO "KnitEntry" ("id", "jobId", "machineId", "date", "shift", "fabricKg", "rolls", "notes", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, "jobId", "machineId",
       DATE '1970-01-01' + (n / 2)::int,
       CASE WHEN n % 2 = 1 THEN 'NIGHT'::"KnittingShift" ELSE 'DAY'::"KnittingShift" END,
       "grams"::numeric / 1000, "rolls", 'Weighed at stop, averaged', NOW(), NOW()
FROM shares
WHERE "grams" > 0 OR "rolls" > 0
ON CONFLICT ("jobId", "machineId", "date", "shift")
DO UPDATE SET "fabricKg" = "KnitEntry"."fabricKg" + EXCLUDED."fabricKg",
              "rolls" = "KnitEntry"."rolls" + EXCLUDED."rolls",
              "updatedAt" = NOW();
