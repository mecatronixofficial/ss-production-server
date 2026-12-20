import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { PrismaService } from '../prisma/prisma.service';
import { LotChargesDto } from './dto/dyeing.dto';

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;
const r2 = (value: number) => round(value, 2);
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const isDay = (value?: string) => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
const num = (d: Prisma.Decimal | null | undefined) => (d === null || d === undefined ? null : Number(d));
const pct = (part: number, whole: number) => (whole > 0 ? round((part / whole) * 100, 1) : 0);
/** Sales that count: waiting for dispatch or dispatched (not rejected or cancelled). */
const LIVE_SALES = ['PENDING', 'DISPATCHED'] as const;

/** What a knitting job gives each KG of its grey fabric: yarn per KG, its price, the knitting rate, the loss. */
type JobCost = {
  jobNo: string;
  status: string;
  completed: boolean;
  yarnCodes: string[];
  /** Yarn used per KG of fabric: above 1 by the knitting loss once the job is completed; 1 until then. */
  yarnPerKg: number;
  /** Average yarn price per KG (null when no yarn of the job has a price). */
  yarnRate: number | null;
  yarnNoRate: string[];
  /** Knitting charge per KG of fabric by machine, and the job's average. */
  machineRate: Map<string, number | null>;
  machineCodes: Map<string, string>;
  machineFabric: Map<string, number>;
  /** Machines whose fabric went into each grey fabric item (machines with their own GF code). */
  itemMachines: Map<string, string[]>;
  jobYarnKg: number;
  jobFabricKg: number;
  jobLossKg: number | null;
};

/**
 * Fabric profit: each finished fabric (FF code, from a completed dye lot) traced back to its grey fabric, the
 * knitting job and the yarn, with every cost: yarn (with the knitting loss, once the job is fully completed),
 * knitting charge, dyeing charge and compacting charge; the losses at each step and what they cost; and what the
 * fabric sold for. Profit = sales − cost of the KG sold; the rest is stock at cost.
 */
@Injectable()
export class FabricProfitService {
  constructor(private prisma: PrismaService) {}

