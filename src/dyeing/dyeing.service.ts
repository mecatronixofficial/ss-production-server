import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { nextSequence } from '../common/numbering';
import { PrismaService } from '../prisma/prisma.service';
import { StoreService } from '../store/store.service';
import { CompactedDto, DyedToCompactingDto, SendCompactingDto, SendDyeingDto } from './dto/dyeing.dto';

type Tx = Prisma.TransactionClient;

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const isDay = (value?: string) => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
const num = (d: Prisma.Decimal | null) => (d === null ? null : Number(d));
const pct = (part: number, whole: number) => (whole > 0 ? round((part / whole) * 100, 1) : 0);
/** Store challans made by a lot are marked with it, so the warehouse leaves them to this page. */
const sourceOf = (lotId: string) => `DYE:${lotId}`;
/**
 * A delivery challan the warehouse made and a lot picked by its DC no.: marked while any lot uses it (so it isn't
 * cancelled under the lot), and handed back to the warehouse once none does. Its stock already left the store.
 */
const PICKED = 'DYE-PICKED';
/** How far back a delivery challan can be picked. */
const PICK_DAYS = 180;

type ChallanInfo = { challanNo: string; codes: string; itemIds: string[]; source: string | null };

const lotInclude = {
  greys: { include: { item: { select: { id: true, code: true, name: true, unit: true, notes: true } } } },
} satisfies Prisma.DyeLotInclude;
type LotRow = Prisma.DyeLotGetPayload<{ include: typeof lotInclude }>;

/**
 * Dyeing and compacting, every move on a warehouse challan: a lot takes grey fabric by code out of the grey fabric
 * store (a delivery challan to the dyeing mill, made here or picked by its DC no.); when dyeing is completed the dyed
 * fabric is received into the warehouse (a received challan, under a new FF code); sending it to compacting takes it
 * out again (a delivery challan, made or picked); when compacting is completed the finished fabric is received into
 * the finished fabric store (a received challan, a new FF code). Every step's weight is kept: grey sent, dyed
 * received, finished received, and the losses between them.
 */
@Injectable()
export class DyeingService {
  constructor(
    private prisma: PrismaService,
    private store: StoreService,
  ) {}

  private view(lot: LotRow, challans: Map<string, ChallanInfo> = new Map()) {
    const greyKg = Number(lot.greyKg);
    const dyedKg = num(lot.dyedKg);
    const finishedKg = num(lot.finishedKg);
    const dyeingLossKg = dyedKg === null ? null : round(greyKg - dyedKg);
    const compactingLossKg = dyedKg === null || finishedKg === null ? null : round(dyedKg - finishedKg);
    const totalLossKg = finishedKg === null ? null : round(greyKg - finishedKg);
    const dyeingCharge = num(lot.dyeingCharge);
    const compactingCharge = num(lot.compactingCharge);
    const charges = round((dyeingCharge ?? 0) + (compactingCharge ?? 0), 2);
    const days = (a: Date | null, b: Date | null) => (a && b ? Math.max(0, Math.round((b.getTime() - a.getTime()) / 86_400_000)) : null);
    const issueIds = [...new Set(lot.greys.map((g) => g.challanId).filter((x): x is string => !!x))];
    const finished = lot.finishedChallanId ? challans.get(lot.finishedChallanId) : undefined;
    const dyed = lot.dyedChallanId ? challans.get(lot.dyedChallanId) : undefined;
    const toCompacting = lot.compactingChallanId ? challans.get(lot.compactingChallanId) : undefined;
    return {
      id: lot.id,
      lotNo: lot.lotNo,
      status: lot.status,
      fabricName: lot.fabricName,
      colour: lot.colour,
      shade: lot.shade,
      process: lot.process,
      notes: lot.notes,
      dyeingMill: lot.dyeingMill,
      dyeingMillRef: lot.dyeingMillRef,
      dyeingRatePerKg: num(lot.dyeingRatePerKg),
      sentDate: dayOf(lot.sentDate),
      greyKg,
      greyRolls: lot.greyRolls,
      greys: lot.greys.map((g) => ({
        itemId: g.itemId,
        code: g.item.code,
        name: g.item.name,
        notes: g.item.notes,
        weightKg: Number(g.weightKg),
        rolls: g.rolls,
      })),
      dyedDate: lot.dyedDate ? dayOf(lot.dyedDate) : null,
      dyedKg,
      dyedRolls: lot.dyedRolls,
      dyeingCharge,
      dyeingNotes: lot.dyeingNotes,
      /** The dyed fabric's received challan into the warehouse, and its FF code. */
      dyedChallan: lot.dyedChallanId ? { id: lot.dyedChallanId, challanNo: dyed?.challanNo ?? null } : null,
      /** The dyeing company's DC no for the dyed fabric, and the company's transfer challan to compacting. */
      dyedMillRef: lot.dyedMillRef,
      transferNo: lot.transferNo,
      compactingInwardNo: lot.compactingInwardNo,
      compactingOutwardNo: lot.compactingOutwardNo,
      /** The compacting-completed challan (company use only). */
      finishNo: lot.finishNo,
      dyedCode: dyed?.codes || null,
      dyedItemId: dyed?.itemIds[0] ?? null,
      dyeingLossKg,
      dyeingLossPct: dyeingLossKg === null ? null : pct(dyeingLossKg, greyKg),
      dyeingDays: days(lot.sentDate, lot.dyedDate),
      compactingMill: lot.compactingMill,
      compactingMillRef: lot.compactingMillRef,
      compactingRatePerKg: num(lot.compactingRatePerKg),
      compactingSentDate: lot.compactingSentDate ? dayOf(lot.compactingSentDate) : null,
      /** The delivery challan to compacting; `picked` when the warehouse made it and the lot used its DC no. */
      compactingChallan: lot.compactingChallanId
        ? { id: lot.compactingChallanId, challanNo: toCompacting?.challanNo ?? null, picked: toCompacting?.source === PICKED }
        : null,
      finishedDate: lot.finishedDate ? dayOf(lot.finishedDate) : null,
      finishedKg,
      finishedRolls: lot.finishedRolls,
      finishedGsm: lot.finishedGsm,
      finishedWidth: lot.finishedWidth,
      compactingCharge,
      compactingNotes: lot.compactingNotes,
      compactingLossKg,
      compactingLossPct: compactingLossKg === null || dyedKg === null ? null : pct(compactingLossKg, dyedKg),
      compactingDays: days(lot.dyedDate, lot.finishedDate),
      totalLossKg,
      totalLossPct: totalLossKg === null ? null : pct(totalLossKg, greyKg),
      charges,
      /** Dyeing + compacting charges a KG of finished fabric. */
      chargePerKg: finishedKg ? round(charges / finishedKg, 2) : null,
      issueChallans: issueIds.map((id) => ({
        id,
        challanNo: challans.get(id)?.challanNo ?? null,
        picked: challans.get(id)?.source === PICKED,
      })),
      finishedChallan: lot.finishedChallanId ? { id: lot.finishedChallanId, challanNo: finished?.challanNo ?? null } : null,
      finishedCode: finished?.codes || null,
      createdAt: lot.createdAt,
    };
  }

