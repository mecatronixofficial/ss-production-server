import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { lockKeys } from '../common/locks';
import { cleanName, nameKey, round2 } from '../finance/money-rules';
import { PartyDto, UpdatePartyDto } from './dto/party.dto';
import { MastersService } from './masters.service';
import { lockTextiles, nextTextileCode } from './textiles';

type Tx = Prisma.TransactionClient;
type Db = PrismaService | Tx;
type Kind = 'supplier' | 'mill' | 'textile';

/** Mills a party creates do all three kinds of job work. */
const ALL_SERVICES = 'KNITTING,DYEING,COMPACTING';

/** Shared details a party keeps; each linked record takes the ones it has columns for. */
type Details = {
  name: string;
  contactPerson: string | null;
  mobile: string | null;
  alternateMobile: string | null;
  email: string | null;
  gst: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  paymentTerms: string | null;
  notes: string | null;
  active: boolean;
};

const SUPPLIER_KEYS = ['name', 'contactPerson', 'mobile', 'email', 'gst', 'address', 'paymentTerms', 'active'] as const;
const MILL_KEYS = ['name', 'contactPerson', 'mobile', 'alternateMobile', 'email', 'gst', 'address', 'city', 'state', 'paymentTerms', 'notes', 'active'] as const;
const TEXTILE_KEYS = ['name', 'contactPerson', 'mobile', 'email', 'gst', 'address', 'city', 'paymentTerms', 'notes', 'active'] as const;

/** The given details that are set (undefined ones are left alone on update). */
const pick = <K extends keyof Details>(data: Partial<Details>, keys: readonly K[]) => {
  const out: Partial<Pick<Details, K>> = {};
  for (const key of keys) if (data[key] !== undefined) out[key] = data[key];
  return out;
};

/** The next `<prefix><n>` after the highest in use in a table. Codes are never reused. Call under the party lock. */
async function nextCode(db: Db, table: 'Party' | 'Supplier' | 'Mill', prefix: string, pad: number) {
  const pattern = `^${prefix}[0-9]{1,9}$`;
  const [{ max }] = await db.$queryRaw<Array<{ max: number }>>`
    SELECT COALESCE(MAX(CAST(SUBSTRING("code" FROM ${prefix.length + 1}::int) AS INTEGER)), 0) AS "max"
    FROM ${Prisma.raw(`"${table}"`)} WHERE "code" ~* ${pattern}`;
  return `${prefix}${String(Number(max) + 1).padStart(pad, '0')}`;
}
const nextPartyCode = (db: Db) => nextCode(db, 'Party', 'PTY-', 5);
const nextSupplierCode = (db: Db) => nextCode(db, 'Supplier', 'DST-', 5);
const nextMillCode = (db: Db) => nextCode(db, 'Mill', 'PC-', 3);

/** Trims text (blank → null), capitalises GSTIN, and tidies the name's spacing. */
function clean(d: UpdatePartyDto) {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(d)) {
    if (key === 'creditLimit' || key === 'openingBalance') continue;
    data[key] = typeof value === 'string' ? value.trim() || null : value;
  }
  if (typeof data.gst === 'string') data.gst = data.gst.toUpperCase();
  if (typeof d.name === 'string') data.name = cleanName(d.name);
  return data as Partial<Details>;
}

/** Opening balance: plus is what they owed (on the sales account), minus what you owed (on the purchase account). */
const splitOpening = (value: number | null | undefined) => {
  const v = value ?? 0;
  return { owedByThem: v > 0 ? v : 0, owedToThem: v < 0 ? -v : 0 };
};

/**
 * Parties: one record per firm, whatever you do with it. Each party keeps a distributor (Supplier) record for
 * purchases and payments, a Mill record for production job work, and a Textile record for sales and money received,
 * all with its details. Existing records, and ones created elsewhere (e.g. a textile typed on a sale), are joined to
 * a party by GSTIN or name when the Parties list loads.
 */
@Injectable()
export class PartiesService {
  private readonly log = new Logger(PartiesService.name);

  constructor(
    private prisma: PrismaService,
    private masters: MastersService,
  ) {}

