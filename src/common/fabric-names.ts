import { Prisma } from '@prisma/client';

/** A fabric name as the master keeps it: as typed, single spaced ("Single  jersey" → "Single jersey"). */
export function fabricName(raw: string) {
  return raw.trim().replace(/\s+/g, ' ');
}

/** What two spellings of one fabric share: lower case without spaces, so "Single Jersey" and "SINGLE JERSEY" are one name. */
export function fabricKey(raw: string) {
  return fabricName(raw).toLowerCase().replace(/\s/g, '');
}

/** The master's name for a fabric, adding it to the master (or showing it again) when it is new or hidden. */
export async function ensureFabricName(db: Prisma.TransactionClient, raw: string) {
  const name = fabricName(raw);
  const key = fabricKey(raw);
  if (!key) return name;
  await db.fabricName.createMany({ data: [{ name, key }], skipDuplicates: true });
  const row = await db.fabricName.findUniqueOrThrow({ where: { key }, select: { id: true, name: true, active: true } });
  if (!row.active) await db.fabricName.update({ where: { id: row.id }, data: { active: true } });
  return row.name;
}
