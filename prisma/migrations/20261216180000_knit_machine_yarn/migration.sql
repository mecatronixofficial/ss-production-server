-- The yarn loaded on each machine of a knitting job (its capacity by default): the job's yarn leaves the store at the
-- start, so the rest of the yarn is free for other machines.
ALTER TABLE "KnitJobMachine" ADD COLUMN "yarnKg" DECIMAL(14,3);
