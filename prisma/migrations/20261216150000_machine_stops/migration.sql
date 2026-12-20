-- A record of every time a machine is switched off: maintenance, breakdown, electric off or another reason, and when
-- it ran again.
CREATE TABLE "MachineStop" (
    "id" TEXT NOT NULL,
    "machineId" TEXT NOT NULL,
    "jobId" TEXT,
    "jobNo" TEXT,
    "reason" TEXT NOT NULL,
    "note" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MachineStop_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MachineStop_machineId_startedAt_idx" ON "MachineStop"("machineId", "startedAt");
CREATE INDEX "MachineStop_machineId_endedAt_idx" ON "MachineStop"("machineId", "endedAt");
ALTER TABLE "MachineStop" ADD CONSTRAINT "MachineStop_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES "Machine"("id") ON DELETE CASCADE ON UPDATE CASCADE;
