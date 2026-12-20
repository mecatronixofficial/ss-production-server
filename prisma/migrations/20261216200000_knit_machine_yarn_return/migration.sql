-- Balance yarn taken off a loaded machine back into the yarn store when it finished its part of a knitting job.
ALTER TABLE "KnitJobMachine" ADD COLUMN "yarnReturnKg" DECIMAL(14,3);
