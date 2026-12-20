-- The shift a job started in.
ALTER TABLE "KnitJob" ADD COLUMN "startShift" "KnittingShift" NOT NULL DEFAULT 'DAY';

-- Each machine of a job stops on its own: the day and shift it stopped, and the fabric weighed off it in all.
ALTER TABLE "KnitJobMachine" ADD COLUMN "stopDate" DATE,
ADD COLUMN "stopShift" "KnittingShift",
ADD COLUMN "finalKg" DECIMAL(14,3),
ADD COLUMN "finalRolls" INTEGER;
