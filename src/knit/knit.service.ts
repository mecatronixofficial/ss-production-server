import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { KnittingShift, Prisma } from '@prisma/client';
import { AuthUser } from '../common/auth-user';
import { ensureFabricName } from '../common/fabric-names';
import { nextSequence } from '../common/numbering';
import { PrismaService } from '../prisma/prisma.service';
import { StoreService } from '../store/store.service';
import { EntriesDto, JobMachineDto, StartJobDto, StopMachineDto } from './dto/knit.dto';

/** Stop reasons that only pause a machine: it stays on its job and runs it again. */
const PAUSES = ['MAINTENANCE', 'BREAKDOWN', 'POWER', 'OTHER'];
const isPaused = (link: { stoppedAt: Date | null; stopReason: string | null }) => !!link.stoppedAt && PAUSES.includes(link.stopReason ?? '');

type Tx = Prisma.TransactionClient;

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
/** Shifts in order: a day's Day shift, then its Night shift. */
const shiftNo = (date: string, shift: KnittingShift) => Math.round(Date.parse(date) / 86_400_000) * 2 + (shift === 'NIGHT' ? 1 : 0);
/** A shift by its number (as `shiftNo` gives it): its date and Day or Night. */
const shiftAt = (n: number): { date: Date; shift: KnittingShift } => ({ date: new Date(Math.floor(n / 2) * 86_400_000), shift: n % 2 ? 'NIGHT' : 'DAY' });
/** `total` split into `parts` near-equal shares to `digits` decimals that add up to it exactly (the last ones take the rest). */
const spread = (total: number, parts: number, digits: number) => {
  const unit = 10 ** digits;
  const whole = Math.round(total * unit);
  const base = Math.floor(whole / parts);
  const extra = whole - base * parts;
  return Array.from({ length: parts }, (_, i) => (base + (i >= parts - extra ? 1 : 0)) / unit);
};
/** The production day and shift running now (Day 9 AM – 9 PM; after midnight the Night shift is still the day before's). */
const shiftNow = (now = new Date()): { date: string; shift: KnittingShift } => {
  const local = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const h = now.getHours();
  if (h >= 9 && h < 21) return { date: local(now), shift: 'DAY' };
  if (h >= 21) return { date: local(now), shift: 'NIGHT' };
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  return { date: local(y), shift: 'NIGHT' };
};
const isDay = (value?: string) => !!value && /^\d{4}-\d{2}-\d{2}$/.test(value);
/** A job's challans in the stores are marked with it, so the warehouse leaves them to this page. */
const sourceOf = (jobId: string) => `KNIT:${jobId}`;
/** A job whose machines were each loaded with yarn: its yarn leaves the store at the start, not as it is knitted. */
const isLoaded = (job: { machines: Array<{ yarnKg: Prisma.Decimal | null }> }) => job.machines.some((m) => m.yarnKg !== null);
/** Balance yarn already back in the store from a loaded job's finished machines. */
const machineReturns = (job: { machines: Array<{ yarnReturnKg: Prisma.Decimal | null }> }) =>
  round(job.machines.reduce((t, m) => t + Number(m.yarnReturnKg ?? 0), 0));
/** A machine done with its part of the job (not just paused). */
const isDone = (link: { stoppedAt: Date | null; stopReason: string | null }) => !!link.stoppedAt && !PAUSES.includes(link.stopReason ?? '');
const partyOf = (jobNo: string) => `KNITTING ${jobNo}`;
/**
 * Completing a job moves its fabric and yarn through the stores: many sequential round trips to the remote database,
 * past the 30s default transaction timeout. Same allowance as the other heavy production transactions.
 */
const KNIT_COMPLETE_TX = { timeout: 60_000 };

const jobInclude = {
  machines: {
    include: { machine: { select: { id: true, code: true, name: true, status: true } } },
    orderBy: { machine: { code: 'asc' as const } },
  },
  yarns: { include: { item: { select: { id: true, code: true, name: true, unit: true, rate: true } } } },
  entries: {
    include: { machine: { select: { id: true, code: true, name: true } } },
    orderBy: [{ date: 'asc' as const }, { shift: 'asc' as const }],
  },
} satisfies Prisma.KnitJobInclude;
type JobRow = Prisma.KnitJobGetPayload<{ include: typeof jobInclude }>;

/**
 * Knitting, kept simple: a job takes yarn by code from the yarn store (a delivery challan to "KNITTING KJ26-0001"),
 * runs on one or more machines, and gets its fabric entered per machine for each Day or Night shift. Completing it puts
 * all the fabric into the grey fabric store under a new GF code, and any yarn not used back into the yarn store.
 */
@Injectable()
export class KnitService {
  constructor(
    private prisma: PrismaService,
    private store: StoreService,
  ) {}

  /**
   * One machine's run on a job: from the job's start shift to the shift it stopped in (or the shift now), its fabric
   * (the final weight entered when it stopped, else the sum of its shift entries) and the averages. Day and Night come
   * from the shift entries; fabric weighed only at the stop is spread evenly over the shifts it ran.
   */
  private runOf(job: JobRow, m: JobRow['machines'][number]) {
    const mine = job.entries.filter((e) => e.machineId === m.machineId);
    const enteredKg = mine.reduce((t, e) => t + Number(e.fabricKg), 0);
    const enteredRolls = mine.reduce((t, e) => t + e.rolls, 0);
    const enteredDay = mine.filter((e) => e.shift === 'DAY').reduce((t, e) => t + Number(e.fabricKg), 0);
    const enteredNight = enteredKg - enteredDay;
    // A final weight is never below the shift entries made by then; entries after a resume can take it past.
    const fabricKg = Math.max(enteredKg, Number(m.finalKg ?? 0));
    const rolls = Math.max(enteredRolls, m.finalRolls ?? 0);
    const start = { date: dayOf(job.startDate), shift: job.startShift };
    const stopped = !!m.stoppedAt || job.status === 'COMPLETED';
    const end = m.stopDate
      ? { date: dayOf(m.stopDate), shift: m.stopShift ?? 'NIGHT' }
      : job.completedAt
        ? { date: dayOf(job.completedAt), shift: 'NIGHT' as KnittingShift }
        : shiftNow();
    const first = shiftNo(start.date, start.shift);
    const last = Math.max(first, shiftNo(end.date, end.shift));
    const shifts = last - first + 1;
    // Day shifts are the even shift numbers.
    let dayShifts = 0;
    for (let n = first; n <= last; n++) if (n % 2 === 0) dayShifts++;
    const nightShifts = shifts - dayShifts;
    const rest = Math.max(0, fabricKg - enteredKg);
    const dayKg = enteredDay + (rest * dayShifts) / shifts;
    const nightKg = enteredNight + (rest * nightShifts) / shifts;
    return {
      stopped,
      fabricKg: round(fabricKg),
      rolls,
      enteredKg: round(enteredKg),
      enteredDayKg: round(enteredDay),
      finalKg: m.finalKg === null ? null : Number(m.finalKg),
      dayKg: round(dayKg),
      nightKg: round(nightKg),
      startDate: start.date,
      startShift: start.shift,
      stopDate: stopped ? end.date : null,
      stopShift: stopped ? end.shift : null,
      shifts,
      days: round(shifts / 2, 1),
      dayShifts,
      nightShifts,
      avgPerDayKg: round(fabricKg / (shifts / 2), 1),
      avgDayShiftKg: dayShifts ? round(dayKg / dayShifts, 1) : null,
      avgNightShiftKg: nightShifts ? round(nightKg / nightShifts, 1) : null,
      /** True when part of the fabric was only weighed at the stop, so Day / Night are spread evenly. */
      estimated: rest > 0.0005,
    };
  }

  /**
   * A loaded machine's yarn: loaded, back in the store, still on it (an estimate while it runs: loaded − fabric −
   * returned) and, once it finished its part, its actual waste. All null on machines not loaded.
   */
  private machineYarn(job: JobRow, m: JobRow['machines'][number], fabricKg: number) {
    if (m.yarnKg === null) return { yarnKg: null, yarnReturnKg: null, yarnLeftKg: null, yarnWasteKg: null };
    const loaded = Number(m.yarnKg);
    const back = Number(m.yarnReturnKg ?? 0);
    const rest = round(loaded - fabricKg - back);
    const done = isDone(m) || job.status === 'COMPLETED';
    return {
      yarnKg: loaded,
      yarnReturnKg: m.yarnReturnKg === null ? null : back,
      yarnLeftKg: done ? 0 : round(Math.max(0, rest)),
      yarnWasteKg: done ? rest : null,
    };
  }

