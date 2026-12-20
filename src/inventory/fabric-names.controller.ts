import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AuthUser } from '../common/auth-user';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { ADMIN_ROLES, GODOWN_VIEW_ROLES } from '../common/roles';
import { UpdateYarnCountDto, YarnCountDto } from './dto/yarn-receipt.dto';
import { FabricNamesService } from './fabric-names.service';

/** The fabric name master: everyone sees it (the knitting start form offers it); admins change it in Settings. */
@Controller('inventory/fabric-names')
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(...GODOWN_VIEW_ROLES)
export class FabricNamesController {
  constructor(private s: FabricNamesService) {}

  @Get()
  list() {
    return this.s.list();
  }

  @Post()
  @Roles(...ADMIN_ROLES)
  add(@Body() dto: YarnCountDto, @CurrentUser() user: AuthUser) {
    return this.s.add(dto.name, user);
  }

  @Patch(':id')
  @Roles(...ADMIN_ROLES)
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateYarnCountDto, @CurrentUser() user: AuthUser) {
    return this.s.update(id, dto, user);
  }

  @Delete(':id')
  @Roles(...ADMIN_ROLES)
  remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    return this.s.remove(id, user);
  }
}