  async profit(filter: { from?: string; to?: string }) {
    if ((filter.from || filter.to) && (!isDay(filter.from) || !isDay(filter.to))) throw new BadRequestException('Give from and to as YYYY-MM-DD');
    if (filter.from && filter.to && filter.from > filter.to) throw new BadRequestException('From must be before to');
    const lots = await this.prisma.dyeLot.findMany({
      where: {
        status: 'COMPLETED',
        ...(filter.from && filter.to ? { finishedDate: { gte: new Date(filter.from), lte: new Date(filter.to) } } : {}),
      },
      include: { greys: { include: { item: { select: { id: true, code: true, name: true } } } } },
      orderBy: [{ finishedDate: 'desc' }, { lotNo: 'desc' }],
    });

    // Each finished lot's FF code.
    const finishedIds = lots.map((l) => l.finishedChallanId).filter((x): x is string => !!x);
    const ffLines = finishedIds.length
      ? await this.prisma.storeChallanLine.findMany({ where: { challanId: { in: finishedIds } }, select: { challanId: true, item: { select: { code: true, balanceKg: true } } } })
      : [];
    const ffOf = new Map(ffLines.map((l) => [l.challanId, l.item]));

    const jobs = await this.jobCosts(lots.flatMap((l) => l.greys.map((g) => g.itemId)));

    // What each FF code sold for.
    const codes = [...new Set([...ffOf.values()].map((i) => i.code))];
    const saleItems = codes.length
      ? await this.prisma.saleItem.findMany({
          where: { itemCode: { in: codes }, sale: { status: { in: [...LIVE_SALES] } } },
          select: { itemCode: true, unit: true, quantity: true, dispatchedQty: true, rate: true, sale: { select: { id: true, saleNo: true, saleDate: true, partyName: true, status: true } } },
        })
      : [];

    const rows = lots.map((lot) => {
      const greyKg = Number(lot.greyKg);
      const dyedKg = num(lot.dyedKg) ?? greyKg;
      const finishedKg = num(lot.finishedKg) ?? 0;
      const ff = lot.finishedChallanId ? ffOf.get(lot.finishedChallanId) : undefined;
      const warnings: string[] = [];

      // Yarn and knitting, grey fabric by grey fabric.
      let yarnKg = 0;
      let yarnCost = 0;
      let yarnPriced = 0;
      let knitLossKg = 0;
      let knitCharge = 0;
      let knitPriced = 0;
      let knitPending = false;
      const jobNos = new Set<string>();
      const lotKnitRate = num(lot.knittingRatePerKg);
      const yarnCodes = new Set<string>();
      for (const g of lot.greys) {
        const kg = Number(g.weightKg);
        const job = jobs.get(g.itemId);
        if (!job) {
          warnings.push(`${g.item.code} is not traced to a knitting job: no yarn cost for it`);
          if (lotKnitRate !== null) {
            knitCharge += kg * lotKnitRate;
            knitPriced += kg;
          }
          continue;
        }
        jobNos.add(job.jobNo);
        job.yarnCodes.forEach((c) => yarnCodes.add(c));
        if (!job.completed) knitPending = true;
        const used = kg * job.yarnPerKg;
        yarnKg += used;
        knitLossKg += used - kg;
        if (job.yarnRate !== null) {
          yarnCost += used * job.yarnRate;
          yarnPriced += kg;
        }
        for (const c of job.yarnNoRate) warnings.push(`No price on yarn ${c}`);
        // Knitting rate: the lot's own (set on this page), else the machines that knitted this grey fabric (else every
        // machine of the job), by fabric KG.
        if (lotKnitRate !== null) {
          knitCharge += kg * lotKnitRate;
          knitPriced += kg;
          continue;
        }
        const machineIds = job.itemMachines.get(g.itemId) ?? [...job.machineRate.keys()];
        let rateKg = 0;
        let rateSum = 0;
        for (const id of machineIds) {
          const rate = job.machineRate.get(id);
          const fab = job.machineFabric.get(id) ?? 0;
          if (rate == null) {
            if (fab > 0 || machineIds.length === 1) warnings.push(`No knitting rate on machine ${job.machineCodes.get(id) ?? ''}`.trim());
            continue;
          }
          const w = fab > 0 ? fab : 1;
          rateKg += w;
          rateSum += rate * w;
        }
        if (rateKg > 0) {
          knitCharge += kg * (rateSum / rateKg);
          knitPriced += kg;
        }
      }

      const dyeRate = num(lot.dyeingRatePerKg);
      const compRate = num(lot.compactingRatePerKg);
      const dyeCharge = num(lot.dyeingCharge) ?? (dyeRate !== null ? r2(dyeRate * greyKg) : null);
      const compCharge = num(lot.compactingCharge) ?? (compRate !== null ? r2(compRate * dyedKg) : null);
      if (dyeCharge === null) warnings.push('No dyeing charge');
      if (compCharge === null) warnings.push('No compacting charge');

      const totalCost = r2(yarnCost + knitCharge + (dyeCharge ?? 0) + (compCharge ?? 0));
      const costPerKg = finishedKg > 0 ? r2(totalCost / finishedKg) : 0;

      // Loss and its value at each step: the cost of a KG before that step.
      const dyeLossKg = round(greyKg - dyedKg);
      const compLossKg = round(dyedKg - finishedKg);
      const greyCostPerKg = greyKg > 0 ? (yarnCost + knitCharge) / greyKg : 0;
      const dyedCostPerKg = dyedKg > 0 ? (yarnCost + knitCharge + (dyeCharge ?? 0)) / dyedKg : 0;
      const yarnRateAvg = yarnKg > 0 && yarnCost > 0 ? yarnCost / yarnKg : 0;

      const sales = ff ? saleItems.filter((s) => s.itemCode === ff.code) : [];
      const soldKg = round(sales.reduce((t, s) => t + Number(s.dispatchedQty ?? s.quantity), 0));
      const salesAmount = r2(sales.reduce((t, s) => t + Number(s.dispatchedQty ?? s.quantity) * Number(s.rate), 0));
      const costOfSold = r2(costPerKg * soldKg);
      const stockKg = ff ? round(Number(ff.balanceKg)) : 0;
      if (sales.some((s) => s.unit.trim().toUpperCase() !== 'KG')) warnings.push('Some sales of it are not in KG');

      return {
        id: lot.id,
        lotNo: lot.lotNo,
        finishedCode: ff?.code ?? null,
        fabricName: lot.fabricName,
        colour: lot.colour,
        dyeingMill: lot.dyeingMill,
        compactingMill: lot.compactingMill,
        sentDate: dayOf(lot.sentDate),
        finishedDate: lot.finishedDate ? dayOf(lot.finishedDate) : null,
        greys: lot.greys.map((g) => ({ code: g.item.code, name: g.item.name, weightKg: round(Number(g.weightKg)) })),
        jobNos: [...jobNos],
        yarnCodes: [...yarnCodes],
        greyKg: round(greyKg),
        dyedKg: round(dyedKg),
        finishedKg: round(finishedKg),
        yarn: { kg: round(yarnKg), cost: r2(yarnCost), ratePerKg: yarnRateAvg ? r2(yarnRateAvg) : null, complete: yarnPriced >= greyKg - 0.0005 },
        knitting: {
          /** Null until every knitting job behind the lot is fully completed (its yarn all knitted or returned). */
          lossKg: knitPending ? null : round(knitLossKg),
          lossPct: knitPending ? null : pct(knitLossKg, yarnKg),
          lossValue: knitPending ? null : r2(knitLossKg * yarnRateAvg),
          pending: knitPending,
          charge: r2(knitCharge),
          ratePerKg: knitPriced > 0 ? r2(knitCharge / knitPriced) : null,
          /** The rate set on this lot (null: the machines' rate is used). */
          lotRatePerKg: lotKnitRate,
          complete: knitPriced >= greyKg - 0.0005,
        },
        dyeing: { lossKg: dyeLossKg, lossPct: pct(dyeLossKg, greyKg), lossValue: r2(dyeLossKg * greyCostPerKg), charge: dyeCharge, ratePerKg: dyeRate ?? (dyeCharge !== null && greyKg > 0 ? r2(dyeCharge / greyKg) : null) },
        compacting: { lossKg: compLossKg, lossPct: pct(compLossKg, dyedKg), lossValue: r2(compLossKg * dyedCostPerKg), charge: compCharge, ratePerKg: compRate ?? (compCharge !== null && dyedKg > 0 ? r2(compCharge / dyedKg) : null) },
        totalCost,
        costPerKg,
        sold: {
          kg: soldKg,
          amount: salesAmount,
          ratePerKg: soldKg > 0 ? r2(salesAmount / soldKg) : null,
          bills: sales.map((s) => ({ id: s.sale.id, saleNo: s.sale.saleNo, date: dayOf(s.sale.saleDate), party: s.sale.partyName, status: s.sale.status, kg: round(Number(s.dispatchedQty ?? s.quantity)), rate: r2(Number(s.rate)) })),
        },
        costOfSold,
        profit: r2(salesAmount - costOfSold),
        profitPerKg: soldKg > 0 ? r2((salesAmount - costOfSold) / soldKg) : null,
        stockKg,
        stockValue: r2(stockKg * costPerKg),
        warnings: [...new Set(warnings)],
      };
    });

    return { from: filter.from ?? null, to: filter.to ?? null, lots: rows };
  }