  /** Every party with its net balance: what they owe on sales minus what you owe on purchases. */
  async list() {
    await this.sync();
    const [parties, suppliers, textiles] = await Promise.all([
      this.prisma.party.findMany({
        orderBy: [{ active: 'desc' }, { name: 'asc' }],
        include: {
          supplier: { select: { id: true } },
          mill: { select: { id: true, purchaseSupplier: { select: { id: true } } } },
          textile: { select: { id: true } },
        },
      }),
      this.masters.suppliers({}),
      this.masters.textiles(),
    ]);
    const supplierBy = new Map(suppliers.map((row) => [row.id, row]));
    const textileBy = new Map(textiles.map((row) => [row.id, row]));
    return parties.map(({ supplier, mill, textile, ...party }) => {
      const buy = supplier ? supplierBy.get(supplier.id) : undefined;
      // Purchases made from the mill before it became a party stay on the mill's own purchase account.
      const millBuy = mill?.purchaseSupplier ? supplierBy.get(mill.purchaseSupplier.id) : undefined;
      const sell = textile ? textileBy.get(textile.id) : undefined;
      const payable = round2((buy?.balance ?? 0) + (millBuy?.balance ?? 0));
      const receivable = sell?.balance ?? 0;
      return {
        ...party,
        supplierId: supplier?.id ?? null,
        millSupplierId: millBuy?.id ?? null,
        millId: mill?.id ?? null,
        textileId: textile?.id ?? null,
        creditLimit: sell?.creditLimit ?? null,
        openingBalance: round2((sell?.openingBalance ?? 0) - Number(buy?.openingBalance ?? 0)),
        payable,
        receivable,
        /** Plus: they owe you. Minus: you owe them. */
        balance: round2(receivable - payable),
        openPurchaseOrders: (buy?.openPurchaseOrders ?? 0) + (millBuy?.openPurchaseOrders ?? 0),
        chequesPending: sell?.chequesPending ?? 0,
        lastSaleAt: sell?.lastSaleAt ?? null,
        lastOrderDate: buy?.lastOrderDate ?? millBuy?.lastOrderDate ?? null,
      };
    });
  }

  nextCode() {
    return nextPartyCode(this.prisma);
  }

  /** Active party names, for pickers on other pages (e.g. Yarn Received). */
  async names() {
    await this.sync();
    const rows = await this.prisma.party.findMany({ where: { active: true }, select: { name: true }, orderBy: { name: 'asc' } });
    return rows.map((row) => row.name);
  }

