import { Module } from '@nestjs/common';
import { StoreModule } from '../store/store.module';
import { KnitController } from './knit.controller';
import { KnitService } from './knit.service';

@Module({ imports: [StoreModule], controllers: [KnitController], providers: [KnitService] })
export class KnitModule {}
