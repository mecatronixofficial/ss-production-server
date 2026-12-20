import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AuthUser } from '../common/auth-user';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { ADMIN_ROLES, GODOWN_VIEW_ROLES, MACHINE_ROLES } from '../common/roles';
import { EntriesDto, StartJobDto, StopMachineDto } from './dto/knit.dto';
import { KnitService } from './knit.service';

/** Knitting on the machines: start a job with yarn and fabric, enter fabric per shift, complete it, and the reports. */
@Controller('knit')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(...MACHINE_ROLES)
export class KnitController {
  constructor(private s: KnitService) {}

  /** `?date=2026-12-10`: every machine with its job now and that day's fabric. Today when not given. */
  @Get('board')
  board(@Query('date') date?: string) {
    return this.s.board(date);
  }

  /** Yarn out at knitting now: per running job, the yarn given, the fabric made so far and the yarn still there. */
  @Get('yarn-out')
  @Roles(...GODOWN_VIEW_ROLES)
  yarnOut() {
    return this.s.yarnOut();
  }

  /** `?code=YN26-0001` or a GF code: the knitting behind it, for the warehouse track page. */
  @Get('for-item')
  @Roles(...GODOWN_VIEW_ROLES)
  forItem(@Query('code') code: string | undefined) {
    return this.s.forItem(code ?? '');
  }

  @Get('jobs')
  jobs(@Query('status') status?: string, @Query('machineId', new ParseUUIDPipe({ optional: true })) machineId?: string) {
    return this.s.jobs({ status, machineId });
  }

  /** A machine's stops: maintenance, breakdown, electric off or other, with how long each lasted. */
  @Get('machines/:id/stops')
  machineStops(@Param('id', ParseUUIDPipe) id: string) {
    return this.s.machineStops(id);
  }

  @Get('jobs/:id')
  job(@Param('id', ParseUUIDPipe) id: string) {
    return this.s.job(id);
  }

  /** `?from=2026-12-01&to=2026-12-31&machineId=…` (or `machineIds=a,b,c`): shift entries for the reports. */
  @Get('entries')
  entries(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('machineId', new ParseUUIDPipe({ optional: true })) machineId?: string,
    @Query('machineIds') machineIds?: string,
  ) {
    const ids = [...(machineId ? [machineId] : []), ...(machineIds ?? '').split(',').map((x) => x.trim()).filter(Boolean)];
    if (ids.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) throw new BadRequestException('A machine id is not valid');
    return this.s.entries({ from, to, machineIds: ids });
  }

  /** `?from=2026-12-01&to=2026-12-31`: fabric × rate per KG by machine, wages and machine expenses: knitting profit. */
  @Get('profit')
  @Roles(...ADMIN_ROLES)
  profit(@Query('from') from?: string, @Query('to') to?: string) {
    return this.s.profit({ from, to });
  }

  @Post('jobs')
  start(@Body() dto: StartJobDto, @CurrentUser() user: AuthUser) {
    return this.s.start(dto, user);
  }

  @Post('jobs/:id/entries')
  addEntries(@Param('id', ParseUUIDPipe) id: string, @Body() dto: EntriesDto, @CurrentUser() user: AuthUser) {
    return this.s.addEntries(id, dto, user);
  }

  /** Stops one machine of the job (the others keep running); optionally completes the job with it. */
  @Post('jobs/:id/stop')
  stop(@Param('id', ParseUUIDPipe) id: string, @Body() dto: StopMachineDto, @CurrentUser() user: AuthUser) {
    return this.s.stopMachine(id, dto, user);
  }

  /** Sets a stopped machine running on the job again (while the job is running). */
  @Post('jobs/:id/machines/:machineId/resume')
  resume(@Param('id', ParseUUIDPipe) id: string, @Param('machineId', ParseUUIDPipe) machineId: string, @CurrentUser() user: AuthUser) {
    return this.s.resumeMachine(id, machineId, user);
  }

  @Post('jobs/:id/reopen')
  @Roles(...ADMIN_ROLES)
  reopen(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.s.reopen(id, user);
  }

  @Delete('jobs/:id')
  @Roles(...ADMIN_ROLES)
  cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.s.cancel(id, user);
  }
}