  private view(job: JobRow) {
    const yarnKg = round(job.yarns.reduce((t, y) => t + Number(y.weightKg), 0));
    const runs = new Map(job.machines.map((m) => [m.machineId, this.runOf(job, m)]));
    const fabricKg = round([...runs.values()].reduce((t, r) => t + r.fabricKg, 0));
    const rolls = [...runs.values()].reduce((t, r) => t + r.rolls, 0);
    const lastDate = new Map<string, string>();
    for (const e of job.entries) lastDate.set(e.machineId, dayOf(e.date));
    const returned = Number(job.yarnReturnKg ?? 0);
    const lossKg = round(yarnKg - fabricKg - returned);
    const loaded = isLoaded(job);
    return {
      id: job.id,
      jobNo: job.jobNo,
      status: job.status,
      fabricName: job.fabricName,
      dia: job.dia,
      gauge: job.gauge,
      gsm: job.gsm,
      loopLength: job.loopLength,
      colour: job.colour,
      notes: job.notes,
      startDate: dayOf(job.startDate),
      startShift: job.startShift,
      completedAt: job.completedAt ? dayOf(job.completedAt) : null,
      /** Stock moves with every fabric entry: the yarn is still in the yarn store until knitted. */
      liveStock: job.liveStock,
      /** Each machine was loaded with its own yarn, all of it out of the yarn store from the start. */
      yarnLoaded: loaded,
      yarnKg,
      fabricKg,
      rolls,
      /** Yarn back in (on a live-stock job: left in) the yarn store once completed. */
      yarnReturnKg: job.yarnReturnKg === null ? null : Number(job.yarnReturnKg),
      /** Yarn given minus fabric made and yarn returned: knitting loss (waste), once completed. */
      lossKg,
      lossPct: yarnKg > 0 ? round((lossKg / yarnKg) * 100, 1) : 0,
      /** Yarn given and not yet knitted: still at the machines while running (less what finished machines gave back). */
      yarnLeftKg: round(Math.max(0, yarnKg - fabricKg - (loaded && job.status === 'RUNNING' ? machineReturns(job) : 0))),
      /** Balance yarn back in the store from machines that finished their part (loaded jobs). */
      yarnBackKg: loaded ? machineReturns(job) : null,
      issueChallanId: job.issueChallanId,
      fabricChallanId: job.fabricChallanId,
      returnChallanId: job.returnChallanId,
      yarns: job.yarns.map((y) => ({
        itemId: y.itemId,
        code: y.item.code,
        name: y.item.name,
        unit: y.item.unit,
        weightKg: Number(y.weightKg),
        count: y.count,
      })),
      machines: job.machines.map((m) => {
        const r = runs.get(m.machineId)!;
        return {
          id: m.machine.id,
          code: m.machine.code,
          name: m.machine.name,
          // Jobs from before fabric was kept per machine: the job's fabric.
          fabricName: m.fabricName ?? job.fabricName,
          dia: m.fabricName ? m.dia : job.dia,
          gauge: m.fabricName ? m.gauge : job.gauge,
          gsm: m.fabricName ? m.gsm : job.gsm,
          loopLength: m.fabricName ? m.loopLength : job.loopLength,
          running: !r.stopped,
          /** Stopped for maintenance, a breakdown, electric off or another reason: still on the job, to run again. */
          paused: job.status === 'RUNNING' && isPaused(m),
          stopReason: m.stopReason,
          stopNote: m.stopNote,
          lastDate: lastDate.get(m.machineId) ?? null,
          ...r,
          ...this.machineYarn(job, m, r.fabricKg),
        };
      }),
      entries: job.entries.map((e) => ({
        id: e.id,
        date: dayOf(e.date),
        shift: e.shift,
        machineId: e.machineId,
        machineCode: e.machine.code,
        fabricKg: Number(e.fabricKg),
        rolls: e.rolls,
      })),
      createdAt: job.createdAt,
    };
  }

  /**
   * Every machine (not disabled) with the job on it now, if any: its fabric so far and on `date` by shift; and the
   * totals of `date` across all machines.
   */
  async board(date?: string) {
    const day = isDay(date) ? date! : dayOf(new Date());
    const [machines, running, todays, yarnStore] = await Promise.all([
      this.prisma.machine.findMany({ where: { status: { not: 'DISABLED' } }, orderBy: { code: 'asc' } }),
      this.prisma.knitJob.findMany({ where: { status: 'RUNNING' }, include: jobInclude, orderBy: { startDate: 'asc' } }),
      this.prisma.knitEntry.findMany({ where: { date: new Date(day) } }),
      this.prisma.storeItem.aggregate({ where: { section: 'YARN', balanceKg: { gt: 0 } }, _sum: { balanceKg: true } }),
    ]);
    const jobs = running.map((j) => this.view(j));
    // Yarn out of the store at the machines: loaded jobs and jobs from before (live-stock jobs keep theirs in the store).
    const atMachinesKg = round(jobs.filter((j) => j.yarnLoaded || !j.liveStock).reduce((t, j) => t + j.yarnLeftKg, 0));
    const warehouseKg = round(Number(yarnStore._sum.balanceKg ?? 0));
    const jobOfMachine = new Map<string, (typeof jobs)[number]>();
    for (const j of jobs) for (const m of j.machines) if (m.running || m.paused) jobOfMachine.set(m.id, j);
    const todayOf = (machineId: string, shift: 'DAY' | 'NIGHT') =>
      round(todays.filter((e) => e.machineId === machineId && e.shift === shift).reduce((t, e) => t + Number(e.fabricKg), 0));
    return {
      date: day,
      machines: machines.map((m) => {
        const job = jobOfMachine.get(m.id);
        const mine = job?.machines.find((x) => x.id === m.id);
        return {
          id: m.id,
          code: m.code,
          name: m.name,
          type: m.type,
          dia: m.dia,
          gauge: m.gauge,
          manufacturer: m.manufacturer,
          ratePerKg: m.ratePerKg === null ? null : Number(m.ratePerKg),
          capacityKg: m.capacityKg === null ? null : Number(m.capacityKg),
          // Paused on its job: under maintenance or broken down shows as such; electric off or another reason as PAUSED.
          status: mine?.paused ? (m.status === 'MAINTENANCE' || m.status === 'BREAKDOWN' ? m.status : 'PAUSED') : job ? 'RUNNING' : m.status === 'RUNNING' ? 'IDLE' : m.status,
          stopReason: mine?.paused ? mine.stopReason : null,
          stopNote: mine?.paused ? mine.stopNote : null,
          job: job
            ? {
                id: job.id,
                jobNo: job.jobNo,
                fabricName: mine?.fabricName ?? job.fabricName,
                dia: mine ? mine.dia : job.dia,
                gauge: mine ? mine.gauge : job.gauge,
                gsm: mine ? mine.gsm : job.gsm,
                loopLength: mine ? mine.loopLength : job.loopLength,
                colour: job.colour,
                startDate: job.startDate,
                yarnKg: job.yarnKg,
                jobFabricKg: job.fabricKg,
                machineCount: job.machines.length,
              }
            : null,
          fabricKg: mine?.fabricKg ?? 0,
          rolls: mine?.rolls ?? 0,
          yarnKg: mine?.yarnKg ?? null,
          yarnLeftKg: mine?.yarnLeftKg ?? null,
          yarnReturnKg: mine?.yarnReturnKg ?? null,
          lastDate: mine?.lastDate ?? null,
          todayDayKg: todayOf(m.id, 'DAY'),
          todayNightKg: todayOf(m.id, 'NIGHT'),
        };
      }),
      jobs,
      /** Yarn the company holds: in the warehouse, at the machines (estimated: loaded − fabric − returned), together. */
      yarnStock: { warehouseKg, atMachinesKg, totalKg: round(warehouseKg + atMachinesKg) },
      today: {
        dayKg: round(todays.filter((e) => e.shift === 'DAY').reduce((t, e) => t + Number(e.fabricKg), 0)),
        nightKg: round(todays.filter((e) => e.shift === 'NIGHT').reduce((t, e) => t + Number(e.fabricKg), 0)),
        rolls: todays.reduce((t, e) => t + e.rolls, 0),
      },
    };
  }

