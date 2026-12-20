import { Module } from '@nestjs/common';
import { StoreModule } from '../store/store.module';
import { DyeingController } from './dyeing.controller';
import { DyeingService } from './dyeing.service';
import { FabricProfitService } from './fabric-profit.service';

@Module({ imports: [StoreModule], controllers: [DyeingController], providers: [DyeingService, FabricProfitService] })
export class DyeingModule {}
