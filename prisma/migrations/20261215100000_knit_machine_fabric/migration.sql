-- Each machine on a knitting job knits its own fabric: name, Dia, GG (from the machine), GSM and loop length.
ALTER TABLE "KnitJobMachine" ADD COLUMN "fabricName" TEXT;
ALTER TABLE "KnitJobMachine" ADD COLUMN "dia" TEXT;
ALTER TABLE "KnitJobMachine" ADD COLUMN "gauge" TEXT;
ALTER TABLE "KnitJobMachine" ADD COLUMN "gsm" TEXT;
ALTER TABLE "KnitJobMachine" ADD COLUMN "loopLength" TEXT;