  /** Jobs, newest first: `status` RUNNING / COMPLETED, `machineId` only those on that machine. */
  async jobs(filter: { status?: string; machineId?: string }) {
    if (filter.status && filter.status !== 'RUNNING' && filter.status !== 'COMPLETED') throw new BadRequestException('Unknown status');
    const rows = await this.prisma.knitJob.findMany({
      where: {
        ...(filter.status ? { status: filter.status as 'RUNNING' | 'COMPLETED' } : {}),
        ...(filter.machineId ? { machines: { some: { machineId: filter.machineId } } } : {}),
      },
      include: jobInclude,
      orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });
    return rows.map((j) => this.view(j));
  }

  async job(id: string) {
    const job = await this.prisma.knitJob.findUnique({ where: { id }, include: jobInclude });
    if (!job) throw new NotFoundException('Knitting job not found');
    const challans = await this.prisma.storeChallan.findMany({
      where: { id: { in: [job.issueChallanId, job.fabricChallanId, job.returnChallanId].filter((x): x is string => !!x) } },
      select: { id: true, challanNo: true },
    });
    const no = (cid: string | null) => challans.find((c) => c.id === cid)?.challanNo ?? null;
    // One grey fabric code per fabric the job knitted.
    const fabric = job.fabricChallanId
      ? await this.prisma.storeChallanLine.findMany({
          where: { challanId: job.fabricChallanId },
          select: { item: { select: { code: true } } },
        })
      : [];
    return {
      ...this.view(job),
      issueChallanNo: no(job.issueChallanId),
      fabricChallanNo: no(job.fabricChallanId),
      returnChallanNo: no(job.returnChallanId),
      fabricCode: fabric.map((l) => l.item.code).join(', ') || null,
    };
  }

  /**
   * Shift entries between two days (both included), optionally of one machine: the base of the machine-wise and
   * day-wise reports.
   */
  async entries(filter: { from?: string; to?: string; machineIds?: string[] }) {
    if (!isDay(filter.from) || !isDay(filter.to)) throw new BadRequestException('Give from and to as YYYY-MM-DD');
    if (filter.from! > filter.to!) throw new BadRequestException('From must be before to');
    const rows = await this.prisma.knitEntry.findMany({
      where: {
        date: { gte: new Date(filter.from!), lte: new Date(filter.to!) },
        ...(filter.machineIds?.length ? { machineId: { in: filter.machineIds } } : {}),
      },
      include: { machine: { select: { id: true, code: true, name: true } }, job: { select: { id: true, jobNo: true, fabricName: true } } },
      orderBy: [{ date: 'asc' }, { machine: { code: 'asc' } }, { shift: 'asc' }],
      // A year of Day and Night shifts on 60 machines.
      take: 50_000,
    });
    return rows.map((e) => ({
      id: e.id,
      date: dayOf(e.date),
      shift: e.shift,
      fabricKg: Number(e.fabricKg),
      rolls: e.rolls,
      machine: e.machine,
      job: e.job,
    }));
  }

  /**
   * Knitting profit between two days (both included): per machine the fabric knitted (from the shift entries) × its
   * knitting rate per KG = earnings, and the expenses spent on it; with the wages paid in those days (to Knitting
   * workers, and to everyone) and machine expenses not tied to one machine. Net profit is worked out on the page.
   */
  async profit(filter: { from?: string; to?: string }) {
    if (!isDay(filter.from) || !isDay(filter.to)) throw new BadRequestException('Give from and to as YYYY-MM-DD');
    if (filter.from! > filter.to!) throw new BadRequestException('From must be before to');
    const from = new Date(filter.from!);
    const to = new Date(filter.to!);
    // Expenses carry a time: the whole of the last day counts.
    const toEnd = new Date(to.getTime() + 86_400_000);
    const [machines, entries, expenses] = await Promise.all([
      this.prisma.machine.findMany({ where: { status: { not: 'DISABLED' } }, orderBy: { code: 'asc' } }),
      this.prisma.knitEntry.groupBy({
        by: ['machineId', 'shift'],
        where: { date: { gte: from, lte: to } },
        _sum: { fabricKg: true, rolls: true },
        _count: { _all: true },
      }),
      this.prisma.expense.findMany({
        where: {
          cancelledAt: null,
          expenseDate: { gte: from, lt: toEnd },
          OR: [{ machineId: { not: null } }, { category: 'Wages' }, { employeeId: { not: null } }, { category: { startsWith: 'Machine' } }],
        },
        select: { amount: true, category: true, subcategory: true, machineId: true, employee: { select: { id: true, name: true, department: true } } },
      }),
    ]);
    const days = await this.prisma.knitEntry.groupBy({ by: ['machineId', 'date'], where: { date: { gte: from, lte: to }, fabricKg: { gt: 0 } } });
    const daysOf = new Map<string, number>();
    for (const d of days) daysOf.set(d.machineId, (daysOf.get(d.machineId) ?? 0) + 1);
    const spentOn = new Map<string, number>();
    let machineOther = 0;
    let wagesAll = 0;
    let wagesKnitting = 0;
    const workers = new Map<string, { name: string; department: string; amount: number }>();
    for (const e of expenses) {
      const amount = Number(e.amount);
      if (e.machineId) spentOn.set(e.machineId, (spentOn.get(e.machineId) ?? 0) + amount);
      else if (e.category.startsWith('Machine')) machineOther += amount;
      else if (e.category === 'Wages' || e.employee) {
        wagesAll += amount;
        const knitting = /knit/i.test(e.employee?.department ?? '');
        if (knitting) wagesKnitting += amount;
        const key = e.employee?.id ?? '-';
        const w = workers.get(key) ?? { name: e.employee?.name ?? 'Not to one worker', department: e.employee?.department ?? '', amount: 0 };
        w.amount += amount;
        workers.set(key, w);
      }
    }
    // Current machines only: removed (disabled) ones are left out, their fabric and expenses with them.
    return {
      from: filter.from,
      to: filter.to,
      machines: machines.map((m) => {
        const mine = entries.filter((e) => e.machineId === m.id);
        const dayKg = Number(mine.find((e) => e.shift === 'DAY')?._sum.fabricKg ?? 0);
        const nightKg = Number(mine.find((e) => e.shift === 'NIGHT')?._sum.fabricKg ?? 0);
        const fabricKg = round(dayKg + nightKg);
        const ratePerKg = m.ratePerKg === null ? null : Number(m.ratePerKg);
        return {
          id: m.id,
          code: m.code,
          name: m.name,
          type: m.type,
          ratePerKg,
          dayKg: round(dayKg),
          nightKg: round(nightKg),
          fabricKg,
          rolls: mine.reduce((t, e) => t + (e._sum.rolls ?? 0), 0),
          daysRan: daysOf.get(m.id) ?? 0,
          earnings: round(fabricKg * (ratePerKg ?? 0), 2),
          expenses: round(spentOn.get(m.id) ?? 0, 2),
        };
      }),
      machineOtherExpenses: round(machineOther, 2),
      wages: {
        all: round(wagesAll, 2),
        knitting: round(wagesKnitting, 2),
        workers: [...workers.values()].map((w) => ({ ...w, amount: round(w.amount, 2) })).sort((a, b) => b.amount - a.amount),
      },
    };
  }