  /** Challan numbers, and the codes received on them, for some lots. */
  private async challansOf(lots: LotRow[]) {
    const ids = [
      ...new Set(
        lots
          .flatMap((l) => [...l.greys.map((g) => g.challanId), l.dyedChallanId, l.compactingChallanId, l.finishedChallanId])
          .filter((x): x is string => !!x),
      ),
    ];
    if (!ids.length) return new Map<string, ChallanInfo>();
    const rows = await this.prisma.storeChallan.findMany({
      where: { id: { in: ids } },
      select: { id: true, challanNo: true, source: true, lines: { select: { itemId: true, item: { select: { code: true } } } } },
    });
    return new Map(
      rows.map((c) => [
        c.id,
        {
          challanNo: c.challanNo,
          source: c.source,
          codes: c.lines.map((l) => l.item.code).join(', '),
          itemIds: c.lines.map((l) => l.itemId),
        },
      ]),
    );
  }

  /**
   * Delivery challans the warehouse made that a lot can use by their DC no.: grey fabric ones (with what of each line
   * no lot has taken yet), and finished fabric ones carrying a dyed lot's fabric waiting to go to compacting.
   */
  private async pickableChallans() {
    const since = new Date(Date.now() - PICK_DAYS * 86_400_000);
    const open = { kind: 'DELIVERY' as const, date: { gte: since }, OR: [{ source: null }, { source: PICKED }] };
    const select = {
      id: true,
      challanNo: true,
      date: true,
      party: true,
      warehouse: { select: { code: true } },
      lines: { select: { itemId: true, weightKg: true, count: true, item: { select: { code: true, name: true, notes: true } } } },
    } satisfies Prisma.StoreChallanSelect;
    const dyedLots = await this.prisma.dyeLot.findMany({
      where: { status: 'DYED', dyedChallanId: { not: null } },
      select: { dyedChallanId: true },
    });
    const dyedItems = dyedLots.length
      ? await this.prisma.storeChallanLine.findMany({
          where: { challanId: { in: dyedLots.map((l) => l.dyedChallanId!) } },
          select: { itemId: true },
        })
      : [];
    const [greys, dyed] = await Promise.all([
      this.prisma.storeChallan.findMany({
        where: { ...open, section: 'GREY_FABRIC' },
        select,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        take: 300,
      }),
      dyedItems.length
        ? this.prisma.storeChallan.findMany({
            where: { ...open, section: 'FINISHED_FABRIC', lines: { some: { itemId: { in: dyedItems.map((i) => i.itemId) } } } },
            select,
            orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
            take: 300,
          })
        : Promise.resolve([]),
    ]);
    const used = greys.length
      ? await this.prisma.dyeLotGrey.groupBy({
          by: ['challanId', 'itemId'],
          where: { challanId: { in: greys.map((c) => c.id) } },
          _sum: { weightKg: true, rolls: true },
        })
      : [];
    const usedOf = (challanId: string, itemId: string) => used.find((u) => u.challanId === challanId && u.itemId === itemId)?._sum;
    const view = (c: (typeof greys)[number]) => ({
      id: c.id,
      challanNo: c.challanNo,
      date: dayOf(c.date),
      party: c.party,
      warehouse: c.warehouse?.code ?? null,
      lines: c.lines.map((l) => {
        const u = usedOf(c.id, l.itemId);
        return {
          itemId: l.itemId,
          code: l.item.code,
          name: l.item.name,
          notes: l.item.notes,
          weightKg: Number(l.weightKg),
          count: l.count,
          leftKg: round(Number(l.weightKg) - Number(u?.weightKg ?? 0)),
          leftCount: Math.max(0, l.count - (u?.rolls ?? 0)),
        };
      }),
    });
    return {
      greyChallans: greys.map(view).filter((c) => c.lines.some((l) => l.leftKg > 0.0005)),
      dyedChallans: dyed.map(view),
    };
  }