  /** Sets a lot's knitting, dyeing and compacting rate per KG (charges: knitting and dyeing × grey KG, compacting × dyed KG). */
  async setCharges(id: string, dto: LotChargesDto, user: AuthUser) {
    const lot = await this.prisma.dyeLot.findUnique({ where: { id } });
    if (!lot) throw new NotFoundException('Lot not found');
    const greyKg = Number(lot.greyKg);
    const dyedKg = num(lot.dyedKg);
    const data: Prisma.DyeLotUpdateInput = {};
    if (dto.knittingRatePerKg !== undefined) data.knittingRatePerKg = dto.knittingRatePerKg;
    if (dto.dyeingRatePerKg !== undefined) {
      data.dyeingRatePerKg = dto.dyeingRatePerKg;
      data.dyeingCharge = dto.dyeingRatePerKg === null ? null : r2(dto.dyeingRatePerKg * greyKg);
    }
    if (dto.compactingRatePerKg !== undefined) {
      if (dyedKg === null && dto.compactingRatePerKg !== null) throw new BadRequestException(`${lot.lotNo} is not dyed yet`);
      data.compactingRatePerKg = dto.compactingRatePerKg;
      data.compactingCharge = dto.compactingRatePerKg === null ? null : r2(dto.compactingRatePerKg * (dyedKg ?? 0));
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.dyeLot.update({ where: { id }, data });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'DYE_CHARGES',
          module: 'dyeing',
          entity: 'DyeLot',
          entityId: id,
          previousValue: { knittingRatePerKg: num(lot.knittingRatePerKg), dyeingRatePerKg: num(lot.dyeingRatePerKg), compactingRatePerKg: num(lot.compactingRatePerKg), dyeingCharge: num(lot.dyeingCharge), compactingCharge: num(lot.compactingCharge) },
          newValue: { lotNo: lot.lotNo, ...dto },
        },
      });
    });
    return { ok: true };
  }

  /** For each grey fabric item: the knitting job that made it and what that job gives a KG of it. */
  private async jobCosts(itemIds: string[]) {
    const ids = [...new Set(itemIds)];
    const out = new Map<string, JobCost>();
    if (!ids.length) return out;
    const jobOfItem = new Map<string, string>();
    const linked = await this.prisma.knitJobMachine.findMany({ where: { fabricItemId: { in: ids } }, select: { jobId: true, fabricItemId: true } });
    for (const l of linked) jobOfItem.set(l.fabricItemId!, l.jobId);
    const rest = ids.filter((id) => !jobOfItem.has(id));
    if (rest.length) {
      // Jobs from before each machine had its own GF code: the fabric came in on the job's own challan.
      const lines = await this.prisma.storeChallanLine.findMany({
        where: { itemId: { in: rest }, challan: { kind: 'RECEIVED', section: 'GREY_FABRIC', source: { startsWith: 'KNIT:' } } },
        select: { itemId: true, challan: { select: { source: true } } },
      });
      for (const l of lines) if (l.challan.source) jobOfItem.set(l.itemId, l.challan.source.slice(5));
    }
    const jobIds = [...new Set(jobOfItem.values())];
    if (!jobIds.length) return out;
    const jobs = await this.prisma.knitJob.findMany({
      where: { id: { in: jobIds } },
      include: {
        yarns: { include: { item: { select: { code: true, rate: true, rateOn: true, weightKg: true, count: true } } } },
        machines: { include: { machine: { select: { code: true, ratePerKg: true } } } },
        entries: { select: { machineId: true, fabricKg: true } },
      },
    });
    const byJob = new Map<string, JobCost>();
    for (const job of jobs) {
      const machineFabric = new Map<string, number>();
      for (const m of job.machines) {
        const entered = job.entries.filter((e) => e.machineId === m.machineId).reduce((t, e) => t + Number(e.fabricKg), 0);
        machineFabric.set(m.machineId, num(m.finalKg) ?? entered);
      }
      const jobFabricKg = [...machineFabric.values()].reduce((t, v) => t + v, 0);
      const jobYarnKg = job.yarns.reduce((t, y) => t + Number(y.weightKg), 0);
      const machineBack = job.machines.reduce((t, m) => t + Number(m.yarnReturnKg ?? 0), 0);
      const returned = job.yarnReturnKg !== null ? Number(job.yarnReturnKg) : machineBack;
      const completed = job.status === 'COMPLETED';
      const used = Math.max(0, jobYarnKg - returned);
      // Knitting loss only once the job is fully completed: before that, the yarn not yet knitted is no loss.
      const yarnPerKg = completed && jobFabricKg > 0 && used >= jobFabricKg ? used / jobFabricKg : 1;
      let priced = 0;
      let cost = 0;
      const yarnNoRate: string[] = [];
      for (const y of job.yarns) {
        const rate = num(y.item.rate);
        const w = Number(y.weightKg);
        if (rate === null || rate <= 0) {
          yarnNoRate.push(y.item.code);
          continue;
        }
        const itemKg = Number(y.item.weightKg);
        const perKg = y.item.rateOn === 'UNIT' ? (itemKg > 0 ? (rate * y.item.count) / itemKg : 0) : rate;
        if (perKg <= 0) {
          yarnNoRate.push(y.item.code);
          continue;
        }
        priced += w;
        cost += perKg * w;
      }
      const itemMachines = new Map<string, string[]>();
      for (const m of job.machines) if (m.fabricItemId) itemMachines.set(m.fabricItemId, [...(itemMachines.get(m.fabricItemId) ?? []), m.machineId]);
      byJob.set(job.id, {
        jobNo: job.jobNo,
        status: job.status,
        completed,
        yarnCodes: job.yarns.map((y) => y.item.code),
        yarnPerKg,
        yarnRate: priced > 0 ? cost / priced : null,
        yarnNoRate,
        machineRate: new Map(job.machines.map((m) => [m.machineId, num(m.machine.ratePerKg)])),
        machineCodes: new Map(job.machines.map((m) => [m.machineId, m.machine.code])),
        machineFabric,
        itemMachines,
        jobYarnKg,
        jobFabricKg,
        jobLossKg: completed ? round(used - jobFabricKg) : null,
      });
    }
    for (const [itemId, jobId] of jobOfItem) {
      const j = byJob.get(jobId);
      if (j) out.set(itemId, j);
    }
    return out;
  }
}
