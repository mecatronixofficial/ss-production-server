import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../common/auth-user';
import { fabricKey, fabricName } from '../common/fabric-names';

/** The fabric name master (Settings → Fabric names & yarn counts). */
@Injectable()
export class FabricNamesService {
  constructor(private prisma: PrismaService) {}

  /** Every fabric name, with how many production batches and knitting machines used it. */
  async list() {
    const [names, used, knitted] = await Promise.all([
      this.prisma.fabricName.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.fabricProductionFlow.groupBy({ by: ['fabricType'], where: { fabricType: { not: null } }, _count: { _all: true } }),
      // Machines on Knitting page jobs, each knitting its own fabric.
      this.prisma.knitJobMachine.groupBy({ by: ['fabricName'], where: { fabricName: { not: null } }, _count: { _all: true } }),
    ]);
    const usage = new Map<string, number>();
    for (const [name, n] of [...used.map((u) => [u.fabricType, u._count._all] as const), ...knitted.map((u) => [u.fabricName, u._count._all] as const)]) {
      const key = fabricKey(name ?? '');
      usage.set(key, (usage.get(key) ?? 0) + n);
    }
    return names.map((n) => ({ ...n, batches: usage.get(n.key) ?? 0 })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }

  async add(raw: string, user: AuthUser) {
    const name = fabricName(raw);
    const key = fabricKey(raw);
    if (!key) throw new BadRequestException('Enter the fabric name');
    const existing = await this.prisma.fabricName.findUnique({ where: { key } });
    if (existing?.active) throw new ConflictException(`${existing.name} is already a fabric name`);
    const row = existing
      ? await this.prisma.fabricName.update({ where: { id: existing.id }, data: { active: true } })
      : await this.prisma.fabricName.create({ data: { name, key } });
    await this.audit(user, 'FABRIC_NAME_ADDED', row.id, null, { name: row.name });
    return row;
  }

  /** Corrects a name's spelling or hides it from the forms; batches already started keep the name they were given. */
  async update(id: string, dto: { name?: string; active?: boolean }, user: AuthUser) {
    const current = await this.prisma.fabricName.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Fabric name not found');
    const data: Prisma.FabricNameUpdateInput = {};
    if (dto.name !== undefined) {
      const key = fabricKey(dto.name);
      if (!key) throw new BadRequestException('Enter the fabric name');
      const clash = key !== current.key && (await this.prisma.fabricName.findUnique({ where: { key } }));
      if (clash) throw new ConflictException(`${clash.name} is already a fabric name`);
      Object.assign(data, { name: fabricName(dto.name), key });
    }
    if (dto.active !== undefined) data.active = dto.active;
    const row = await this.prisma.fabricName.update({ where: { id }, data });
    await this.audit(user, 'FABRIC_NAME_UPDATED', id, { name: current.name, active: current.active }, { name: row.name, active: row.active });
    return row;
  }

  /** Removes a name never used on a batch; a used one can only be hidden. */
  async remove(id: string, user: AuthUser) {
    const current = await this.prisma.fabricName.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Fabric name not found');
    const used = (await this.list()).find((n) => n.id === id)?.batches ?? 0;
    if (used) throw new ConflictException(`${current.name} is on ${used} batch${used === 1 ? '' : 'es'}: hide it instead`);
    await this.prisma.fabricName.delete({ where: { id } });
    await this.audit(user, 'FABRIC_NAME_DELETED', id, { name: current.name }, null);
    return { ok: true };
  }

  private audit(user: AuthUser, action: string, entityId: string, previousValue: Prisma.InputJsonValue | null, newValue: Prisma.InputJsonValue | null) {
    return this.prisma.auditLog.create({
      data: { actorId: user.id, action, module: 'production', entity: 'FabricName', entityId, ...(previousValue ? { previousValue } : {}), ...(newValue ? { newValue } : {}) },
    });
  }
}
