import { ensureYarnCount, yarnCountKey, yarnCountName } from './yarn-counts';
import { Prisma } from '@prisma/client';

describe('Yarn counts', () => {
  it("writes counts as 24'S", () => {
    expect(yarnCountName('24s')).toBe("24'S");
    expect(yarnCountName(" 24 's ")).toBe("24'S");
    expect(yarnCountName('25`S')).toBe("25'S");
    expect(yarnCountName('36s  vl')).toBe("36'S VL");
    expect(yarnCountName('2/40s combed')).toBe("2/40'S COMBED");
    expect(yarnCountName('Polyester 150D')).toBe('POLYESTER 150D');
    expect(yarnCountName('30 SPANDEX')).toBe('30 SPANDEX');
  });

  it('gives every spelling of a count one key', () => {
    expect(new Set(["24'S", '24S', '24 s', '24’S'].map(yarnCountKey))).toEqual(new Set(['24S']));
    expect(yarnCountKey("36'S VL")).not.toBe(yarnCountKey("36'S")); 
  });

  it("adds a new count, and gives an existing one back as the master writes it", async () => {
    const master = new Map<string, { id: string; name: string; active: boolean }>([['24S', { id: 'c24', name: "24'S", active: false }]]);
    const update = jest.fn();
    const db = {
      yarnCount: {
        createMany: jest.fn().mockImplementation(({ data }: { data: Array<{ name: string; key: string }> }) => {
          for (const d of data) if (!master.has(d.key)) master.set(d.key, { id: `c-${d.key}`, name: d.name, active: true });
        }),
        findUniqueOrThrow: jest.fn().mockImplementation(({ where }: { where: { key: string } }) => Promise.resolve(master.get(where.key))),
        update,
      },
    } as unknown as Prisma.TransactionClient;
    await expect(ensureYarnCount(db, '24 s')).resolves.toBe("24'S");
    // A hidden count typed again is shown again.
    expect(update).toHaveBeenCalledWith({ where: { id: 'c24' }, data: { active: true } });
    await expect(ensureYarnCount(db, '34s')).resolves.toBe("34'S");
    expect(master.get('34S')?.name).toBe("34'S");
  });
});