  /** A delivery challan of a store a lot is to use by its DC no.: made by the warehouse, not taken by another page. */
  private async pickChallan(tx: Tx, id: string, section: 'GREY_FABRIC' | 'FINISHED_FABRIC') {
    const c = await tx.storeChallan.findUnique({ where: { id }, include: { lines: { include: { item: { select: { code: true } } } } } });
    if (!c) throw new NotFoundException('Delivery challan not found');
    const store = section === 'GREY_FABRIC' ? 'grey fabric' : 'finished fabric';
    if (c.kind !== 'DELIVERY' || c.section !== section)
      throw new BadRequestException(`${c.challanNo} is not a delivery challan of the ${store} store`);
    if (c.source && c.source !== PICKED)
      throw new ConflictException(`${c.challanNo} was made by ${c.source.startsWith('DYE') ? 'another dyeing lot' : 'knitting'}`);
    if (!c.source) await tx.storeChallan.update({ where: { id }, data: { source: PICKED } });
    return c;
  }

  /** A picked delivery challan no lot uses any more goes back to the warehouse. */
  private async releasePicked(tx: Tx, challanId: string) {
    const c = await tx.storeChallan.findUnique({ where: { id: challanId }, select: { source: true } });
    if (c?.source !== PICKED) return;
    const [greys, lots] = await Promise.all([
      tx.dyeLotGrey.count({ where: { challanId } }),
      tx.dyeLot.count({ where: { compactingChallanId: challanId } }),
    ]);
    if (!greys && !lots) await tx.storeChallan.update({ where: { id: challanId }, data: { source: null } });
  }

