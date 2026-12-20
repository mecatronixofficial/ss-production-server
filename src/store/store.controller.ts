import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, StreamableFile, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AuthUser } from '../common/auth-user';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { ADMIN_ROLES, GODOWN_ROLES, GODOWN_VIEW_ROLES } from '../common/roles';
import { DeliverDto, ReceiveDto } from './dto/store.dto';
import { StoreService } from './store.service';

/**
 * The warehouse: four stores (yarn, grey fabric, finished fabric, materials). Material comes in on a received challan,
 * each lot under a new code; it goes out on a delivery challan. Prices are for admins only.
 */
@Controller('store')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(...GODOWN_VIEW_ROLES)
export class StoreController {
  constructor(private s: StoreService) {}

  private prices = (user: AuthUser) => ADMIN_ROLES.includes(user.role);

  /** `?warehouseId=…`: one warehouse's stores; the default warehouse when left out. Same for items and challans. */
  @Get('summary')
  summary(@Query('warehouseId') warehouseId: string | undefined, @CurrentUser() user: AuthUser) {
    return this.s.summary(this.prices(user), warehouseId || undefined);
  }

  /** Names, parties and units used before, to suggest when typing. */
  @Get('directory')
  directory() {
    return this.s.directory();
  }

  /** `?section=YARN&q=cotton&stock=all`: a store's items, only those still in stock unless `stock=all`. */
  @Get('items')
  items(
    @Query('section') section: string | undefined,
    @Query('q') q: string | undefined,
    @Query('stock') stock: string | undefined,
    @Query('warehouseId') warehouseId: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.s.items({ section, q, all: stock === 'all', warehouseId: warehouseId || undefined }, this.prices(user));
  }

  /** One item by its code, with every challan it was on. */
  @Get('items/:code')
  track(@Param('code') code: string, @CurrentUser() user: AuthUser) {
    return this.s.track(code, this.prices(user));
  }

  /** `?kind=RECEIVED&section=YARN&q=…` */
  @Get('challans')
  challans(
    @Query('kind') kind: string | undefined,
    @Query('section') section: string | undefined,
    @Query('q') q: string | undefined,
    @Query('warehouseId') warehouseId: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.s.challans({ kind, section, q, warehouseId: warehouseId || undefined }, this.prices(user));
  }

  @Get('challans/:id')
  challan(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.s.challan(id, this.prices(user));
  }

  /** The challan as a PDF, to share or print. */
  @Get('challans/:id/pdf')
  async pdf(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    const { buffer, fileName } = await this.s.pdf(id, this.prices(user));
    return new StreamableFile(buffer, { type: 'application/pdf', disposition: `inline; filename="${fileName}"`, length: buffer.length });
  }

  @Post('receive')
  @Roles(...GODOWN_ROLES)
  receive(@Body() dto: ReceiveDto, @CurrentUser() user: AuthUser) {
    return this.s.receive(dto, user, this.prices(user));
  }

  @Post('deliver')
  @Roles(...GODOWN_ROLES)
  deliver(@Body() dto: DeliverDto, @CurrentUser() user: AuthUser) {
    return this.s.deliver(dto, user, this.prices(user));
  }

  @Delete('challans/:id')
  @Roles(...ADMIN_ROLES)
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.s.remove(id, user);
  }
}
