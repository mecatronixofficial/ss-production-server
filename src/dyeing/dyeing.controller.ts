import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AuthUser } from '../common/auth-user';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { ADMIN_ROLES, GODOWN_VIEW_ROLES, MACHINE_ROLES } from '../common/roles';
import { CompactedDto, DyedToCompactingDto, LotChargesDto, SendCompactingDto, SendDyeingDto } from './dto/dyeing.dto';
import { DyeingService } from './dyeing.service';
import { FabricProfitService } from './fabric-profit.service';

/** Dyeing & compacting: grey fabric to a dyeing mill, dyed fabric on to compacting, finished fabric into the store. */
@Controller('dyeing')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(...MACHINE_ROLES)
export class DyeingController {
  constructor(
    private s: DyeingService,
    private profits: FabricProfitService,
  ) {}

  /**
   * `?from=2026-12-01&to=2026-12-31` (finished in those days; every finished lot when not given): each finished fabric
   * with its yarn, knitting, dyeing and compacting cost, the loss at each step, and what it sold for: fabric profit.
   */
  @Get('profit')
  @Roles(...ADMIN_ROLES)
  profit(@Query('from') from?: string, @Query('to') to?: string) {
    return this.profits.profit({ from, to });
  }

  /** A lot's knitting, dyeing and compacting rate per KG: set only on the Fabric profit page (Sales & Money). */
  @Patch('lots/:id/charges')
  @Roles(...ADMIN_ROLES)
  charges(@Param('id', ParseUUIDPipe) id: string, @Body() dto: LotChargesDto, @CurrentUser() user: AuthUser) {
    return this.profits.setCharges(id, dto, user);
  }

  /** Mills that dye or compact, grey fabric in stock and the warehouses: what the page's forms need. */
  @Get('context')
  context() {
    return this.s.context();
  }

  /** `?from=2026-12-01&to=2026-12-31`: lots sent, dyed or finished in those days; every open lot when not given. */
  @Get('lots')
  lots(@Query('from') from?: string, @Query('to') to?: string) {
    return this.s.lots({ from, to });
  }

  /** `?codes=GF26-0001,GF26-0002`: the dye lots each grey fabric went into, for the yarn tree on the track page. */
  @Get('for-greys')
  @Roles(...GODOWN_VIEW_ROLES)
  forGreys(@Query('codes') codes?: string) {
    return this.s.forGreys((codes ?? '').split(','));
  }

  @Get('lots/:id')
  lot(@Param('id', ParseUUIDPipe) id: string) {
    return this.s.lot(id);
  }

  @Post('lots')
  send(@Body() dto: SendDyeingDto, @CurrentUser() user: AuthUser) {
    return this.s.send(dto, user);
  }

  /** Dyeing completed, the dyed fabric sent straight to a compacting mill: makes the transfer challan (company use). */
  @Post('lots/:id/to-compacting')
  toCompacting(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DyedToCompactingDto, @CurrentUser() user: AuthUser) {
    return this.s.toCompacting(id, dto, user);
  }

  /** The transfer challan, dyeing company → compacting company, ready to print (company use only). */
  @Get('lots/:id/transfer')
  transfer(@Param('id', ParseUUIDPipe) id: string) {
    return this.s.transfer(id);
  }

  /** Lots dyed before dyed fabric went straight to compacting: out of the warehouse to a compacting mill on a DC. */
  @Post('lots/:id/compacting')
  sendCompacting(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SendCompactingDto, @CurrentUser() user: AuthUser) {
    return this.s.sendCompacting(id, dto, user);
  }

  @Post('lots/:id/compacted')
  compacted(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CompactedDto, @CurrentUser() user: AuthUser) {
    return this.s.compacted(id, dto, user);
  }

  /** Takes back the last step: finished → at compacting → at dyeing (transfer challan cancelled); at dyeing, cancels the lot. */
  @Post('lots/:id/undo')
  undo(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.s.undo(id, user);
  }

  @Delete('lots/:id')
  cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.s.cancel(id, user);
  }
}
