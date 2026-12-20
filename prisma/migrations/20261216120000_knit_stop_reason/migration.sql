-- Why a machine on a knitting job stopped: paused (maintenance, breakdown, electric off, other) or its part done.
ALTER TABLE "KnitJobMachine" ADD COLUMN "stopReason" TEXT;
ALTER TABLE "KnitJobMachine" ADD COLUMN "stopNote" TEXT;