  /** Dyeing and compacting mills, grey fabric in stock, warehouses and the mill names used before. */
  async context() {
    const [mills, greys, warehouses, used, pickable] = await Promise.all([
      this.prisma.mill.findMany({
        where: { active: true },
        select: { id: true, code: true, name: true, services: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.storeItem.findMany({
        where: { section: 'GREY_FABRIC', balanceKg: { gt: 0 } },
        select: {
          id: true,
          code: true,
          name: true,
          unit: true,
          notes: true,
          balanceKg: true,
          balanceCount: true,
          warehouse: { select: { id: true, code: true, name: true } },
        },
        orderBy: { createdAt: 'asc' },
        take: 2000,
      }),
      this.prisma.warehouse.findMany({
        where: { active: true },
        select: { id: true, code: true, name: true, isDefault: true },
        orderBy: [{ isDefault: 'desc' }, { code: 'asc' }],
      }),
      this.prisma.dyeLot.findMany({
        select: { dyeingMill: true, compactingMill: true, process: true },
        orderBy: { createdAt: 'desc' },
        take: 300,
      }),
      this.pickableChallans(),
    ]);
    const names = (pick: (x: (typeof used)[number]) => string | null) => [...new Set(used.map(pick).filter((x): x is string => !!x))];
    return {
      dyeingMills: [...new Set([...mills.filter((m) => m.services.includes('DYEING')).map((m) => m.name), ...names((x) => x.dyeingMill)])],
      compactingMills: [
        ...new Set([...mills.filter((m) => m.services.includes('COMPACTING')).map((m) => m.name), ...names((x) => x.compactingMill)]),
      ],
      processes: names((x) => x.process),
      greys: greys.map((g) => ({ ...g, balanceKg: Number(g.balanceKg) })),
      warehouses,
      ...pickable,
    };
  }

  /**
   * Lots, newest first. With `from` / `to`: every lot sent, dyed or finished in those days (for the reports). Without:
   * every lot still at dyeing or compacting, and those finished in the last 60 days.
   */
  async lots(filter: { from?: string; to?: string }) {
    let where: Prisma.DyeLotWhereInput;
    if (filter.from || filter.to) {
      if (!isDay(filter.from) || !isDay(filter.to)) throw new BadRequestException('Give from and to as YYYY-MM-DD');
      if (filter.from! > filter.to!) throw new BadRequestException('From must be before to');
      const span = { gte: new Date(filter.from!), lte: new Date(filter.to!) };
      where = { OR: [{ sentDate: span }, { dyedDate: span }, { finishedDate: span }] };
    } else {
      const since = new Date(Date.now() - 60 * 86_400_000);
      where = { OR: [{ status: { not: 'COMPLETED' } }, { finishedDate: { gte: since } }] };
    }
    const rows = await this.prisma.dyeLot.findMany({
      where,
      include: lotInclude,
      orderBy: [{ sentDate: 'desc' }, { createdAt: 'desc' }],
      take: 2000,
    });
    const challans = await this.challansOf(rows);
    return rows.map((l) => this.view(l, challans));
  }

  async lot(id: string) {
    const lot = await this.prisma.dyeLot.findUnique({ where: { id }, include: lotInclude });
    if (!lot) throw new NotFoundException('Dyeing lot not found');
    return this.view(lot, await this.challansOf([lot]));
  }

  /**
   * Sends grey fabric to a dyeing mill: one lot per fabric and colour (or, the older form, all the grey in one colour as
   * one lot). Every lot sent together shares the mill, its DC no. and the rates, and the fabric leaves the grey fabric
   * store on one delivery challan per warehouse (a fabric split into two colours is one line on it). With `challanId`
   * the lots use a delivery challan the warehouse already made: each fabric up to what of its line is not on a lot yet.
   */
  async send(dto: SendDyeingDto, user: AuthUser) {
    const groups = dto.rows?.length
      ? dto.rows.map((r) => ({ colour: r.colour, greys: [{ itemId: r.itemId, weightKg: r.weightKg, rolls: r.rolls }] }))
      : [{ colour: dto.colour ?? '', greys: dto.greys ?? [] }];
    if (!groups.length || groups.some((g) => !g.greys.length)) throw new BadRequestException('Pick the grey fabric');
    if (groups.some((g) => !g.colour.trim())) throw new BadRequestException('Enter the colour of every fabric');
    if (!dto.rows?.length && new Set(groups[0].greys.map((g) => g.itemId)).size !== groups[0].greys.length)
      throw new BadRequestException('A grey fabric is picked twice');
    const ids = await this.prisma.$transaction(async (tx) => {
      const itemIds = [...new Set(groups.flatMap((g) => g.greys.map((x) => x.itemId)))];
      const items = await tx.storeItem.findMany({ where: { id: { in: itemIds } } });
      if (items.length !== itemIds.length) throw new NotFoundException('A grey fabric was not found');
      const notGrey = items.find((i) => i.section !== 'GREY_FABRIC');
      if (notGrey) throw new BadRequestException(`${notGrey.code} is not grey fabric`);
      const byId = new Map(items.map((i) => [i.id, i]));
      const date = new Date(dto.date);
      const picked = dto.challanId ? await this.pickChallan(tx, dto.challanId, 'GREY_FABRIC') : null;
      if (picked) {
        if (date < new Date(dayOf(picked.date))) throw new BadRequestException(`${picked.challanNo} is dated ${dayOf(picked.date)}`);
        for (const itemId of itemIds) {
          const line = picked.lines.find((l) => l.itemId === itemId);
          if (!line) throw new BadRequestException(`${byId.get(itemId)!.code} is not on ${picked.challanNo}`);
          const taken = await tx.dyeLotGrey.aggregate({ where: { challanId: picked.id, itemId }, _sum: { weightKg: true } });
          const left = round(Number(line.weightKg) - Number(taken._sum.weightKg ?? 0));
          const want = round(
            groups.reduce((t, g) => t + g.greys.filter((x) => x.itemId === itemId).reduce((a, x) => a + x.weightKg, 0), 0),
          );
          if (want > left + 0.0005)
            throw new BadRequestException(`${line.item.code}: only ${left} KG of it on ${picked.challanNo} is not on a lot yet`);
        }
      }
      const year = date.getFullYear();

      const lots: Array<{ id: string; lotNo: string; colour: string; greys: (typeof groups)[number]['greys'] }> = [];
      for (const g of groups) {
        const lotNo = `DL${String(year).slice(-2)}-${String(await nextSequence(tx, `DYE-${year}`)).padStart(4, '0')}`;
        const fabricName =
          (dto.rows?.length ? '' : dto.fabricName) || [...new Set(g.greys.map((x) => byId.get(x.itemId)!.name))].join(' + ').slice(0, 160);
        const lot = await tx.dyeLot.create({
          data: {
            lotNo,
            fabricName,
            colour: g.colour.trim().toUpperCase(),
            shade: dto.shade || null,
            process: dto.process || null,
            notes: dto.notes || null,
            dyeingMill: dto.dyeingMill,
            dyeingMillRef: dto.dyeingMillRef || null,
            dyeingRatePerKg: dto.dyeingRatePerKg ?? null,
            compactingMill: dto.compactingMill || null,
            compactingRatePerKg: dto.compactingRatePerKg ?? null,
            sentDate: date,
            greyKg: round(g.greys.reduce((t, x) => t + x.weightKg, 0)),
            greyRolls: g.greys.reduce((t, x) => t + x.rolls, 0),
            createdById: user.id,
          },
        });
        lots.push({ id: lot.id, lotNo, colour: lot.colour, greys: g.greys });
      }

      if (picked) {
        for (const lot of lots)
          await tx.dyeLotGrey.createMany({
            data: lot.greys.map((x) => ({ lotId: lot.id, itemId: x.itemId, weightKg: x.weightKg, rolls: x.rolls, challanId: picked.id })),
          });
        for (const lot of lots)
          await this.audit(tx, user, 'DYE_SENT', lot.id, {
            ...dto,
            lotNo: lot.lotNo,
            colour: lot.colour,
            greys: lot.greys,
            challanNo: picked.challanNo,
          });
        return lots.map((l) => l.id);
      }

      // One delivery challan per warehouse for all the lots; a fabric on two lots is one line (their sum).
      const byWarehouse = new Map<string, Map<string, { weightKg: number; rolls: number }>>();
      for (const lot of lots)
        for (const x of lot.greys) {
          const key = byId.get(x.itemId)!.warehouseId ?? '-';
          const lines = byWarehouse.get(key) ?? new Map<string, { weightKg: number; rolls: number }>();
          const line = lines.get(x.itemId) ?? { weightKg: 0, rolls: 0 };
          line.weightKg = round(line.weightKg + x.weightKg);
          line.rolls += x.rolls;
          lines.set(x.itemId, line);
          byWarehouse.set(key, lines);
        }
      const colours = lots.map((l) => `${l.lotNo} ${l.colour}`).join(', ');
      for (const lines of byWarehouse.values()) {
        const { challanId } = await this.store.deliverTx(
          tx,
          {
            section: 'GREY_FABRIC',
            date: dto.date,
            party: dto.dyeingMill,
            notes: `Dyeing ${colours}${dto.dyeingMillRef ? ` · mill DC ${dto.dyeingMillRef}` : ''}`.slice(0, 500),
            lines: [...lines].map(([itemId, l]) => ({ itemId, weightKg: l.weightKg, count: l.rolls })),
          },
          user.id,
          sourceOf(lots[0].id),
        );
        for (const lot of lots) {
          const mine = lot.greys.filter((x) => lines.has(x.itemId));
          if (mine.length)
            await tx.dyeLotGrey.createMany({
              data: mine.map((x) => ({ lotId: lot.id, itemId: x.itemId, weightKg: x.weightKg, rolls: x.rolls, challanId })),
            });
        }
      }
      for (const lot of lots)
        await this.audit(tx, user, 'DYE_SENT', lot.id, { ...dto, lotNo: lot.lotNo, colour: lot.colour, greys: lot.greys });
      return lots.map((l) => l.id);
    });
    const rows = await this.prisma.dyeLot.findMany({ where: { id: { in: ids } }, include: lotInclude, orderBy: { lotNo: 'asc' } });
    const challans = await this.challansOf(rows);
    return rows.map((l) => this.view(l, challans));
  }

  /**
   * Dyeing completed and the dyed fabric sent straight from the dyeing company to the compacting company (it does not
   * come into the warehouse): the dyed weight, rolls and charge, the dyeing company's DC no, and the compacting company.
   * Makes the company's transfer challan (DT26-0001), for company use only.
   */
  async toCompacting(id: string, dto: DyedToCompactingDto, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const lot = await this.open(tx, id, 'AT_DYEING', 'is not at dyeing');
      if (dto.date < dayOf(lot.sentDate)) throw new BadRequestException(`${lot.lotNo} was sent on ${dayOf(lot.sentDate)}`);
      const rate = num(lot.dyeingRatePerKg);
      const year = new Date(dto.date).getFullYear();
      const transferNo = `DT${String(year).slice(-2)}-${String(await nextSequence(tx, `DYE-TRANSFER-${year}`)).padStart(4, '0')}`;
      await tx.dyeLot.update({
        where: { id },
        data: {
          status: 'AT_COMPACTING',
          dyedDate: new Date(dto.date),
          dyedKg: round(dto.dyedKg),
          dyedRolls: dto.rolls ?? null,
          dyeingCharge: dto.charge ?? (rate !== null ? round(rate * Number(lot.greyKg), 2) : null),
          dyeingNotes: dto.notes || null,
          dyedMillRef: dto.dyeingDcNo || null,
          compactingMill: dto.compactingMill,
          compactingMillRef: dto.compactingMillRef || null,
          ...(dto.compactingRatePerKg !== undefined ? { compactingRatePerKg: dto.compactingRatePerKg } : {}),
          compactingSentDate: new Date(dto.date),
          transferNo,
        },
      });
      await this.audit(tx, user, 'DYE_TO_COMPACTING', id, { ...dto, transferNo });
    });
    return this.lot(id);
  }

  /**
   * `?codes=GF26-0001,GF26-0002`: where each grey fabric went for the yarn tree on the track page: its part of every
   * dye lot (colour, status, dyed and finished KG and the losses, shared by its grey weight in the lot), and what is
   * still in the store or went out some other way.
   */
  async forGreys(codes: string[]) {
    const wanted = [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))].slice(0, 200);
    if (!wanted.length) return [];
    const items = await this.prisma.storeItem.findMany({
      where: { code: { in: wanted } },
      select: { id: true, code: true, name: true, weightKg: true, balanceKg: true },
    });
    if (!items.length) return [];
    const ids = items.map((i) => i.id);
    const rows = await this.prisma.dyeLot.findMany({ where: { greys: { some: { itemId: { in: ids } } } }, include: lotInclude, orderBy: { sentDate: 'asc' } });
    const challans = await this.challansOf(rows);
    const lots = rows.map((row) => ({ row, view: this.view(row, challans) }));
    return items.map((item) => {
      const mine = lots
        .map(({ row, view }) => {
          const greyKg = row.greys.filter((g) => g.itemId === item.id).reduce((t, g) => t + Number(g.weightKg), 0);
          const rolls = row.greys.filter((g) => g.itemId === item.id).reduce((t, g) => t + g.rolls, 0);
          if (greyKg <= 0) return null;
          /** This grey fabric's part of the lot, to share the lot's dyed and finished weight by. */
          const share = view.greyKg > 0 ? greyKg / view.greyKg : 1;
          const part = (v: number | null) => (v === null ? null : round(v * share));
          return {
            id: view.id,
            lotNo: view.lotNo,
            status: view.status,
            colour: view.colour,
            shade: view.shade,
            process: view.process,
            fabricName: view.fabricName,
            share: round(share, 4),
            greyKg: round(greyKg),
            rolls,
            dyeingMill: view.dyeingMill,
            sentDate: view.sentDate,
            dyedDate: view.dyedDate,
            dyedKg: part(view.dyedKg),
            dyeingLossKg: part(view.dyeingLossKg),
            dyeingLossPct: view.dyeingLossPct,
            compactingMill: view.compactingMill,
            finishedDate: view.finishedDate,
            finishedKg: part(view.finishedKg),
            compactingLossKg: part(view.compactingLossKg),
            compactingLossPct: view.compactingLossPct,
            finishedCode: view.finishedCode,
          };
        })
        .filter((l): l is NonNullable<typeof l> => !!l);
      const weightKg = Number(item.weightKg);
      const balanceKg = Number(item.balanceKg);
      const toDyeing = mine.reduce((t, l) => t + l.greyKg, 0);
      return {
        code: item.code,
        name: item.name,
        weightKg: round(weightKg),
        balanceKg: round(balanceKg),
        toDyeingKg: round(toDyeing),
        /** Out of the store some other way (sold, sent elsewhere): neither in stock nor in a dye lot. */
        otherOutKg: round(Math.max(0, weightKg - balanceKg - toDyeing)),
        lots: mine,
      };
    });
  }

  /**
   * The transfer challan of a lot sent from dyeing to compacting, for company use only: the company, the dyeing company
   * (from) and the compacting company (to) in full, the yarn DC nos, the fabric DC nos (grey fabric to dyeing), the
   * dyeing company's DC no, and the dyed fabric with each grey fabric's knitting details.
   */
  async transfer(id: string) {
    const row = await this.prisma.dyeLot.findUnique({ where: { id }, include: lotInclude });
    if (!row) throw new NotFoundException('Dyeing lot not found');
    const [challans, company, dyeing, compacting, fabric] = await Promise.all([
      this.challansOf([row]),
      this.prisma.systemSetting.findUnique({ where: { key: 'company' } }),
      this.store.partyDetails(row.dyeingMill),
      this.store.partyDetails(row.compactingMill ?? ''),
      this.store.greyFabricInfo(row.greys.map((g) => ({ itemId: g.itemId, name: g.item.name }))),
    ]);
    const lot = this.view(row, challans);
    const uniq = (values: Array<string | null | undefined>) => [...new Set(values.filter((v): v is string => !!v?.trim()))];
    const greys = lot.greys.map((g) => ({ ...g, fabric: fabric.get(g.itemId) ?? null }));
    return {
      lot,
      company: (company?.value ?? {}) as Record<string, string>,
      dyeing: { name: row.dyeingMill, details: dyeing },
      compacting: { name: row.compactingMill ?? '', details: compacting },
      yarnDcNos: uniq(greys.flatMap((g) => g.fabric?.yarns.map((y) => y.dcNo) ?? [])),
      fabricDcNos: uniq(lot.issueChallans.map((c) => c.challanNo)),
      dyeingDcNo: row.dyedMillRef,
      greys,
    };
  }

  /**
   * Dyed fabric out of the warehouse to a compacting mill: all of it on a new delivery challan, or on one the
   * warehouse already made with this lot's dyed fabric on it (picked by its DC no.).
   */
  async sendCompacting(id: string, dto: SendCompactingDto, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const lot = await this.open(tx, id, 'DYED', 'is not dyed and in the warehouse');
      if (lot.dyedDate && dto.date < dayOf(lot.dyedDate)) throw new BadRequestException(`${lot.lotNo} was dyed on ${dayOf(lot.dyedDate)}`);
      const line = lot.dyedChallanId
        ? await tx.storeChallanLine.findFirst({ where: { challanId: lot.dyedChallanId }, include: { item: true } })
        : null;
      if (!line) throw new ConflictException(`${lot.lotNo}'s dyed fabric is not in the warehouse`);
      const item = line.item;
      let challanId: string;
      let challanNo: string;
      if (dto.challanId) {
        const c = await this.pickChallan(tx, dto.challanId, 'FINISHED_FABRIC');
        if (!c.lines.some((l) => l.itemId === item.id))
          throw new BadRequestException(`${item.code} (${lot.lotNo}) is not on ${c.challanNo}`);
        if (dto.date < dayOf(c.date)) throw new BadRequestException(`${c.challanNo} is dated ${dayOf(c.date)}`);
        challanId = c.id;
        challanNo = c.challanNo;
      } else {
        const kgLeft = round(Number(item.balanceKg));
        if (!(kgLeft > 0))
          throw new ConflictException(`${item.code} is no longer in the warehouse: pick the delivery challan it went out on`);
        const out = await this.store.deliverTx(
          tx,
          {
            section: 'FINISHED_FABRIC',
            date: dto.date,
            party: dto.compactingMill,
            notes: `Compacting ${lot.lotNo} ${lot.colour}${dto.compactingMillRef ? ` · mill DC ${dto.compactingMillRef}` : ''}`.slice(
              0,
              500,
            ),
            lines: [{ itemId: item.id, weightKg: kgLeft, count: item.balanceCount }],
          },
          user.id,
          sourceOf(id),
        );
        challanId = out.challanId;
        challanNo = out.challanNo;
      }
      await tx.dyeLot.update({
        where: { id },
        data: {
          status: 'AT_COMPACTING',
          compactingMill: dto.compactingMill,
          compactingMillRef: dto.compactingMillRef || null,
          ...(dto.compactingRatePerKg !== undefined ? { compactingRatePerKg: dto.compactingRatePerKg } : {}),
          compactingSentDate: new Date(dto.date),
          compactingChallanId: challanId,
          ...(dto.notes ? { compactingNotes: dto.notes } : {}),
        },
      });
      await this.audit(tx, user, 'DYE_TO_COMPACTING', id, { ...dto, challanNo });
    });
    return this.lot(id);
  }

  /** Compacting completed: the finished fabric goes into the finished fabric store under a new FF code. */
  async compacted(id: string, dto: CompactedDto, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const lot = await this.open(tx, id, 'AT_COMPACTING', 'is not at compacting');
      const since = lot.compactingSentDate ?? lot.dyedDate;
      if (since && dto.date < dayOf(since)) throw new BadRequestException(`${lot.lotNo} went to compacting on ${dayOf(since)}`);
      const rate = num(lot.compactingRatePerKg);
      const year = new Date(dto.date).getFullYear();
      const finishNo = `CC${String(year).slice(-2)}-${String(await nextSequence(tx, `DYE-FINISH-${year}`)).padStart(4, '0')}`;
      const specs = [lot.shade && `Shade ${lot.shade}`, lot.process, dto.gsm && `GSM ${dto.gsm}`, dto.width && `Width ${dto.width}`]
        .filter(Boolean)
        .join(' · ');
      const received = await this.store.receiveTx(
        tx,
        {
          section: 'FINISHED_FABRIC',
          warehouseId: dto.warehouseId,
          date: dto.date,
          party: lot.compactingMill ?? lot.dyeingMill,
          partyRef: dto.outwardNo || lot.lotNo,
          notes: [
            `Dyed at ${lot.dyeingMill}, compacted at ${lot.compactingMill ?? '—'} · ${lot.lotNo}`,
            lot.dyedMillRef && `Dyeing DC ${lot.dyedMillRef}`,
            dto.inwardNo && `Inward ${dto.inwardNo}`,
            dto.outwardNo && `Outward ${dto.outwardNo}`,
          ]
            .filter(Boolean)
            .join(' · ')
            .slice(0, 500),
          lines: [
            {
              name: `${lot.fabricName} ${lot.colour}`.slice(0, 160),
              unit: 'ROLL',
              weightKg: round(dto.finishedKg),
              count: dto.rolls ?? 0,
              rateOn: 'KG',
              notes: [specs, `from ${lot.greys.map((g) => g.item.code).join(', ')}`].filter(Boolean).join(' · ') || undefined,
            },
          ],
        },
        user.id,
        false,
        sourceOf(id),
      );
      await tx.dyeLot.update({
        where: { id },
        data: {
          status: 'COMPLETED',
          finishedDate: new Date(dto.date),
          finishedKg: round(dto.finishedKg),
          finishedRolls: dto.rolls ?? null,
          finishedGsm: dto.gsm || null,
          finishedWidth: dto.width || null,
          compactingCharge: dto.charge ?? (rate !== null && lot.dyedKg !== null ? round(rate * Number(lot.dyedKg), 2) : null),
          compactingNotes: dto.notes || null,
          compactingInwardNo: dto.inwardNo || null,
          compactingOutwardNo: dto.outwardNo || null,
          finishNo,
          finishedChallanId: received.challanId,
        },
      });
      await this.audit(tx, user, 'DYE_COMPACTED', id, { ...dto, finishedCode: received.items.map((i) => i.code) });
    });
    return this.lot(id);
  }

  /**
   * Takes back the last step. Finished: its fabric leaves the finished fabric store (refused once any has gone out)
   * and it is at compacting again. At compacting: its delivery challan is cancelled (one picked by DC no. goes back to
   * the warehouse) and the dyed fabric is in the warehouse again. Dyed: its received challan is cancelled (refused once
   * any has gone out) and it is at dyeing again. At dyeing: cancelled.
   */
  async undo(id: string, user: AuthUser) {
    const lot = await this.prisma.dyeLot.findUnique({ where: { id } });
    if (!lot) throw new NotFoundException('Dyeing lot not found');
    if (lot.status === 'AT_DYEING') return this.cancel(id, user);
    const dyedCleared = { dyedDate: null, dyedKg: null, dyedRolls: null, dyeingCharge: null, dyeingNotes: null, dyedChallanId: null };
    await this.prisma.$transaction(async (tx) => {
      if (lot.status === 'COMPLETED') {
        if (lot.finishedChallanId) await this.store.removeTx(tx, lot.finishedChallanId, user.id);
        await tx.dyeLot.update({
          where: { id },
          data: {
            status: 'AT_COMPACTING',
            finishedDate: null,
            finishedKg: null,
            finishedRolls: null,
            finishedGsm: null,
            finishedWidth: null,
            compactingCharge: null,
            compactingNotes: null,
            compactingInwardNo: null,
            compactingOutwardNo: null,
            finishNo: null,
            finishedChallanId: null,
          },
        });
      } else if (lot.status === 'AT_COMPACTING' && lot.dyedChallanId) {
        const challanId = lot.compactingChallanId;
        await tx.dyeLot.update({
          where: { id },
          data: { status: 'DYED', compactingSentDate: null, compactingChallanId: null, compactingMillRef: null },
        });
        if (challanId) {
          const c = await tx.storeChallan.findUnique({ where: { id: challanId }, select: { source: true } });
          if (c?.source === sourceOf(id)) await this.store.removeTx(tx, challanId, user.id);
          else await this.releasePicked(tx, challanId);
        }
      } else if (lot.status === 'DYED') {
        if (lot.dyedChallanId) await this.store.removeTx(tx, lot.dyedChallanId, user.id);
        await tx.dyeLot.update({ where: { id }, data: { status: 'AT_DYEING', ...dyedCleared } });
      } else {
        // Sent straight from dyeing to compacting: back to dyeing, its transfer challan cancelled.
        await tx.dyeLot.update({
          where: { id },
          data: {
            status: 'AT_DYEING',
            ...dyedCleared,
            dyedMillRef: null,
            transferNo: null,
            compactingMill: null,
            compactingMillRef: null,
            compactingSentDate: null,
          },
        });
      }
      await this.audit(tx, user, 'DYE_UNDONE', id, { from: lot.status });
    });
    return this.lot(id);
  }

  /**
   * Cancels a lot still at dyeing (sent by mistake): its grey fabric goes back into the grey fabric store. Lots sent
   * together share a delivery challan: only this lot's share comes off it, and it goes once nothing is left on it.
   */
  async cancel(id: string, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const lot = await this.open(tx, id, 'AT_DYEING', 'is past dyeing: take back its later steps first');
      await tx.dyeLot.delete({ where: { id } });
      const picked = new Set<string>();
      for (const g of lot.greys) {
        if (!g.challanId) continue;
        const c = await tx.storeChallan.findUnique({ where: { id: g.challanId }, select: { source: true } });
        // A challan the warehouse made stays as it is: the lot only stops using it.
        if (c?.source === PICKED) {
          picked.add(g.challanId);
          continue;
        }
        const line = await tx.storeChallanLine.findFirst({ where: { challanId: g.challanId, itemId: g.itemId } });
        if (!line) continue;
        await this.store.setDeliveredTx(tx, g.challanId, g.itemId, Number(line.weightKg) - Number(g.weightKg), line.count - g.rolls);
      }
      for (const challanId of new Set(lot.greys.map((g) => g.challanId).filter((x): x is string => !!x)))
        if (picked.has(challanId)) await this.releasePicked(tx, challanId);
        else await this.store.dropIfEmptyTx(tx, challanId);
      await this.audit(tx, user, 'DYE_CANCELLED', id, { lotNo: lot.lotNo });
    });
    return { ok: true };
  }

  private async open(tx: Tx, id: string, status: 'AT_DYEING' | 'DYED' | 'AT_COMPACTING', why: string) {
    const lot = await tx.dyeLot.findUnique({ where: { id }, include: lotInclude });
    if (!lot) throw new NotFoundException('Dyeing lot not found');
    if (lot.status !== status) throw new ConflictException(`${lot.lotNo} ${why}`);
    return lot;
  }

  private audit(tx: Tx, user: AuthUser, action: string, entityId: string, value: unknown) {
    return tx.auditLog.create({
      data: {
        actorId: user.id,
        action,
        module: 'dyeing',
        entity: 'DyeLot',
        entityId,
        newValue: JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue,
      },
    });
  }
}