  /** Starts a job: the yarn leaves the yarn store on a delivery challan, and its machines are set running. */
  async start(dto: StartJobDto, user: AuthUser) {
    // Each machine's fabric: given per machine, or (the older form) the job's one fabric on every machine.
    const given: JobMachineDto[] = dto.machines?.length
      ? dto.machines
      : (dto.machineIds ?? []).map((machineId) => ({ machineId, fabricName: dto.fabricName ?? '', gsm: dto.gsm, loopLength: dto.loopLength }));
    const machineIds = [...new Set(given.map((m) => m.machineId))];
    if (!machineIds.length) throw new BadRequestException('Pick at least one machine');
    if (machineIds.length !== given.length) throw new BadRequestException('A machine is picked twice');
    if (given.some((m) => !m.fabricName?.trim())) throw new BadRequestException('Enter the fabric for every machine');
    const withLoad = given.filter((m) => m.yarnKg !== undefined && m.yarnKg !== null);
    if (withLoad.length && withLoad.length !== given.length) throw new BadRequestException('Enter the yarn loaded on every machine');
    const loadKg = round(withLoad.reduce((t, m) => t + Number(m.yarnKg), 0));
    const id = await this.prisma.$transaction(async (tx) => {
      const machines = await tx.machine.findMany({ where: { id: { in: machineIds } } });
      if (machines.length !== machineIds.length) throw new NotFoundException('A machine was not found');
      const off = machines.find((m) => m.status === 'DISABLED');
      if (off) throw new BadRequestException(`${off.code} is disabled`);
      // A paused machine still belongs to its job.
      const busy = await tx.knitJobMachine.findFirst({
        where: { machineId: { in: machineIds }, job: { status: 'RUNNING' }, OR: [{ stoppedAt: null }, { stopReason: { in: PAUSES } }] },
        include: { machine: true, job: true },
      });
      if (busy) throw new ConflictException(`${busy.machine.code} is ${busy.stoppedAt ? 'paused on' : 'already knitting'} ${busy.job.jobNo}`);

      // The yarn is checked now, though it leaves the store only as it is knitted.
      const yarnItems = await tx.storeItem.findMany({ where: { id: { in: dto.yarns.map((y) => y.itemId) } } });
      if (yarnItems.length !== new Set(dto.yarns.map((y) => y.itemId)).size || yarnItems.length !== dto.yarns.length)
        throw new BadRequestException('A yarn was not found, or is picked twice');
      const notYarn = yarnItems.find((i) => i.section !== 'YARN');
      if (notYarn) throw new BadRequestException(`${notYarn.code} is not yarn`);
      if (new Set(yarnItems.map((i) => i.warehouseId)).size > 1) throw new BadRequestException('Pick yarn from one warehouse for a job');
      // Machines loaded with yarn: the job takes their total, from the yarns in the order picked, each up to its
      // balance; the rest stays in the store for other machines.
      let yarns = dto.yarns.map((y) => ({ itemId: y.itemId, weightKg: y.weightKg, count: y.count }));
      if (loadKg > 0) {
        const balance = round(yarnItems.reduce((t, i) => t + Number(i.balanceKg), 0));
        if (loadKg > balance + 0.0005) throw new ConflictException(`The machines are loaded with ${loadKg} KG but the yarn picked has only ${balance} KG in the store`);
        let left = loadKg;
        yarns = dto.yarns.flatMap((y) => {
          const i = yarnItems.find((x) => x.id === y.itemId)!;
          const have = Number(i.balanceKg);
          const kgOf = round(Math.min(have, left));
          left = round(left - kgOf);
          if (!(kgOf > 0)) return [];
          const count = kgOf >= have - 0.0005 ? i.balanceCount : Math.floor((i.balanceCount * kgOf) / (have || 1));
          return [{ itemId: y.itemId, weightKg: kgOf, count }];
        });
      }
      const short = yarns.find((y) => {
        const i = yarnItems.find((x) => x.id === y.itemId)!;
        return y.weightKg > Number(i.balanceKg) + 0.0005;
      });
      if (short) throw new ConflictException(`${yarnItems.find((i) => i.id === short.itemId)!.code} has only ${Number(yarnItems.find((i) => i.id === short.itemId)!.balanceKg)} KG in the store`);

      // Each fabric as the fabric name master writes it; a new name is added to it (Settings → Fabric names & yarn counts).
      for (const g of given) g.fabricName = (await ensureFabricName(tx, g.fabricName)) || g.fabricName.trim();
      const byId = new Map(machines.map((m) => [m.id, m]));
      const runs = given.map((g) => {
        const m = byId.get(g.machineId)!;
        return {
          machineId: m.id,
          fabricName: g.fabricName.trim(),
          dia: m.dia || dto.dia || null,
          gauge: m.gauge || dto.gauge || null,
          gsm: g.gsm || null,
          loopLength: g.loopLength || null,
          yarnKg: loadKg > 0 ? round(Number(g.yarnKg)) : null,
        };
      });
      // The job reads as all its fabric together, e.g. "SINGLE JERSEY + RIB".
      const together = (values: Array<string | null>, max: number) => [...new Set(values.filter(Boolean))].join(' + ').slice(0, max) || null;
      const fabricName = together(runs.map((r) => r.fabricName), 160)!;

      const date = new Date(dto.startDate);
      const year = date.getFullYear();
      const jobNo = `KJ${String(year).slice(-2)}-${String(await nextSequence(tx, `KNIT-${year}`)).padStart(4, '0')}`;
      const job = await tx.knitJob.create({
        data: {
          jobNo,
          fabricName,
          dia: together(runs.map((r) => r.dia), 40),
          gauge: together(runs.map((r) => r.gauge), 40),
          gsm: together(runs.map((r) => r.gsm), 40),
          loopLength: together(runs.map((r) => r.loopLength), 40),
          colour: dto.colour || null,
          notes: dto.notes || null,
          startDate: date,
          startShift: dto.startShift ?? 'DAY',
          // Yarn stays in the yarn store until it is knitted: each fabric entry takes as much as the fabric weighs.
          liveStock: true,
          createdById: user.id,
          machines: { create: runs },
          yarns: { create: yarns },
        },
      });
      await tx.machine.updateMany({ where: { id: { in: machineIds } }, data: { status: 'RUNNING' } });
      // Loaded yarn leaves the store now: the warehouse shows only the balance, for the next machines.
      if (loadKg > 0) await this.syncStockTx(tx, job.id, user.id);
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'KNIT_STARTED',
          module: 'machines',
          entity: 'KnitJob',
          entityId: job.id,
          newValue: JSON.parse(JSON.stringify(dto)) as Prisma.InputJsonValue,
        },
      });
      return job.id;
    });
    return this.job(id);
  }

  /**
   * Records (or corrects) the fabric of one or more shifts for the job's machines, each shift's lines replacing what
   * it had; with `complete`, then completes the job (machines still running stop in the latest of those shifts).
   */
  async addEntries(jobId: string, dto: EntriesDto, user: AuthUser) {
    const shifts = dto.shifts?.length ? dto.shifts : dto.date && dto.shift ? [{ date: dto.date, shift: dto.shift, lines: dto.lines ?? [] }] : [];
    if (!shifts.length) throw new BadRequestException('Give the shift and its fabric');
    if (new Set(shifts.map((x) => `${x.date.slice(0, 10)}|${x.shift}`)).size !== shifts.length) throw new BadRequestException('A shift is given twice');
    const latest = shifts.reduce((a, b) => (shiftNo(b.date.slice(0, 10), b.shift) > shiftNo(a.date.slice(0, 10), a.shift) ? b : a));
    await this.prisma.$transaction(async (tx) => {
      const job = await tx.knitJob.findUnique({ where: { id: jobId }, include: { machines: true } });
      if (!job) throw new NotFoundException('Knitting job not found');
      if (job.status !== 'RUNNING') throw new ConflictException(`${job.jobNo} is completed: reopen it to change its fabric`);
      const onJob = new Set(job.machines.map((m) => m.machineId));
      for (const one of shifts) {
        const date = new Date(one.date);
        if (shiftNo(one.date.slice(0, 10), one.shift) < shiftNo(dayOf(job.startDate), job.startShift))
          throw new BadRequestException(`${job.jobNo} started on ${dayOf(job.startDate)} ${job.startShift === 'DAY' ? 'Day' : 'Night'} shift`);
        for (const line of one.lines) {
          if (!onJob.has(line.machineId)) throw new BadRequestException('A machine is not on this job');
          const key = { jobId_machineId_date_shift: { jobId, machineId: line.machineId, date, shift: one.shift } };
          if (line.fabricKg <= 0 && line.rolls <= 0)
            await tx.knitEntry.deleteMany({ where: { jobId, machineId: line.machineId, date, shift: one.shift } });
          else
            await tx.knitEntry.upsert({
              where: key,
              create: { jobId, machineId: line.machineId, date, shift: one.shift, fabricKg: line.fabricKg, rolls: line.rolls, createdById: user.id },
              update: { fabricKg: line.fabricKg, rolls: line.rolls },
            });
        }
      }
      // Completing syncs the stock itself, once the job is settled: syncing here too only doubles the round trips.
      if (!dto.complete) await this.syncStockTx(tx, jobId, user.id);
      if (dto.complete) {
        // Machines still running stop in this shift.
        await tx.knitJobMachine.updateMany({
          where: { jobId, stoppedAt: null },
          data: { stoppedAt: new Date(), stopDate: new Date(latest.date), stopShift: latest.shift },
        });
        await this.completeTx(tx, jobId, latest.date, dto.yarnReturnKg ?? 0, user);
      }
    }, KNIT_COMPLETE_TX);
    return this.job(jobId);
  }

  /**
   * Stops one machine of a running job in a shift, with all the fabric weighed off it if given; the job's other
   * machines keep running. The machine goes back to Idle. With `complete` (once no other machine is running), the job
   * is completed too.
   */
  async stopMachine(jobId: string, dto: StopMachineDto, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const job = await tx.knitJob.findUnique({ where: { id: jobId }, include: { machines: { include: { machine: true } } } });
      if (!job) throw new NotFoundException('Knitting job not found');
      if (job.status !== 'RUNNING') throw new ConflictException(`${job.jobNo} is completed`);
      const link = job.machines.find((m) => m.machineId === dto.machineId);
      if (!link) throw new BadRequestException('That machine is not on this job');
      const reason = dto.reason ?? 'DONE';
      const pause = PAUSES.includes(reason);
      if (pause && dto.complete) throw new BadRequestException('A paused machine does not complete the job');
      // An already stopped (or paused) machine can still complete the job; it is not stopped again.
      // A paused machine can still be finished (its part done): it is stopped again as DONE.
      const alreadyStopped = !!link.stoppedAt && !(isPaused(link) && !pause);
      if (alreadyStopped && !dto.complete) throw new ConflictException(`${link.machine.code} is already stopped`);
      if (shiftNo(dto.date, dto.shift) < shiftNo(dayOf(job.startDate), job.startShift))
        throw new BadRequestException(
          `${job.jobNo} started on ${dayOf(job.startDate)} ${job.startShift === 'DAY' ? 'Day' : 'Night'} shift`,
        );
      const entered = await tx.knitEntry.findMany({ where: { jobId, machineId: dto.machineId } });
      const late = entered.find((e) => shiftNo(dayOf(e.date), e.shift) > shiftNo(dto.date, dto.shift));
      if (late)
        throw new BadRequestException(
          `${link.machine.code} has fabric entered for ${dayOf(late.date)} ${late.shift === 'DAY' ? 'Day' : 'Night'}, after that shift`,
        );
      const enteredKg = entered.reduce((t, e) => t + Number(e.fabricKg), 0);
      if (dto.fabricKg !== undefined && dto.fabricKg + 0.0005 < enteredKg)
        throw new BadRequestException(`${link.machine.code} already has ${round(enteredKg)} KG entered by shift: the total can't be less`);
      // A loaded machine finishing its part gives its balance yarn back to the store; the rest of its yarn is waste.
      const settles = !pause && link.yarnKg !== null && dto.yarnReturnKg !== undefined;
      if (settles) {
        const fabricKg = Math.max(enteredKg, dto.fabricKg ?? Number(link.finalKg ?? 0));
        const left = round(Number(link.yarnKg) - fabricKg);
        if (dto.yarnReturnKg! > left + 0.0005)
          throw new BadRequestException(`${link.machine.code} was loaded with ${Number(link.yarnKg)} KG: only ${Math.max(0, left)} KG is left after its fabric`);
      }
      // Paused machines don't hold up completing: they stop with the job.
      const others = job.machines.filter((m) => m.machineId !== dto.machineId && !m.stoppedAt);
      if (dto.complete && others.length)
        throw new ConflictException(
          `${others.map((m) => m.machine.code).join(', ')} still running: stop ${others.length === 1 ? 'it' : 'them'} first`,
        );
      if (!alreadyStopped || dto.fabricKg !== undefined || dto.rolls !== undefined)
        await tx.knitJobMachine.update({
          where: { id: link.id },
          data: {
            ...(alreadyStopped
              ? {}
              : { stoppedAt: new Date(), stopDate: new Date(dto.date), stopShift: dto.shift, stopReason: reason, stopNote: dto.note || null }),
            ...(dto.fabricKg !== undefined ? { finalKg: dto.fabricKg } : {}),
            ...(dto.rolls !== undefined ? { finalRolls: dto.rolls } : {}),
          },
        });
      if (settles) await tx.knitJobMachine.update({ where: { id: link.id }, data: { yarnReturnKg: round(dto.yarnReturnKg!) } });
      // Fabric weighed at the stop beyond the shift entries is spread evenly over the shifts not entered yet, from the
      // one after the last entry (or the job's first) to the stop shift, so the day-wise and machine-wise reports
      // (built from entries) carry it with a Day / Night average.
      const enteredRolls = entered.reduce((t, e) => t + e.rolls, 0);
      const moreKg = dto.fabricKg !== undefined ? Math.max(0, round(dto.fabricKg - enteredKg)) : 0;
      const moreRolls = dto.rolls !== undefined ? Math.max(0, dto.rolls - enteredRolls) : 0;
      if (moreKg > 0.0005 || moreRolls > 0) {
        const stopNo = shiftNo(dto.date, dto.shift);
        const lastNo = Math.max(-Infinity, ...entered.map((e) => shiftNo(dayOf(e.date), e.shift)));
        const fromNo = Math.min(stopNo, Math.max(shiftNo(dayOf(job.startDate), job.startShift), lastNo + 1));
        const kgs = spread(moreKg, stopNo - fromNo + 1, 3);
        const rolls = spread(moreRolls, stopNo - fromNo + 1, 0);
        for (let n = fromNo, i = 0; n <= stopNo; n++, i++) {
          if (!(kgs[i] > 0) && !(rolls[i] > 0)) continue;
          const at = shiftAt(n);
          await tx.knitEntry.upsert({
            where: { jobId_machineId_date_shift: { jobId, machineId: dto.machineId, date: at.date, shift: at.shift } },
            create: { jobId, machineId: dto.machineId, date: at.date, shift: at.shift, fabricKg: kgs[i], rolls: rolls[i], notes: 'Weighed at stop, averaged', createdById: user.id },
            update: { fabricKg: { increment: kgs[i] }, rolls: { increment: rolls[i] } },
          });
        }
      }
      await this.idleFreeMachines(tx, [dto.machineId]);
      // Switched off for a reason: kept as a record until it runs again.
      if (pause && !alreadyStopped) {
        await tx.machineStop.updateMany({ where: { machineId: dto.machineId, endedAt: null }, data: { endedAt: new Date() } });
        await tx.machineStop.create({
          data: { machineId: dto.machineId, jobId, jobNo: job.jobNo, reason, note: dto.note || null, createdById: user.id },
        });
      }
      // Under maintenance or broken down: the machine shows it until it runs again.
      if (reason === 'MAINTENANCE' || reason === 'BREAKDOWN') await tx.machine.update({ where: { id: dto.machineId }, data: { status: reason } });
      // Completing syncs the stock itself, once the job is settled: syncing here too only doubles the round trips.
      if (!dto.complete) await this.syncStockTx(tx, jobId, user.id);
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'KNIT_MACHINE_STOPPED',
          module: 'machines',
          entity: 'KnitJob',
          entityId: jobId,
          newValue: JSON.parse(JSON.stringify({ ...dto, machineCode: link.machine.code })) as Prisma.InputJsonValue,
        },
      });
      // On a loaded job the machines' returns make the job's; otherwise the return given is the job's.
      if (dto.complete) await this.completeTx(tx, jobId, dto.date, link.yarnKg !== null ? 0 : (dto.yarnReturnKg ?? 0), user);
    }, KNIT_COMPLETE_TX);
    return this.job(jobId);
  }

  /** A machine stopped too early runs the job again; its shift entries and final weight stay (enter a new total at the next stop). */
  async resumeMachine(jobId: string, machineId: string, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const link = await tx.knitJobMachine.findUnique({
        where: { jobId_machineId: { jobId, machineId } },
        include: { job: true, machine: true },
      });
      if (!link) throw new NotFoundException('That machine is not on this job');
      if (link.job.status !== 'RUNNING') throw new ConflictException(`${link.job.jobNo} is completed: reopen it first`);
      if (!link.stoppedAt) return;
      const busy = await tx.knitJobMachine.findFirst({
        where: { machineId, stoppedAt: null, job: { status: 'RUNNING' }, NOT: { jobId } },
        include: { job: true },
      });
      if (busy) throw new ConflictException(`${link.machine.code} is now knitting ${busy.job.jobNo}`);
      await tx.knitJobMachine.update({
        where: { id: link.id },
        data: { stoppedAt: null, stopDate: null, stopShift: null, stopReason: null, stopNote: null },
      });
      await tx.machineStop.updateMany({ where: { machineId, endedAt: null }, data: { endedAt: new Date() } });
      await tx.machine.updateMany({ where: { id: machineId }, data: { status: 'RUNNING' } });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'KNIT_MACHINE_RESUMED',
          module: 'machines',
          entity: 'KnitJob',
          entityId: jobId,
          newValue: { machineCode: link.machine.code },
        },
      });
    });
    return this.job(jobId);
  }

  /** Running jobs' yarn at knitting: given, knitted so far, and still at the machines. */
  async yarnOut() {
    // Jobs moving stock as they knit leave their yarn in the store until used: none of it is out at the machines.
    const running = await this.prisma.knitJob.findMany({
      where: { status: 'RUNNING', OR: [{ liveStock: false }, { machines: { some: { yarnKg: { not: null } } } }] },
      include: jobInclude,
      orderBy: { startDate: 'asc' },
    });
    const jobs = running.map((j) => {
      const v = this.view(j);
      return {
        id: v.id,
        jobNo: v.jobNo,
        fabricName: v.fabricName,
        startDate: v.startDate,
        yarns: v.yarns,
        machines: v.machines.map((m) => ({ code: m.code, running: m.running, fabricKg: m.fabricKg })),
        yarnKg: v.yarnKg,
        fabricKg: v.fabricKg,
        yarnLeftKg: v.yarnLeftKg,
      };
    });
    return {
      yarnKg: round(jobs.reduce((t, j) => t + j.yarnKg, 0)),
      fabricKg: round(jobs.reduce((t, j) => t + j.fabricKg, 0)),
      yarnLeftKg: round(jobs.reduce((t, j) => t + j.yarnLeftKg, 0)),
      jobs,
    };
  }

  /** Completes a job: all its fabric into the grey fabric store (one GF code), unused yarn back into the yarn store. */
  private async completeTx(tx: Tx, jobId: string, date: string, yarnReturnKg: number, user: AuthUser) {
    const job = await tx.knitJob.findUniqueOrThrow({ where: { id: jobId }, include: jobInclude });
    const v = this.view(job);
    if (!(v.fabricKg > 0)) throw new BadRequestException('Enter the fabric made before completing the job');
    // Machines off for electric or another reason are free once the job ends; maintenance and breakdown stay open
    // until the machine is back in service.
    await tx.machineStop.updateMany({ where: { jobId, endedAt: null, reason: { in: ['POWER', 'OTHER'] } }, data: { endedAt: new Date() } });
    if (job.liveStock) {
      // The yarn is settled: what is returned stays in the yarn store, all the rest is used (fabric and waste). On a
      // loaded job, the balance its machines gave back as they finished counts as returned too.
      if (isLoaded(job)) yarnReturnKg = round(machineReturns(job) + yarnReturnKg);
      if (yarnReturnKg > v.yarnKg - v.fabricKg + 0.0005)
        throw new BadRequestException(`Only ${round(Math.max(0, v.yarnKg - v.fabricKg))} KG of yarn is left after the fabric made`);
      await tx.knitJob.update({ where: { id: jobId }, data: { status: 'COMPLETED', completedAt: new Date(date), yarnReturnKg: round(yarnReturnKg) } });
      await tx.knitJobMachine.updateMany({ where: { jobId, stoppedAt: null }, data: { stoppedAt: new Date() } });
      await this.syncStockTx(tx, jobId, user.id);
      await this.idleFreeMachines(
        tx,
        job.machines.map((m) => m.machineId),
      );
      await tx.auditLog.create({
        data: { actorId: user.id, action: 'KNIT_COMPLETED', module: 'machines', entity: 'KnitJob', entityId: jobId, newValue: { fabricKg: v.fabricKg, rolls: v.rolls, yarnReturnKg } },
      });
      return;
    }
    if (yarnReturnKg > v.yarnKg - v.fabricKg + 0.0005)
      throw new BadRequestException(`Only ${round(v.yarnKg - v.fabricKg)} KG of yarn is left after the fabric made`);
    // One grey fabric line per fabric knitted: machines knitting the same fabric go together.
    const fabrics = new Map<string, { name: string; specs: string; kg: number; rolls: number; codes: string[] }>();
    for (const m of v.machines) {
      if (!(m.fabricKg > 0)) continue;
      const specs = [m.dia && `DIA ${m.dia}`, m.gauge && `GG ${m.gauge}`, m.gsm && `GSM ${m.gsm}`, m.loopLength && `LL ${m.loopLength}`, job.colour]
        .filter(Boolean)
        .join(' · ');
      const key = `${m.fabricName}|${specs}`;
      const f = fabrics.get(key) ?? { name: m.fabricName, specs, kg: 0, rolls: 0, codes: [] };
      f.kg += m.fabricKg;
      f.rolls += m.rolls;
      f.codes.push(m.code);
      fabrics.set(key, f);
    }
    const fabric = await this.store.receiveTx(
      tx,
      {
        section: 'GREY_FABRIC',
        date,
        party: partyOf(job.jobNo),
        partyRef: job.jobNo,
        notes: `Knitted on ${v.machines.map((m) => m.code).join(', ')} from ${v.yarns.map((y) => y.code).join(', ')}`,
        lines: [...fabrics.values()].map((f) => ({
          name: f.name,
          weightKg: round(f.kg),
          count: f.rolls,
          unit: 'ROLL',
          notes: [f.specs, fabrics.size > 1 && `from ${f.codes.join(', ')}`].filter(Boolean).join(' · ') || undefined,
        })),
      },
      user.id,
      false,
      sourceOf(job.id),
    );
    let returnChallanId: string | null = null;
    if (yarnReturnKg > 0) {
      // The returned yarn keeps the price of the yarn given (weighted by KG).
      const priced = job.yarns.filter((y) => y.item.rate !== null);
      const pricedKg = priced.reduce((t, y) => t + Number(y.weightKg), 0);
      const rate = pricedKg > 0 ? round(priced.reduce((t, y) => t + Number(y.item.rate) * Number(y.weightKg), 0) / pricedKg, 2) : undefined;
      const names = [...new Set(job.yarns.map((y) => y.item.name))];
      const back = await this.store.receiveTx(
        tx,
        {
          section: 'YARN',
          date,
          party: partyOf(job.jobNo),
          partyRef: job.jobNo,
          notes: 'Yarn not used, returned from knitting',
          lines: [
            {
              name: names.length === 1 ? names[0] : names.join(' + '),
              weightKg: round(yarnReturnKg),
              count: 0,
              unit: 'BAG',
              rate,
              rateOn: 'KG',
              notes: `Returned from ${job.jobNo}`,
            },
          ],
        },
        user.id,
        true,
        sourceOf(job.id),
      );
      returnChallanId = back.challanId;
    }
    await tx.knitJob.update({
      where: { id: jobId },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(date),
        fabricChallanId: fabric.challanId,
        returnChallanId,
        yarnReturnKg: yarnReturnKg > 0 ? round(yarnReturnKg) : null,
      },
    });
    await tx.knitJobMachine.updateMany({ where: { jobId, stoppedAt: null }, data: { stoppedAt: new Date() } });
    await this.idleFreeMachines(
      tx,
      job.machines.map((m) => m.machineId),
    );
    await tx.auditLog.create({
      data: {
        actorId: user.id,
        action: 'KNIT_COMPLETED',
        module: 'machines',
        entity: 'KnitJob',
        entityId: jobId,
        newValue: { fabricKg: v.fabricKg, rolls: v.rolls, yarnReturnKg, fabricCodes: fabric.items.map((i) => i.code) },
      },
    });
  }

  /**
   * The knitting behind a store code, for its track page: for a yarn (YN) code every job it went into, for a grey
   * fabric (GF) code the job and machine that knitted it. Each with its machines' fabric (name, dia, GG, GSM, loop),
   * yarn used, fabric made, rolls, start and finish, and the GF code each machine's fabric went into.
   */
  async forItem(code: string) {
    const item = await this.prisma.storeItem.findFirst({ where: { code: { equals: code.trim(), mode: 'insensitive' } }, select: { id: true, section: true } });
    if (!item || (item.section !== 'YARN' && item.section !== 'GREY_FABRIC')) return { section: item?.section ?? null, jobs: [] };
    const yarn = item.section === 'YARN';
    const rows = await this.prisma.knitJob.findMany({
      where: yarn ? { yarns: { some: { itemId: item.id } } } : { machines: { some: { fabricItemId: item.id } } },
      include: jobInclude,
      orderBy: { startDate: 'asc' },
    });
    const itemIds = [...new Set(rows.flatMap((j) => j.machines.map((m) => m.fabricItemId)).filter((id): id is string => !!id))];
    const codes = new Map((await this.prisma.storeItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, code: true } })).map((i) => [i.id, i.code]));
    const machineList = await this.prisma.machine.findMany({ where: { id: { in: [...new Set(rows.flatMap((j) => j.machines.map((m) => m.machineId)))] } }, select: { id: true, dia: true, gauge: true, type: true } });
    const machineOf = new Map(machineList.map((m) => [m.id, m]));
    // Grey fabric received on a job's own challan (source KNIT:<job>) but not linked to a machine: jobs from before
    // each machine had its own GF code.
    const linked = new Set(itemIds);
    const knitIn = await this.prisma.storeChallanLine.findMany({
      where: { challan: { kind: 'RECEIVED', section: 'GREY_FABRIC', source: { in: rows.map((j) => `KNIT:${j.id}`) } } },
      select: { item: { select: { id: true, code: true, name: true, weightKg: true } }, challan: { select: { source: true } } },
    });
    const otherFabricsOf = (jobId: string) => {
      const seen = new Set<string>();
      return knitIn
        .filter((l) => l.challan.source === `KNIT:${jobId}` && !linked.has(l.item.id) && !seen.has(l.item.id) && seen.add(l.item.id))
        .map((l) => ({ code: l.item.code, name: l.item.name, weightKg: round(Number(l.item.weightKg)) }));
    };
    return {
      section: item.section,
      jobs: rows.map((job) => {
        const v = this.view(job);
        const picked = v.yarns.reduce((t, y) => t + y.weightKg, 0);
        const mine = yarn ? v.yarns.filter((y) => y.itemId === item.id).reduce((t, y) => t + y.weightKg, 0) : picked;
        /** This yarn's part of the job (all of it for a GF code), to share the job's yarn and fabric by. */
        const share = picked > 0 ? mine / picked : 1;
        const machines = v.machines
          .filter((m) => yarn || job.machines.find((x) => x.machineId === m.id)?.fabricItemId === item.id)
          .map((m) => {
            const link = job.machines.find((x) => x.machineId === m.id)!;
            const used = m.yarnKg !== null ? Math.max(0, m.yarnKg - (m.yarnReturnKg ?? 0) - (m.yarnLeftKg ?? 0)) : m.fabricKg;
            return {
              code: m.code,
              name: m.name,
              type: machineOf.get(m.id)?.type ?? null,
              fabricName: m.fabricName,
              dia: m.dia ?? machineOf.get(m.id)?.dia ?? null,
              gauge: m.gauge ?? machineOf.get(m.id)?.gauge ?? null,
              gsm: m.gsm,
              loopLength: m.loopLength,
              yarnLoadedKg: m.yarnKg,
              yarnUsedKg: round(used),
              yarnReturnKg: m.yarnReturnKg,
              fabricKg: m.fabricKg,
              rolls: m.rolls,
              running: m.running,
              startDate: m.startDate,
              stopDate: m.stopDate,
              fabricCode: link.fabricItemId ? (codes.get(link.fabricItemId) ?? null) : null,
            };
          });
        const fabricKg = machines.reduce((t, m) => t + m.fabricKg, 0);
        const yarnUsedKg = job.status === 'COMPLETED' && job.yarnReturnKg !== null ? Math.max(0, picked - Number(job.yarnReturnKg)) : machines.reduce((t, m) => t + m.yarnUsedKg, 0);
        return {
          id: v.id,
          jobNo: v.jobNo,
          status: v.status,
          startDate: v.startDate,
          completedAt: v.completedAt,
          colour: v.colour,
          yarns: v.yarns.map((y) => ({ code: y.code, count: y.name, weightKg: y.weightKg, bags: y.count })),
          /** Of this yarn: given to the job, and its share of the yarn used and fabric made. */
          thisYarnKg: round(mine),
          share: round(share, 4),
          yarnUsedKg: round(yarnUsedKg * (yarn ? share : 1)),
          fabricKg: round(fabricKg * (yarn ? share : 1)),
          rolls: machines.reduce((t, m) => t + m.rolls, 0),
          lossKg: job.status === 'COMPLETED' ? round(v.lossKg * (yarn ? share : 1)) : null,
          machines,
          /** Grey fabric of the job received without a machine's GF code (older jobs), whole weights. */
          otherFabrics: yarn ? otherFabricsOf(job.id) : [],
        };
      }),
    };
  }

  /**
   * Keeps a live-stock job's stock in step with its fabric: each fabric it knits is one grey fabric item (GF code) on
   * the job's received challan, holding all that fabric so far; and the yarn knitted (as much as the fabric weighs,
   * the yarns used up in the order picked) is out of the yarn store on the job's delivery challan. Run after every
   * change to the fabric. Old-way jobs are left alone.
   */
  private async syncStockTx(tx: Tx, jobId: string, userId: string) {
    const job = await tx.knitJob.findUniqueOrThrow({ where: { id: jobId }, include: jobInclude });
    if (!job.liveStock) return;
    const v = this.view(job);
    const lastDay = job.entries.length ? dayOf(job.entries[job.entries.length - 1].date) : dayOf(job.startDate);
    const head = { date: lastDay, party: partyOf(job.jobNo), partyRef: job.jobNo };

    // Fabric: each machine's fabric is its own grey fabric item with its own GF code (a fabric name is not unique; the
    // code is). Jobs from before, where machines knitting the same fabric shared one item, keep it on the first of them.
    const groups: Array<{ name: string; notes: string; kg: number; rolls: number; links: typeof job.machines; itemId: string | null }> = [];
    const claimed = new Set<string>();
    for (const link of job.machines) {
      const m = v.machines.find((x) => x.id === link.machineId)!;
      const notes = [m.dia && `DIA ${m.dia}`, m.gauge && `GG ${m.gauge}`, m.gsm && `GSM ${m.gsm}`, m.loopLength && `LL ${m.loopLength}`, job.colour]
        .filter(Boolean)
        .join(' · ');
      const itemId = link.fabricItemId && !claimed.has(link.fabricItemId) ? link.fabricItemId : null;
      if (itemId) claimed.add(itemId);
      groups.push({ name: m.fabricName, notes, kg: m.fabricKg, rolls: m.rolls, links: [link], itemId });
    }
    let fabricChallanId = job.fabricChallanId;
    for (const g of groups) {
      const itemId = g.itemId;
      if (!itemId && !(g.kg > 0)) continue;
      if (!fabricChallanId) {
        const c = await this.store.openChallanTx(
          tx,
          { kind: 'RECEIVED', section: 'GREY_FABRIC', ...head, notes: `Knitted by ${job.jobNo} from ${v.yarns.map((y) => y.code).join(', ')}` },
          userId,
          sourceOf(job.id),
        );
        fabricChallanId = c.id;
      }
      const codes = g.links.map((l) => v.machines.find((x) => x.id === l.machineId)!.code);
      const kept = await this.store.setReceivedTx(tx, fabricChallanId, itemId, {
        name: g.name,
        unit: 'ROLL',
        weightKg: g.kg,
        count: g.rolls,
        notes: [g.notes, `knitted on ${codes.join(', ')}`].filter(Boolean).join(' · '),
      });
      await tx.knitJobMachine.updateMany({ where: { id: { in: g.links.map((l) => l.id) } }, data: { fabricItemId: kept } });
    }
    if (fabricChallanId && (await this.store.dropIfEmptyTx(tx, fabricChallanId))) fabricChallanId = null;

    // Yarn: while knitting, as much as the fabric weighs (all of it, when the machines were loaded with yarn); once
    // completed, all the yarn picked but what was returned. Taken from the yarns in the order picked, each up to what
    // was picked of it.
    let left =
      job.status === 'COMPLETED' && job.yarnReturnKg !== null
        ? Math.max(0, v.yarnKg - Number(job.yarnReturnKg))
        : isLoaded(job)
          ? Math.max(0, v.yarnKg - machineReturns(job))
          : v.fabricKg;
    let issueChallanId = job.issueChallanId;
    for (const y of job.yarns) {
      const picked = Number(y.weightKg);
      const kgOf = round(Math.min(picked, Math.max(0, left)));
      left -= kgOf;
      // Bags go out with the weight: all of them once the yarn is used up.
      const bags = kgOf >= picked - 0.0005 ? y.count : Math.floor((y.count * kgOf) / (picked || 1));
      if (!issueChallanId) {
        if (!(kgOf > 0)) continue;
        const item = await tx.storeItem.findUniqueOrThrow({ where: { id: y.itemId } });
        const c = await this.store.openChallanTx(
          tx,
          { kind: 'DELIVERY', section: 'YARN', ...head, warehouseId: item.warehouseId, notes: `Knitted by ${job.jobNo} on ${v.machines.map((m) => m.code).join(', ')}` },
          userId,
          sourceOf(job.id),
        );
        issueChallanId = c.id;
      }
      await this.store.setDeliveredTx(tx, issueChallanId, y.itemId, kgOf, bags);
    }
    if (issueChallanId && (await this.store.dropIfEmptyTx(tx, issueChallanId))) issueChallanId = null;

    // The challans carry the date of the latest fabric.
    for (const id of [fabricChallanId, issueChallanId]) if (id) await tx.storeChallan.update({ where: { id }, data: { date: new Date(lastDay) } });
    if (fabricChallanId !== job.fabricChallanId || issueChallanId !== job.issueChallanId)
      await tx.knitJob.update({ where: { id: jobId }, data: { fabricChallanId, issueChallanId } });
  }

  /**
   * A machine's stops, newest first: maintenance, breakdown, electric off or another reason, when it went off and
   * came back (or still off), and how long; with the time off by reason.
   */
  async machineStops(machineId: string) {
    const rows = await this.prisma.machineStop.findMany({ where: { machineId }, orderBy: { startedAt: 'desc' }, take: 300 });
    const now = Date.now();
    const stops = rows.map((r) => {
      const minutes = Math.max(0, Math.round(((r.endedAt?.getTime() ?? now) - r.startedAt.getTime()) / 60_000));
      return { id: r.id, reason: r.reason, note: r.note, jobId: r.jobId, jobNo: r.jobNo, startedAt: r.startedAt, endedAt: r.endedAt, open: !r.endedAt, minutes };
    });
    const byReason: Record<string, { count: number; minutes: number }> = {};
    for (const s of stops) {
      const t = (byReason[s.reason] ??= { count: 0, minutes: 0 });
      t.count++;
      t.minutes += s.minutes;
    }
    return { stops, byReason };
  }

  /** Machines with no other running job go back to Idle. */
  private async idleFreeMachines(tx: Tx, machineIds: string[]) {
    for (const machineId of machineIds) {
      const other = await tx.knitJobMachine.findFirst({ where: { machineId, stoppedAt: null, job: { status: 'RUNNING' } } });
      if (!other) await tx.machine.updateMany({ where: { id: machineId, status: 'RUNNING' }, data: { status: 'IDLE' } });
    }
  }

  /**
   * Opens a completed job again: its fabric and returned yarn leave the stores (refused once any of it has been
   * delivered from there), and its machines run it again (refused if one has started another job).
   */
  async reopen(jobId: string, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const job = await tx.knitJob.findUnique({ where: { id: jobId }, include: { machines: { include: { machine: true } } } });
      if (!job) throw new NotFoundException('Knitting job not found');
      if (job.status !== 'COMPLETED') throw new ConflictException(`${job.jobNo} is still running`);
      const busy = await tx.knitJobMachine.findFirst({
        where: { machineId: { in: job.machines.map((m) => m.machineId) }, stoppedAt: null, job: { status: 'RUNNING' } },
        include: { machine: true, job: true },
      });
      if (busy) throw new ConflictException(`${busy.machine.code} is now knitting ${busy.job.jobNo}`);
      if (job.liveStock) {
        // Its fabric and yarn stay where they are; further entries keep moving them.
        await tx.knitJob.update({ where: { id: jobId }, data: { status: 'RUNNING', completedAt: null, yarnReturnKg: null } });
      } else {
        if (job.fabricChallanId) await this.store.removeTx(tx, job.fabricChallanId, user.id);
        if (job.returnChallanId) await this.store.removeTx(tx, job.returnChallanId, user.id);
        await tx.knitJob.update({
          where: { id: jobId },
          data: { status: 'RUNNING', completedAt: null, fabricChallanId: null, returnChallanId: null, yarnReturnKg: null },
        });
      }
      // Every machine runs it again; the final weights entered at the stops are kept, so reopening and completing
      // again gives the same fabric.
      await tx.knitJobMachine.updateMany({ where: { jobId }, data: { stoppedAt: null, stopDate: null, stopShift: null } });
      await tx.knitJobMachine.updateMany({ where: { jobId }, data: { stopReason: null, stopNote: null } });
      await tx.machine.updateMany({ where: { id: { in: job.machines.map((m) => m.machineId) } }, data: { status: 'RUNNING' } });
      // Yarn goes back to as much as the fabric weighs until it is completed again.
      await this.syncStockTx(tx, jobId, user.id);
      await tx.auditLog.create({
        data: { actorId: user.id, action: 'KNIT_REOPENED', module: 'machines', entity: 'KnitJob', entityId: jobId },
      });
    });
    return this.job(jobId);
  }

  /** Cancels a running job started by mistake: its yarn goes back to the yarn store and its entries are removed. */
  async cancel(jobId: string, user: AuthUser) {
    await this.prisma.$transaction(async (tx) => {
      const job = await tx.knitJob.findUnique({ where: { id: jobId }, include: { machines: true } });
      if (!job) throw new NotFoundException('Knitting job not found');
      if (job.status !== 'RUNNING') throw new ConflictException(`${job.jobNo} is completed: reopen it first`);
      // Its fabric leaves the grey fabric store (refused once any has been delivered) and its yarn goes back.
      if (job.fabricChallanId) await this.store.removeTx(tx, job.fabricChallanId, user.id);
      await tx.knitJob.delete({ where: { id: jobId } });
      if (job.issueChallanId) await this.store.removeTx(tx, job.issueChallanId, user.id);
      await this.idleFreeMachines(
        tx,
        job.machines.map((m) => m.machineId),
      );
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          action: 'KNIT_CANCELLED',
          module: 'machines',
          entity: 'KnitJob',
          entityId: jobId,
          previousValue: { jobNo: job.jobNo },
        },
      });
    });
    return { ok: true };
  }
}