  /**
   * Makes sure a name typed elsewhere (e.g. the supplier on a yarn delivery) is a party: joins it to an existing one
   * by name, or adds a new party with just that name. Never fails the caller.
   */
  async ensureByName(name: string) {
    const clean = cleanName(name);
    if (!clean) return;
    try {
      await this.sync();
      if (await this.prisma.party.findFirst({ where: { nameKey: nameKey(clean) }, select: { id: true } })) return;
      await this.create({ name: clean });
    } catch (error) {
      this.log.warn(`Could not add party ${clean}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A new party, with its distributor, mill and textile records. */
  async create(d: PartyDto) {
    const data = clean(d) as Details;
    const key = nameKey(d.name);
    const opening = splitOpening(d.openingBalance);
    return this.prisma.$transaction(async (tx) => {
      await lockKeys(tx, 'party:sync');
      await lockTextiles(tx, d.name);
      await this.assertNameFree(tx, data.name);
      const party = await tx.party.create({ data: { ...data, nameKey: key, code: await nextPartyCode(tx) } });
      await tx.supplier.create({ data: { ...pick(data, SUPPLIER_KEYS), name: data.name, code: await nextSupplierCode(tx), openingBalance: opening.owedToThem, partyId: party.id } });
      await tx.mill.create({ data: { ...pick(data, MILL_KEYS), name: data.name, code: await nextMillCode(tx), services: ALL_SERVICES, partyId: party.id } });
      await tx.textile.create({
        data: { ...pick(data, TEXTILE_KEYS), name: data.name, nameKey: key, code: await nextTextileCode(tx), creditLimit: d.creditLimit ?? null, openingBalance: opening.owedByThem, partyId: party.id },
      });
      return party;
    });
  }

  /** Saves the party and copies its details to its distributor, mill and textile records. */
  async update(id: string, d: UpdatePartyDto) {
    const data = clean(d);
    const renamed = typeof data.name === 'string';
    const result = await this.prisma.$transaction(async (tx) => {
      await lockKeys(tx, 'party:sync');
      if (renamed) await lockTextiles(tx, data.name!);
      const party = await tx.party.findUnique({ where: { id }, include: { supplier: true, mill: { include: { purchaseSupplier: true } }, textile: true } });
      if (!party) throw new NotFoundException('Party not found');
      if (renamed) await this.assertNameFree(tx, data.name!, party);
      const updated = await tx.party.update({ where: { id }, data: { ...data, ...(renamed ? { nameKey: nameKey(data.name!) } : {}) } });
      const opening = d.openingBalance !== undefined ? splitOpening(d.openingBalance) : null;
      if (party.supplier) {
        await tx.supplier.update({ where: { id: party.supplier.id }, data: { ...pick(data, SUPPLIER_KEYS), ...(opening ? { openingBalance: opening.owedToThem } : {}) } });
      }
      if (party.mill) {
        await tx.mill.update({ where: { id: party.mill.id }, data: pick(data, MILL_KEYS) });
        if (party.mill.purchaseSupplier) await tx.supplier.update({ where: { id: party.mill.purchaseSupplier.id }, data: pick(data, ['name', 'active'] as const) });
      }
      if (party.textile) {
        await tx.textile.update({
          where: { id: party.textile.id },
          data: {
            ...pick(data, TEXTILE_KEYS),
            ...(renamed ? { nameKey: nameKey(data.name!) } : {}),
            ...(d.creditLimit !== undefined ? { creditLimit: d.creditLimit } : {}),
            ...(opening ? { openingBalance: opening.owedByThem } : {}),
          },
        });
        // Bills not yet dispatched follow a renamed party; dispatched ones keep the name they were printed with.
        if (renamed) await tx.sale.updateMany({ where: { textileId: party.textile.id, status: { in: ['PENDING', 'REJECTED'] } }, data: { partyName: updated.name } });
      }
      return updated;
    });
    // Fill in any record the party was missing.
    await this.sync();
    return result;
  }

  /** One party per name (and mill and textile names are unique too). */
  private async assertNameFree(tx: Tx, name: string, self?: { id: string; mill: { id: string } | null; textile: { id: string } | null }) {
    const key = nameKey(name);
    const party = await tx.party.findFirst({ where: { nameKey: key, ...(self ? { id: { not: self.id } } : {}) } });
    if (party) throw new ConflictException(`${party.code} · ${party.name} already exists${party.active ? '' : ' (inactive)'}`);
    const textile = await tx.textile.findFirst({ where: { nameKey: key, ...(self?.textile ? { id: { not: self.textile.id } } : {}) } });
    if (textile) throw new ConflictException(`${textile.name} is already used by textile ${textile.code}`);
    const mill = await tx.mill.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, ...(self?.mill ? { id: { not: self.mill.id } } : {}) } });
    if (mill) throw new ConflictException(`${mill.name} is already used by mill ${mill.code}`);
  }

  /**
   * Joins records with no party to one (same GSTIN, or same name when GSTINs don't disagree), making a party for
   * those with no match, then gives every party the records it is missing. Cheap when there is nothing to do.
   */
  async sync() {
    const [suppliers, mills, textiles, incomplete] = await Promise.all([
      this.prisma.supplier.count({ where: { partyId: null, millId: null } }),
      this.prisma.mill.count({ where: { partyId: null } }),
      this.prisma.textile.count({ where: { partyId: null } }),
      this.prisma.party.count({ where: { OR: [{ supplier: { is: null } }, { mill: { is: null } }, { textile: { is: null } }] } }),
    ]);
    if (!suppliers && !mills && !textiles && !incomplete) return;
    await this.prisma.$transaction(
      async (tx) => {
        await lockKeys(tx, 'party:sync', 'textile:code');
        await this.linkLoose(tx);
        await this.fillRoles(tx);
      },
      { timeout: 120_000 },
    );
  }

  private async linkLoose(tx: Tx) {
    const parties = await tx.party.findMany({ include: { supplier: { select: { id: true } }, mill: { select: { id: true } }, textile: { select: { id: true } } } });
    const has = new Map<string, Set<Kind>>();
    const gstOf = new Map<string, string | null>();
    const byGst = new Map<string, string>();
    const byName = new Map<string, string>();
    const index = (id: string, gst: string | null, key: string) => {
      gstOf.set(id, gst);
      if (gst && !byGst.has(gst)) byGst.set(gst, id);
      if (!byName.has(key)) byName.set(key, id);
    };
    for (const p of parties) {
      index(p.id, p.gst?.toUpperCase() ?? null, p.nameKey);
      has.set(p.id, new Set([...(p.supplier ? ['supplier' as const] : []), ...(p.mill ? ['mill' as const] : []), ...(p.textile ? ['textile' as const] : [])]));
    }

    const [suppliers, mills, textiles] = await Promise.all([
      tx.supplier.findMany({ where: { partyId: null, millId: null }, orderBy: { createdAt: 'asc' } }),
      tx.mill.findMany({ where: { partyId: null }, orderBy: { createdAt: 'asc' } }),
      tx.textile.findMany({ where: { partyId: null }, orderBy: { createdAt: 'asc' } }),
    ]);
    const loose: Array<{ kind: Kind; id: string; details: Details }> = [
      ...suppliers.map((r) => ({ kind: 'supplier' as const, id: r.id, details: { ...blankDetails(r), name: r.name } })),
      ...mills.map((r) => ({ kind: 'mill' as const, id: r.id, details: { ...blankDetails(r), name: r.name } })),
      ...textiles.map((r) => ({ kind: 'textile' as const, id: r.id, details: { ...blankDetails(r), name: r.name } })),
    ];

    for (const { kind, id, details } of loose) {
      const gst = details.gst?.trim().toUpperCase() || null;
      const key = nameKey(details.name);
      let partyId = gst ? byGst.get(gst) : undefined;
      if (!partyId) {
        const sameName = byName.get(key);
        // Two different GSTINs are two firms, even with the same name.
        if (sameName && !(gst && gstOf.get(sameName) && gstOf.get(sameName) !== gst)) partyId = sameName;
      }
      // A second record of the same kind (e.g. two distributors with one name) gets a party of its own.
      if (partyId && has.get(partyId)!.has(kind)) partyId = undefined;
      if (!partyId) {
        const party = await tx.party.create({ data: { ...details, name: cleanName(details.name), nameKey: key, gst, code: await nextPartyCode(tx) } });
        partyId = party.id;
        index(party.id, gst, key);
        has.set(party.id, new Set());
      } else {
        // Fill what the party doesn't have yet from this record (never overwrites).
        const current = await tx.party.findUniqueOrThrow({ where: { id: partyId } });
        const fill: Record<string, unknown> = {};
        for (const [field, value] of Object.entries(details)) {
          if (field === 'name' || field === 'active' || value === null) continue;
          if (current[field as keyof typeof current] === null) fill[field] = field === 'gst' ? gst : value;
        }
        if (details.active && !current.active) fill.active = true;
        if (Object.keys(fill).length) await tx.party.update({ where: { id: partyId }, data: fill });
        if (fill.gst && gst) index(partyId, gst, key);
      }
      if (kind === 'supplier') await tx.supplier.update({ where: { id }, data: { partyId } });
      if (kind === 'mill') await tx.mill.update({ where: { id }, data: { partyId } });
      if (kind === 'textile') await tx.textile.update({ where: { id }, data: { partyId } });
      has.get(partyId)!.add(kind);
    }
  }

  private async fillRoles(tx: Tx) {
    const parties = await tx.party.findMany({
      where: { OR: [{ supplier: { is: null } }, { mill: { is: null } }, { textile: { is: null } }] },
      include: { supplier: { select: { id: true } }, mill: { include: { purchaseSupplier: { select: { id: true } } } }, textile: { select: { id: true } } },
    });
    for (const party of parties) {
      const data: Details = { ...party };
      if (!party.supplier) {
        // A mill already bought from has a purchase account: it becomes the party's, history and all.
        const millAccount = party.mill?.purchaseSupplier;
        if (millAccount) await tx.supplier.update({ where: { id: millAccount.id }, data: { partyId: party.id, millId: null, ...pick(data, SUPPLIER_KEYS) } });
        else await tx.supplier.create({ data: { ...pick(data, SUPPLIER_KEYS), name: data.name, code: await nextSupplierCode(tx), partyId: party.id } });
      }
      if (!party.mill) {
        const clash = await tx.mill.findFirst({ where: { name: { equals: data.name, mode: 'insensitive' } }, select: { code: true } });
        if (clash) this.log.warn(`Party ${party.code}: mill name ${data.name} is taken by ${clash.code}; no mill record made`);
        else await tx.mill.create({ data: { ...pick(data, MILL_KEYS), name: data.name, code: await nextMillCode(tx), services: ALL_SERVICES, partyId: party.id } });
      }
      if (!party.textile) {
        const clash = await tx.textile.findUnique({ where: { nameKey: party.nameKey }, select: { code: true } });
        if (clash) this.log.warn(`Party ${party.code}: textile name ${data.name} is taken by ${clash.code}; no textile record made`);
        else await tx.textile.create({ data: { ...pick(data, TEXTILE_KEYS), name: data.name, nameKey: party.nameKey, code: await nextTextileCode(tx), partyId: party.id } });
      }
    }
  }
}

/** The shared details a distributor, mill or textile record has (others null). */
function blankDetails(r: Partial<Record<keyof Details, unknown>>): Details {
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  return {
    name: typeof r.name === 'string' ? r.name : '',
    contactPerson: text(r.contactPerson),
    mobile: text(r.mobile),
    alternateMobile: text(r.alternateMobile),
    email: text(r.email),
    gst: text(r.gst),
    address: text(r.address),
    city: text(r.city),
    state: text(r.state),
    paymentTerms: text(r.paymentTerms),
    notes: text(r.notes),
    active: r.active !== false,
  };
}
