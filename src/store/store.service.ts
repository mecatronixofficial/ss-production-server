import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { Prisma, StoreChallanKind, StoreRateOn, StoreSection } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { documentNo, nextSequence } from '../common/numbering';
import { pdfDate, pdfMoney, pdfQuantity, renderChallanPdf } from '../common/challan-document-pdf';
import { PrismaService } from '../prisma/prisma.service';
import { DeliverDto, ReceiveDto } from './dto/store.dto';
import { PartiesService } from '../masters/parties.service';
import { nameKey } from '../finance/money-rules';
import { ensureYarnCount } from '../common/yarn-counts';

/** Each store's own code series: `YN26-0001`, `GF26-0001`, `FF26-0001`, `MT26-0001`. */
/** A store's name on a challan. */
const STORE_LABEL: Record<StoreSection, string> = {
  YARN: 'Yarn',
  GREY_FABRIC: 'Grey fabric',
  FINISHED_FABRIC: 'Finished fabric',
  MATERIAL: 'Materials',
};
export const SECTION_PREFIX: Record<StoreSection, string> = { YARN: 'YN', GREY_FABRIC: 'GF', FINISHED_FABRIC: 'FF', MATERIAL: 'MT' };
const SECTIONS = Object.keys(SECTION_PREFIX) as StoreSection[];

/** Received and delivery challan numbers: `WRC-2026-000001`, `WDC-2026-000001`. */
const CHALLAN_PREFIX: Record<StoreChallanKind, string> = { RECEIVED: 'WRC', DELIVERY: 'WDC' };

const LIST_LIMIT = 1000;

const num = (value: Prisma.Decimal | number | null | undefined) => (value === null || value === undefined ? null : Number(value));
const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;
const amountOf = (rate: number | null | undefined, rateOn: StoreRateOn, weightKg: number, count: number) =>
  rate === null || rate === undefined ? null : round(rate * (rateOn === 'UNIT' ? count : weightKg), 2);

const sectionOf = (value?: string) => {
  if (!value) return undefined;
  if (!SECTIONS.includes(value as StoreSection)) throw new BadRequestException('Unknown store');
  return value as StoreSection;
};
const kindOf = (value?: string) => {
  if (!value) return undefined;
  if (value !== 'RECEIVED' && value !== 'DELIVERY') throw new BadRequestException('Unknown challan kind');
  return value;
};

type ItemRow = Prisma.StoreItemGetPayload<object>;

/** The challan an item came in on: its date and supplier. */
const receivedInclude = {
  lines: {
    where: { challan: { kind: StoreChallanKind.RECEIVED } },
    select: { challan: { select: { id: true, challanNo: true, date: true, party: true } } },
    take: 1,
  },
} satisfies Prisma.StoreItemInclude;
type ReceivedItemRow = Prisma.StoreItemGetPayload<{ include: typeof receivedInclude }>;

type Db = Prisma.TransactionClient;

/** IN_STOCK: all of it is here. PARTLY: some went out. OUT: none left. */
const statusOf = (item: ItemRow) =>
  Number(item.balanceKg) <= 0 && item.balanceCount <= 0
    ? 'OUT'
    : Number(item.balanceKg) < Number(item.weightKg) || item.balanceCount < item.count
      ? 'PARTLY'
      : 'IN_STOCK';

const warehouseSelect = { select: { id: true, code: true, name: true, location: true } } as const;
const challanInclude = { warehouse: warehouseSelect, lines: { include: { item: true }, orderBy: { item: { code: 'asc' as const } } } };
type ChallanRow = Prisma.StoreChallanGetPayload<{ include: typeof challanInclude }>;
/** A fabric line's story for the dyeing / compacting challan: yarn (party, DC, count), fabric names, specs, colours. */
type FabricInfo = {
  yarns: Array<{ code: string; count: string; party: string | null; dcNo: string | null }>;
  fabricNames: string[];
  gauge: string | null;
  dia: string | null;
  gsm: string | null;
  loopLength: string | null;
  colours: string[];
};

/** A fabric line's details under its name on the PDF: count, fabric names, DC no, colours and loop. */
const fabricSubText = (f: FabricInfo) =>
  [
    f.yarns.some((y) => y.count) && `Count: ${[...new Set(f.yarns.map((y) => y.count).filter(Boolean))].join(', ')}`,
    f.fabricNames.length && `Fabric: ${f.fabricNames.map((n, i) => (f.fabricNames.length > 1 ? `${i + 1}. ${n}` : n)).join('  ')}`,
    f.yarns.some((y) => y.dcNo) && `DC No: ${[...new Set(f.yarns.map((y) => y.dcNo).filter(Boolean))].join(', ')}`,
    f.colours.length && `Colour: ${f.colours.join(', ')}`,
    // GG, GSM and dia have their own columns.
    f.loopLength && `Loop: ${f.loopLength}`,
  ]
    .filter(Boolean)
    .join('\n');

/**
 * The warehouse, kept simple: four stores. Whatever comes in is entered on a received challan, and each lot on it gets
 * a new code of its store's series, with its name, weight, bags / rolls and price. Whatever goes out is picked by code
 * on a delivery challan. An item's code shows every challan it was on.
 */
@Injectable()
export class StoreService {
  constructor(
    private prisma: PrismaService,
    /** Lists parties to receive from, and adds a new one typed on a challan. */
    @Optional() private parties?: PartiesService,
  ) {}

