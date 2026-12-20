import { Module } from '@nestjs/common';
import { MastersModule } from '../masters/masters.module';
import { InventoryController } from './inventory.controller';
import { InventoryService } from './inventory.service';
import { StockBillsService } from './stock-bills.service';
import { YarnReceiptsController } from './yarn-receipts.controller';
import { FabricNamesController } from './fabric-names.controller';
import { FabricNamesService } from './fabric-names.service';
import { YarnReceiptsService } from './yarn-receipts.service';

@Module({ imports: [MastersModule], controllers: [InventoryController, YarnReceiptsController, FabricNamesController], providers: [InventoryService, StockBillsService, YarnReceiptsService, FabricNamesService], exports: [InventoryService] })
export class InventoryModule {}
