-- Knitting moves stock as it is knitted: yarn out of the yarn store and fabric into the grey fabric store with every
-- fabric entry. Jobs from before keep their old way (all yarn out at the start, fabric in when completed).
ALTER TABLE "KnitJob" ADD COLUMN "liveStock" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "KnitJobMachine" ADD COLUMN "fabricItemId" TEXT;