  /**
   * The warehouse a list is of: the one asked for, else the default one. Null only when there is no warehouse at all
   * (then nothing is filtered out).
   */
  private async viewedWarehouse(id?: string) {
    if (id) {
      const w = await this.prisma.warehouse.findUnique({ where: { id }, select: { id: true } });
      if (!w) throw new NotFoundException('Warehouse not found');
      return w.id;
    }
    const w = await this.prisma.warehouse.findFirst({ where: { isDefault: true }, select: { id: true } });
    return w?.id ?? null;
  }

  /** The warehouse material is received into: the one picked (it must be active), else the default one. */
  private async receivingWarehouse(db: Db, id?: string) {
    const w = id
      ? await db.warehouse.findUnique({ where: { id } })
      : ((await db.warehouse.findFirst({ where: { isDefault: true } })) ??
        (await db.warehouse.findFirst({ where: { active: true }, orderBy: { code: 'asc' } })));
    if (!w) throw new BadRequestException(id ? 'Warehouse not found' : 'Add a warehouse first (Warehouse → Manage warehouses)');
    if (!w.active) throw new BadRequestException(`${w.code} is inactive: it can't take new material`);
    return w;
  }

  private item(item: ItemRow | ReceivedItemRow, prices: boolean) {
    const received = 'lines' in item ? item.lines[0]?.challan : undefined;
    const rate = num(item.rate);
    const weightKg = Number(item.weightKg);
    const balanceKg = Number(item.balanceKg);
    return {
      id: item.id,
      code: item.code,
      section: item.section,
      warehouseId: item.warehouseId,
      name: item.name,
      unit: item.unit,
      weightKg,
      count: item.count,
      balanceKg,
      balanceCount: item.balanceCount,
      status: statusOf(item),
      notes: item.notes,
      createdAt: item.createdAt,
      receivedAt: received?.date ?? item.createdAt,
      receivedFrom: received?.party ?? null,
      receivedChallan: received ? { id: received.id, challanNo: received.challanNo } : null,
      ...(prices ? { rate, rateOn: item.rateOn, value: amountOf(rate, item.rateOn, balanceKg, item.balanceCount) } : {}),
    };
  }

  private challanView(c: ChallanRow, prices: boolean) {
    const lines = c.lines.map((l) => ({
      id: l.id,
      itemId: l.itemId,
      code: l.item.code,
      name: l.item.name,
      unit: l.item.unit,
      weightKg: Number(l.weightKg),
      count: l.count,
      ...(prices ? { rate: num(l.rate), rateOn: l.item.rateOn, amount: num(l.amount) } : {}),
    }));
    return {
      id: c.id,
      challanNo: c.challanNo,
      kind: c.kind,
      section: c.section,
      warehouse: c.warehouse,
      date: c.date,
      party: c.party,
      partyRef: c.partyRef,
      vehicleNo: c.vehicleNo,
      notes: c.notes,
      source: c.source,
      createdAt: c.createdAt,
      lines,
      totalKg: round(lines.reduce((t, l) => t + l.weightKg, 0)),
      totalCount: lines.reduce((t, l) => t + l.count, 0),
      ...(prices
        ? {
            totalAmount: round(
              lines.reduce((t, l) => t + (l.amount ?? 0), 0),
              2,
            ),
          }
        : {}),
    };
  }

  /** Each store's stock now: items in it, KG, bags / rolls and (admins) value. */
  async summary(prices: boolean, warehouseId?: string) {
    const wid = await this.viewedWarehouse(warehouseId);
    const items = await this.prisma.storeItem.findMany({
      where: { ...(wid ? { warehouseId: wid } : {}), OR: [{ balanceKg: { gt: 0 } }, { balanceCount: { gt: 0 } }] },
    });
    return SECTIONS.map((section) => {
      const mine = items.filter((i) => i.section === section);
      return {
        section,
        prefix: SECTION_PREFIX[section],
        items: mine.length,
        balanceKg: round(mine.reduce((t, i) => t + Number(i.balanceKg), 0)),
        balanceCount: mine.reduce((t, i) => t + i.balanceCount, 0),
        ...(prices
          ? {
              value: round(
                mine.reduce((t, i) => t + (amountOf(num(i.rate), i.rateOn, Number(i.balanceKg), i.balanceCount) ?? 0), 0),
                2,
              ),
            }
          : {}),
      };
    });
  }

