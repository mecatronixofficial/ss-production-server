import { Prisma } from '@prisma/client';

/**
 * A yarn count as the master keeps it: upper case, single spaced, and the count number written 24'S
 * (24S, 24 s, 24`s and 24’S all become 24'S). "2/40S" becomes 2/40'S; the rest ("VL", "COMBED") is kept.
 */
export function yarnCountName(raw: string) {
  return raw
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase()
    .replace(/^(\d+(?:\/\d+)?)\s*['`’]?\s*S(?=\s|$)/, "$1'S");
}

/** What two spellings of one count share: no spaces or apostrophes, so 24'S, 24S and 24 S are one count. */
export function yarnCountKey(raw: string) {
  return yarnCountName(raw).replace(/[\s'`’]/g, '');
}

/**
 * The master's name for a count, adding it to the master when it is new. A count already there under another
 * spelling (24S for 24'S) is given back as the master writes it.
 */
export async function ensureYarnCount(db: Prisma.TransactionClient, raw: string) {
  const name = yarnCountName(raw);
  const key = yarnCountKey(raw);
  if (!key) return name;
  await db.yarnCount.createMany({ data: [{ name, key }], skipDuplicates: true });
  const count = await db.yarnCount.findUniqueOrThrow({ where: { key }, select: { name: true, active: true, id: true } });
  if (!count.active) await db.yarnCount.update({ where: { id: count.id }, data: { active: true } });
  return count.name;
}