  async directory() {
    const [names, parties, units, counts] = await Promise.all([
      this.prisma.storeItem.findMany({
        distinct: ['section', 'name'],
        select: { section: true, name: true },
        orderBy: { name: 'asc' },
        take: 2000,
      }),
      this.prisma.storeChallan.findMany({ distinct: ['party'], select: { party: true }, orderBy: { party: 'asc' }, take: 1000 }),
      this.prisma.storeItem.findMany({ distinct: ['unit'], select: { unit: true }, orderBy: { unit: 'asc' } }),
      this.prisma.yarnCount.findMany({ where: { active: true }, select: { name: true } }),
    ]);
    const partyNames = (await this.parties?.names()) ?? [];
    const seen = new Set(partyNames.map((name) => name.trim().toLowerCase()));
    const allParties = [...partyNames, ...parties.map((p) => p.party).filter((name) => !seen.has(name.trim().toLowerCase()))].sort((a, b) =>
      a.localeCompare(b),
    );
    const bySection = Object.fromEntries(SECTIONS.map((s) => [s, names.filter((n) => n.section === s).map((n) => n.name)]));
    return {
      names: bySection,
      parties: allParties,
      /** Just the parties in the Parties master (what the challan forms offer). */
      partyList: partyNames,
      units: units.map((u) => u.unit),
      /** The yarn count master (Settings → Yarn counts): what the yarn store's items are named by. */
      counts: counts.map((c) => c.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    };
  }

  async items(filter: { section?: string; q?: string; all: boolean; warehouseId?: string }, prices: boolean) {
    const q = filter.q?.trim();
    const wid = await this.viewedWarehouse(filter.warehouseId);
    const items = await this.prisma.storeItem.findMany({
      where: {
        section: sectionOf(filter.section),
        ...(wid ? { warehouseId: wid } : {}),
        ...(filter.all ? {} : { OR: [{ balanceKg: { gt: 0 } }, { balanceCount: { gt: 0 } }] }),
        ...(q ? { AND: [{ OR: [{ code: { contains: q, mode: 'insensitive' } }, { name: { contains: q, mode: 'insensitive' } }] }] } : {}),
      },
      include: receivedInclude,
      orderBy: { createdAt: 'desc' },
      take: LIST_LIMIT,
    });
    return items.map((i) => this.item(i, prices));
  }

  /** An item by its code and its journey: the challan it came in on and every one it went out on. */
  async track(code: string, prices: boolean) {
    const item = await this.prisma.storeItem.findFirst({
      where: { code: { equals: code.trim(), mode: 'insensitive' } },
      include: { ...receivedInclude, warehouse: warehouseSelect },
    });
    if (!item) throw new NotFoundException(`No item with code ${code.trim()}`);
    const lines = await this.prisma.storeChallanLine.findMany({
      where: { itemId: item.id },
      include: { challan: true },
      orderBy: [{ challan: { date: 'asc' } }, { challan: { createdAt: 'asc' } }],
    });
    return {
      ...this.item(item, prices),
      warehouse: item.warehouse,
      history: lines.map((l) => ({
        challanId: l.challanId,
        challanNo: l.challan.challanNo,
        kind: l.challan.kind,
        date: l.challan.date,
        party: l.challan.party,
        partyRef: l.challan.partyRef,
        vehicleNo: l.challan.vehicleNo,
        weightKg: Number(l.weightKg),
        count: l.count,
        ...(prices ? { amount: num(l.amount) } : {}),
      })),
    };
  }

  async challans(filter: { kind?: string; section?: string; q?: string; warehouseId?: string }, prices: boolean) {
    const q = filter.q?.trim();
    const wid = await this.viewedWarehouse(filter.warehouseId);
    const rows = await this.prisma.storeChallan.findMany({
      where: {
        kind: kindOf(filter.kind),
        ...(wid ? { warehouseId: wid } : {}),
        section: sectionOf(filter.section),
        ...(q
          ? {
              OR: [
                { challanNo: { contains: q, mode: 'insensitive' } },
                { party: { contains: q, mode: 'insensitive' } },
                { partyRef: { contains: q, mode: 'insensitive' } },
                { vehicleNo: { contains: q, mode: 'insensitive' } },
                {
                  lines: {
                    some: {
                      item: { OR: [{ code: { contains: q, mode: 'insensitive' } }, { name: { contains: q, mode: 'insensitive' } }] },
                    },
                  },
                },
              ],
            }
          : {}),
      },
      include: challanInclude,
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      take: LIST_LIMIT,
    });
    return rows.map((c) => this.challanView(c, prices));
  }

  /** A challan to show and print, with the company letterhead. */
  async challan(id: string, prices: boolean) {
    const [c, company] = await Promise.all([
      this.prisma.storeChallan.findUnique({ where: { id }, include: challanInclude }),
      this.prisma.systemSetting.findUnique({ where: { key: 'company' } }),
    ]);
    if (!c) throw new NotFoundException('Challan not found');
    const view = this.challanView(c, prices);
    const [fabric, partyDetails] = await Promise.all([this.fabricInfo(c), this.partyDetails(c.party)]);
    return {
      ...view,
      partyDetails,
      lines: view.lines.map((l) => ({ ...l, fabric: fabric.get(l.itemId) ?? null })),
      company: (company?.value ?? {}) as Record<string, string>,
    };
  }

  /** The challan's party in full from Parties (address, city, state, GSTIN, phone), for the "To" block; null if not a party. */
  async partyDetails(name: string) {
    const key = nameKey(name ?? '');
    if (!key) return null;
    const p = await this.prisma.party.findFirst({
      where: { nameKey: key },
      select: { code: true, contactPerson: true, mobile: true, alternateMobile: true, email: true, gst: true, address: true, city: true, state: true },
    });
    if (!p) return null;
    const phones = [p.mobile, p.alternateMobile].filter(Boolean).join(' / ');
    const contact = [p.contactPerson, phones && `Ph ${phones}`].filter(Boolean).join(' · ');
    return {
      ...p,
      /** One line each, as printed: street, "city, state", GSTIN, contact and phone. */
      lines: [p.address, [p.city, p.state].filter(Boolean).join(', '), p.gst && `GSTIN ${p.gst}`, contact].filter((line): line is string => !!line),
    };
  }

  /**
   * For a fabric challan (grey or finished), each line's fabric as the dyeing and compacting mills need it on the
   * challan: the yarn it was knitted from (the party it was received from, their DC no and the count), the fabric
   * names, the knitting specs (GG, dia, GSM, loop) and the colours it goes to be dyed in (or was dyed in).
   */
  /** Grey fabric items' story (yarn party, DC no, count; fabric names; GG, dia, GSM, loop), as on a challan of them. */
  greyFabricInfo(lines: Array<{ itemId: string; name: string }>) {
    return this.fabricInfo({ id: '', section: 'GREY_FABRIC', kind: 'DELIVERY', lines: lines.map((l) => ({ itemId: l.itemId, item: { name: l.name } })) });
  }

  private async fabricInfo(c: { id: string; section: StoreSection; kind: StoreChallanKind; lines: Array<{ itemId: string; item: { name: string } }> }) {
    const out = new Map<string, FabricInfo>();
    if (c.section !== 'GREY_FABRIC' && c.section !== 'FINISHED_FABRIC') return out;
    const itemIds = c.lines.map((l) => l.itemId);
    if (!itemIds.length) return out;

    // Finished (dyed or compacted) fabric: back to the grey fabric of its dyeing lot.
    const inOn = await this.prisma.storeChallanLine.findMany({ where: { itemId: { in: itemIds }, challan: { kind: 'RECEIVED' } }, select: { itemId: true, challanId: true } });
    const receivedOn = new Map(inOn.map((l) => [l.challanId, l.itemId]));
    const lots = await this.prisma.dyeLot.findMany({
      where: {
        OR: [
          { greys: { some: { itemId: { in: itemIds } } } },
          { dyedChallanId: { in: [...receivedOn.keys()] } },
          { finishedChallanId: { in: [...receivedOn.keys()] } },
          { compactingChallanId: c.id },
        ],
      },
      select: { id: true, colour: true, shade: true, finishedGsm: true, finishedWidth: true, dyedChallanId: true, finishedChallanId: true, compactingChallanId: true, greys: { select: { itemId: true, challanId: true } } },
    });
    const lotsOf = (itemId: string) =>
      lots.filter(
        (l) =>
          l.greys.some((g) => g.itemId === itemId && (c.section !== 'GREY_FABRIC' || !g.challanId || g.challanId === c.id || c.kind === 'RECEIVED')) ||
          (l.dyedChallanId && receivedOn.get(l.dyedChallanId) === itemId) ||
          (l.finishedChallanId && receivedOn.get(l.finishedChallanId) === itemId),
      );
    const greyIds = (itemId: string) => (c.section === 'GREY_FABRIC' ? [itemId] : [...new Set(lotsOf(itemId).flatMap((l) => l.greys.map((g) => g.itemId)))]);
    const allGrey = [...new Set(itemIds.flatMap(greyIds))];

    // Where each grey fabric came in: a knitting job's received challan (source KNIT:<job>) or a party's.
    const greyIn = await this.prisma.storeChallanLine.findMany({
      where: { itemId: { in: allGrey }, challan: { kind: 'RECEIVED' } },
      select: { itemId: true, challan: { select: { party: true, partyRef: true, source: true } } },
    });
    const jobOfGrey = new Map(greyIn.filter((o) => o.challan.source?.startsWith('KNIT:')).map((o) => [o.itemId, o.challan.source!.slice(5)]));
    // The machines that knitted that grey fabric (by its GF code, or by its job for jobs from before), with the yarns.
    const knitted = await this.prisma.knitJobMachine.findMany({
      where: { OR: [{ fabricItemId: { in: allGrey } }, { jobId: { in: [...new Set(jobOfGrey.values())] } }] },
      include: {
        machine: { select: { dia: true, gauge: true } },
        job: { select: { fabricName: true, dia: true, gauge: true, gsm: true, loopLength: true, yarns: { select: { itemId: true, item: { select: { code: true, name: true } } } } } },
      },
    });
    const yarnIds = [...new Set(knitted.flatMap((k) => k.job.yarns.map((y) => y.itemId)))];
    // Each yarn's party and DC: its received challan. Yarn back from a knitting job under a new code is followed to
    // the yarn that job was given, so it shows the mill it first came from.
    const originOf = new Map<string, { party: string; partyRef: string | null; source: string | null }>(greyIn.map((o) => [o.itemId, o.challan]));
    let frontier = new Map(yarnIds.map((id) => [id, id]));
    for (let depth = 0; depth < 4 && frontier.size; depth++) {
      const lines = await this.prisma.storeChallanLine.findMany({
        where: { itemId: { in: [...frontier.keys()] }, challan: { kind: 'RECEIVED' } },
        select: { itemId: true, challan: { select: { party: true, partyRef: true, source: true } } },
      });
      const next = new Map<string, string>();
      const back: Array<[string, string]> = [];
      for (const l of lines) {
        const yarnId = frontier.get(l.itemId)!;
        if (l.challan.source?.startsWith('KNIT:')) back.push([yarnId, l.challan.source.slice(5)]);
        else if (!originOf.has(yarnId)) originOf.set(yarnId, l.challan);
      }
      if (back.length) {
        const jobs = await this.prisma.knitJobYarn.findMany({ where: { jobId: { in: back.map(([, job]) => job) } }, select: { jobId: true, itemId: true } });
        for (const [yarnId, job] of back) if (!originOf.has(yarnId)) for (const y of jobs.filter((j) => j.jobId === job)) if (!next.has(y.itemId)) next.set(y.itemId, yarnId);
      }
      frontier = next;
    }
    const greyNames = new Map((await this.prisma.storeItem.findMany({ where: { id: { in: allGrey } }, select: { id: true, name: true } })).map((i) => [i.id, i.name]));
    /** The machines behind a grey fabric: those with its GF code; else, on a job from before, those knitting its name. */
    const machinesOf = (greyId: string) => {
      const exact = knitted.filter((k) => k.fabricItemId === greyId);
      if (exact.length) return exact;
      const jobId = jobOfGrey.get(greyId);
      if (!jobId) return [];
      const onJob = knitted.filter((k) => k.jobId === jobId);
      const name = (greyNames.get(greyId) ?? '').trim().toLowerCase();
      const same = onJob.filter((k) => (k.fabricName ?? k.job.fabricName).trim().toLowerCase() === name);
      return same.length ? same : onJob;
    };
    const names = new Map(c.lines.map((l) => [l.itemId, l.item.name]));
    const uniq = (values: Array<string | null | undefined>) => [...new Set(values.map((v) => v?.trim()).filter((v): v is string => !!v))];

    for (const itemId of itemIds) {
      const greys = greyIds(itemId);
      const machines = [...new Set(greys.flatMap(machinesOf))];
      const yarns = new Map<string, { code: string; count: string; party: string | null; dcNo: string | null }>();
      for (const m of machines)
        for (const y of m.job.yarns) {
          const o = originOf.get(y.itemId);
          yarns.set(y.itemId, { code: y.item.code, count: y.item.name, party: o?.party ?? null, dcNo: o?.partyRef ?? null });
        }
      // Grey fabric received from outside (not knitted here): its own party and DC.
      if (!machines.length)
        for (const g of greys) {
          const o = originOf.get(g);
          if (o && !o.source) yarns.set(g, { code: '', count: '', party: o.party, dcNo: o.partyRef });
        }
      const own = lotsOf(itemId);
      const spec = (pick: (m: (typeof machines)[number]) => string | null | undefined) => uniq(machines.map(pick)).join(' / ') || null;
      out.set(itemId, {
        yarns: [...yarns.values()],
        fabricNames: uniq(machines.length ? machines.map((m) => m.fabricName ?? m.job.fabricName) : [names.get(itemId)]),
        gauge: spec((m) => (m.fabricName ? m.gauge : m.job.gauge) ?? m.machine.gauge),
        dia: (c.section === 'FINISHED_FABRIC' && uniq(own.map((l) => l.finishedWidth)).join(' / ')) || spec((m) => (m.fabricName ? m.dia : m.job.dia) ?? m.machine.dia),
        gsm: (c.section === 'FINISHED_FABRIC' && uniq(own.map((l) => l.finishedGsm)).join(' / ')) || spec((m) => (m.fabricName ? m.gsm : m.job.gsm)),
        loopLength: spec((m) => (m.fabricName ? m.loopLength : m.job.loopLength)),
        colours: uniq(own.map((l) => [l.colour, l.shade].filter(Boolean).join(' '))),
      });
    }
    return out;
  }

  /**
   * A challan as an A4 PDF to share or print: from / to, the warehouse and store, each item by code with its count and
   * weight (and price, for admins), the total and signatures.
   */
  async pdf(id: string, prices: boolean) {
    const c = await this.challan(id, prices);
    const company = c.company;
    const timezone = company.timezone || 'Asia/Kolkata';
    const received = c.kind === 'RECEIVED';
    const store = `${STORE_LABEL[c.section]} store`;
    const warehouse = c.warehouse ? `${c.warehouse.code} · ${c.warehouse.name}` : 'Warehouse';
    const withPrices = prices && c.lines.some((l) => 'rate' in l && l.rate !== null && l.rate !== undefined);
    // Fabric to or from dyeing / compacting: GG, GSM and dia columns, the yarn party as the particulars.
    const fabric = c.lines.some((l) => l.fabric);
    const buffer = await renderChallanPdf({
      title: received ? 'Received Challan' : 'Delivery Challan',
      number: c.challanNo,
      date: c.date,
      company,
      blocks: [
        {
          label: received ? 'Received from' : 'Delivered to',
          lines: [
            [c.party, true],
            // The party's full address from Parties (e.g. the dyeing mill's), then their DC.
            ...(c.partyDetails?.lines ?? []).map((line) => [line] as [string]),
            ...(c.partyRef ? [[`Their DC / bill no ${c.partyRef}`] as [string]] : []),
          ],
        },
        {
          label: received ? 'Received into' : 'Delivered from',
          lines: [
            [warehouse, true],
            [store],
            ...(c.warehouse?.location ? [[c.warehouse.location] as [string]] : []),
            [`Vehicle ${c.vehicleNo || '—'}`],
          ],
        },
      ],
      references: [
        { label: 'Store', value: STORE_LABEL[c.section] },
        { label: 'Date', value: pdfDate(c.date, timezone) },
      ],
      columns: [
        { label: '#', weight: 5 },
        { label: fabric ? 'Particulars' : 'Item', weight: (withPrices ? 35 : 47) - (fabric ? 2 : 0) },
        // No GF / FF code on a fabric challan: the mills go by the party, count and fabric.
        ...(fabric ? [] : [{ label: 'Code', weight: 16 }]),
        ...(fabric ? (['GG', 'GSM', 'Dia'] as const).map((label) => ({ label, weight: 6 })) : []),
        { label: fabric ? 'Rolls' : 'Count', weight: 14, align: 'right' },
        { label: 'Weight', weight: 18, align: 'right' },
        ...(withPrices ? [{ label: 'Amount', weight: 12, align: 'right' as const }] : []),
      ],
      rows: c.lines.map((l, i) => ({
        sub: l.fabric ? fabricSubText(l.fabric) || undefined : undefined,
        cells: [
          String(i + 1),
          l.fabric?.yarns.find((y) => y.party)?.party ?? l.name,
          ...(fabric ? [] : [l.code]),
          ...(fabric ? [l.fabric?.gauge || '—', l.fabric?.gsm || '—', l.fabric?.dia || '—'] : []),
          `${l.count} ${l.unit}`,
          pdfQuantity(l.weightKg, 'KG', true),
          ...(withPrices ? ['amount' in l && l.amount != null ? pdfMoney(l.amount) : '—'] : []),
        ],
      })),
      totals: [
        [`Total · ${c.lines.length} item${c.lines.length === 1 ? '' : 's'} · ${c.totalCount} count`, pdfQuantity(c.totalKg, 'KG')],
        ...(withPrices && 'totalAmount' in c && c.totalAmount ? [['Value', pdfMoney(c.totalAmount)] as [string, string]] : []),
      ],
      notes: c.notes,
      issued: `Issued ${pdfDate(c.createdAt, timezone, true)} · computer-generated challan`,
      signatures: received
        ? ['Delivered by', 'Received by (godown)', `For ${company.legalName || company.name || 'the company'}`]
        : ['Received by', `For ${company.legalName || company.name || 'the company'}`],
    });
    return { buffer, fileName: `${c.challanNo}.pdf` };
  }

  /** Material comes into a store: one received challan, and every line on it a new item with a new code. */
  async receive(dto: ReceiveDto, user: AuthUser, prices: boolean) {
    const { challanId } = await this.prisma.$transaction((tx) => this.receiveTx(tx, dto, user.id, prices));
    await this.parties?.ensureByName(dto.party);
    return this.challan(challanId, prices);
  }

  /**
   * A received challan inside a transaction: each line a new item with a new code. `source` marks challans made by
   * another module (e.g. knitting), which are cancelled there and not from the warehouse.
   */
  async receiveTx(tx: Prisma.TransactionClient, dto: ReceiveDto, userId: string, prices: boolean, source?: string) {
    const date = new Date(dto.date);
    const year = date.getFullYear();
    const warehouse = await this.receivingWarehouse(tx, dto.warehouseId);
    const challan = await tx.storeChallan.create({
      data: {
        challanNo: await documentNo(tx, CHALLAN_PREFIX.RECEIVED, date),
        kind: 'RECEIVED',
        section: dto.section,
        warehouseId: warehouse.id,
        date,
        party: dto.party,
        partyRef: dto.partyRef || null,
        vehicleNo: dto.vehicleNo || null,
        notes: dto.notes || null,
        source: source ?? null,
        createdById: userId,
      },
    });
    const items: Array<{ id: string; code: string }> = [];
    for (const line of dto.lines) {
      // Yarn received at the warehouse is named by its count: a count typed that is not in the master is added to it.
      if (dto.section === 'YARN' && !source) line.name = (await ensureYarnCount(tx, line.name)) || line.name;
      const sequence = await nextSequence(tx, `STORE-${SECTION_PREFIX[dto.section]}-${year}`);
      const code = `${SECTION_PREFIX[dto.section]}${String(year).slice(-2)}-${String(sequence).padStart(4, '0')}`;
      // Only admins see and set prices.
      // A total price is kept exactly on the challan; the item's rate is worked out per KG from it.
      const total = prices && line.amount !== undefined && line.amount !== null ? line.amount : null;
      const rate = total !== null ? round(total / line.weightKg, 2) : prices ? (line.rate ?? null) : null;
      const rateOn = total !== null ? 'KG' : (line.rateOn ?? 'KG');
      const item = await tx.storeItem.create({
        data: {
          code,
          section: dto.section,
          warehouseId: warehouse.id,
          name: line.name,
          unit: line.unit,
          weightKg: line.weightKg,
          count: line.count,
          balanceKg: line.weightKg,
          balanceCount: line.count,
          rate,
          rateOn,
          notes: line.notes || null,
        },
      });
      items.push({ id: item.id, code: item.code });
      await tx.storeChallanLine.create({
        data: {
          challanId: challan.id,
          itemId: item.id,
          weightKg: line.weightKg,
          count: line.count,
          rate,
          amount: total ?? amountOf(rate, rateOn, line.weightKg, line.count),
        },
      });
    }
    await tx.auditLog.create({
      data: {
        actorId: userId,
        action: 'STORE_RECEIVED',
        module: 'warehouse',
        entity: 'StoreChallan',
        entityId: challan.id,
        newValue: JSON.parse(JSON.stringify(dto)) as Prisma.InputJsonValue,
      },
    });
    return { challanId: challan.id, challanNo: challan.challanNo, items };
  }

  /** Items go out of a store by code: one delivery challan; each item's balance goes down. */
  async deliver(dto: DeliverDto, user: AuthUser, prices: boolean) {
    const { challanId } = await this.prisma.$transaction((tx) => this.deliverTx(tx, dto, user.id));
    return this.challan(challanId, prices);
  }

  /** A delivery challan inside a transaction; `source` as for `receiveTx`. */
  async deliverTx(tx: Prisma.TransactionClient, dto: DeliverDto, userId: string, source?: string) {
    const ids = dto.lines.map((l) => l.itemId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('An item is on the challan twice: put it on one line');
    const date = new Date(dto.date);
    const items = await tx.storeItem.findMany({ where: { id: { in: ids } } });
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const line of dto.lines) {
      const item = byId.get(line.itemId);
      if (!item) throw new NotFoundException('An item on the challan was not found');
      if (item.section !== dto.section) throw new BadRequestException(`${item.code} is not in this store`);
    }
    // One challan leaves one warehouse: the one its items are kept in.
    const warehouseIds = new Set(items.map((i) => i.warehouseId));
    if (warehouseIds.size > 1)
      throw new BadRequestException('The items are in different warehouses: make one delivery challan per warehouse');
    const warehouseId = items[0]?.warehouseId ?? null;
    if (dto.warehouseId && warehouseId && dto.warehouseId !== warehouseId)
      throw new BadRequestException('These items are not in the chosen warehouse');
    const challan = await tx.storeChallan.create({
      data: {
        challanNo: await documentNo(tx, CHALLAN_PREFIX.DELIVERY, date),
        kind: 'DELIVERY',
        section: dto.section,
        warehouseId,
        date,
        party: dto.party,
        vehicleNo: dto.vehicleNo || null,
        notes: dto.notes || null,
        source: source ?? null,
        createdById: userId,
      },
    });
    for (const line of dto.lines) {
      const item = byId.get(line.itemId)!;
      // Taken only if that much is still there, checked and reduced in one step so two challans can't both take it.
      const taken = await tx.storeItem.updateMany({
        where: { id: item.id, balanceKg: { gte: line.weightKg }, balanceCount: { gte: line.count } },
        data: { balanceKg: { decrement: line.weightKg }, balanceCount: { decrement: line.count } },
      });
      if (!taken.count) {
        const now = await tx.storeItem.findUniqueOrThrow({ where: { id: item.id } });
        throw new ConflictException(`${item.code} has only ${Number(now.balanceKg)} KG and ${now.balanceCount} ${now.unit} left`);
      }
      const rate = num(item.rate);
      await tx.storeChallanLine.create({
        data: {
          challanId: challan.id,
          itemId: item.id,
          weightKg: line.weightKg,
          count: line.count,
          rate,
          amount: amountOf(rate, item.rateOn, line.weightKg, line.count),
        },
      });
    }
    await tx.auditLog.create({
      data: {
        actorId: userId,
        action: 'STORE_DELIVERED',
        module: 'warehouse',
        entity: 'StoreChallan',
        entityId: challan.id,
        newValue: JSON.parse(JSON.stringify(dto)) as Prisma.InputJsonValue,
      },
    });
    return { challanId: challan.id, challanNo: challan.challanNo };
  }

  /**
   * Cancels a challan. A delivery challan puts its items back in stock. A received challan removes its items, refused
   * once any of them has gone out (cancel those delivery challans first). Challans made by knitting are cancelled there.
   */
  async remove(id: string, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const c = await tx.storeChallan.findUnique({ where: { id } });
      if (c?.source)
        throw new ConflictException(
          c.source === 'DYE-PICKED'
            ? `${c.challanNo} is used by a dyeing lot: take that step back on the Dyeing & Compacting page first`
            : c.source.startsWith('DYE')
              ? `${c.challanNo} was made by a dyeing lot: change it from the Dyeing & Compacting page`
              : `${c.challanNo} was made by knitting: change it from the Knitting page`,
        );
      await this.removeTx(tx, id, user.id);
    });
    return { ok: true };
  }

  async removeTx(tx: Prisma.TransactionClient, id: string, userId: string) {
    const c = await tx.storeChallan.findUnique({ where: { id }, include: challanInclude });
    if (!c) throw new NotFoundException('Challan not found');
    if (c.kind === 'DELIVERY') {
      for (const l of c.lines)
        await tx.storeItem.update({
          where: { id: l.itemId },
          data: { balanceKg: { increment: l.weightKg }, balanceCount: { increment: l.count } },
        });
      await tx.storeChallan.delete({ where: { id } });
    } else {
      const itemIds = c.lines.map((l) => l.itemId);
      const out = await tx.storeChallanLine.findFirst({
        where: { itemId: { in: itemIds }, challanId: { not: id } },
        include: { challan: true, item: true },
      });
      if (out) throw new ConflictException(`${out.item.code} went out on ${out.challan.challanNo}: cancel that challan first`);
      await tx.storeChallan.delete({ where: { id } });
      await tx.storeItem.deleteMany({ where: { id: { in: itemIds } } });
    }
    await tx.auditLog.create({
      data: {
        actorId: userId,
        action: 'STORE_CHALLAN_CANCELLED',
        module: 'warehouse',
        entity: 'StoreChallan',
        entityId: id,
        previousValue: { challanNo: c.challanNo, kind: c.kind, party: c.party },
      },
    });
  }

  /*
   * Live challans: a challan another module (knitting) keeps in step with its own records, line by line, as they
   * change. Each line is set to a total; the item's balance moves by the difference.
   */

  /** An empty challan for `setReceivedTx` / `setDeliveredTx` to fill. A received one goes into the default warehouse. */
  async openChallanTx(
    tx: Db,
    head: {
      kind: StoreChallanKind;
      section: StoreSection;
      date: string;
      party: string;
      partyRef?: string;
      notes?: string;
      warehouseId?: string | null;
    },
    userId: string,
    source: string,
  ) {
    const date = new Date(head.date);
    const warehouseId =
      head.kind === 'RECEIVED' ? (await this.receivingWarehouse(tx, head.warehouseId ?? undefined)).id : (head.warehouseId ?? null);
    return tx.storeChallan.create({
      data: {
        challanNo: await documentNo(tx, CHALLAN_PREFIX[head.kind], date),
        kind: head.kind,
        section: head.section,
        warehouseId,
        date,
        party: head.party,
        partyRef: head.partyRef || null,
        notes: head.notes || null,
        source,
        createdById: userId,
      },
    });
  }

  /**
   * Sets how much of an item a live received challan brought in. A new item (no `itemId`) gets the next code of its
   * store; set to nothing, the item is removed. Refused when that would leave less than has already gone out.
   * Returns the item's id, or null once removed.
   */
  async setReceivedTx(
    tx: Db,
    challanId: string,
    itemId: string | null,
    line: { name: string; unit: string; weightKg: number; count: number; notes?: string },
  ) {
    const weightKg = round(Math.max(0, line.weightKg));
    const count = Math.max(0, Math.round(line.count));
    const challan = await tx.storeChallan.findUniqueOrThrow({ where: { id: challanId } });
    if (!itemId) {
      if (weightKg <= 0) return null;
      const year = challan.date.getFullYear();
      const sequence = await nextSequence(tx, `STORE-${SECTION_PREFIX[challan.section]}-${year}`);
      const item = await tx.storeItem.create({
        data: {
          code: `${SECTION_PREFIX[challan.section]}${String(year).slice(-2)}-${String(sequence).padStart(4, '0')}`,
          section: challan.section,
          warehouseId: challan.warehouseId,
          name: line.name,
          unit: line.unit,
          weightKg,
          count,
          balanceKg: weightKg,
          balanceCount: count,
          notes: line.notes || null,
        },
      });
      await tx.storeChallanLine.create({ data: { challanId, itemId: item.id, weightKg, count } });
      return item.id;
    }
    const item = await tx.storeItem.findUniqueOrThrow({ where: { id: itemId } });
    const outKg = round(Number(item.weightKg) - Number(item.balanceKg));
    const outCount = item.count - item.balanceCount;
    if (weightKg + 0.0005 < outKg || count < outCount)
      throw new ConflictException(`${item.code}: ${outKg} KG and ${outCount} ${item.unit} of it already went out, so it can't be less`);
    if (weightKg <= 0) {
      await tx.storeChallanLine.deleteMany({ where: { challanId, itemId } });
      await tx.storeItem.delete({ where: { id: itemId } });
      return null;
    }
    await tx.storeItem.update({
      where: { id: itemId },
      data: {
        name: line.name,
        notes: line.notes || null,
        weightKg,
        count,
        balanceKg: round(weightKg - outKg),
        balanceCount: count - outCount,
      },
    });
    await tx.storeChallanLine.updateMany({ where: { challanId, itemId }, data: { weightKg, count } });
    return itemId;
  }

  /** Sets how much of an item a live delivery challan takes out; more is taken only if the store still has it. */
  async setDeliveredTx(tx: Db, challanId: string, itemId: string, weightKg: number, count: number) {
    weightKg = round(Math.max(0, weightKg));
    count = Math.max(0, Math.round(count));
    const line = await tx.storeChallanLine.findFirst({ where: { challanId, itemId } });
    const moreKg = round(weightKg - Number(line?.weightKg ?? 0));
    const moreCount = count - (line?.count ?? 0);
    if (moreKg > 0 || moreCount > 0) {
      const taken = await tx.storeItem.updateMany({
        where: { id: itemId, balanceKg: { gte: Math.max(0, moreKg) }, balanceCount: { gte: Math.max(0, moreCount) } },
        data: { balanceKg: { decrement: moreKg }, balanceCount: { decrement: moreCount } },
      });
      if (!taken.count) {
        const now = await tx.storeItem.findUniqueOrThrow({ where: { id: itemId } });
        throw new ConflictException(`${now.code} has only ${Number(now.balanceKg)} KG left in the store`);
      }
    } else if (moreKg < 0 || moreCount < 0) {
      await tx.storeItem.update({
        where: { id: itemId },
        data: { balanceKg: { decrement: moreKg }, balanceCount: { decrement: moreCount } },
      });
    }
    if (weightKg <= 0 && count <= 0) {
      if (line) await tx.storeChallanLine.delete({ where: { id: line.id } });
      return;
    }
    const item = await tx.storeItem.findUniqueOrThrow({ where: { id: itemId } });
    const rate = num(item.rate);
    const amount = amountOf(rate, item.rateOn, weightKg, count);
    if (line) await tx.storeChallanLine.update({ where: { id: line.id }, data: { weightKg, count, rate, amount } });
    else await tx.storeChallanLine.create({ data: { challanId, itemId, weightKg, count, rate, amount } });
  }

  /** Removes a live challan left with no lines; true when removed. */
  async dropIfEmptyTx(tx: Db, challanId: string) {
    if (await tx.storeChallanLine.count({ where: { challanId } })) return false;
    await tx.storeChallan.delete({ where: { id: challanId } });
    return true;
  }
}
