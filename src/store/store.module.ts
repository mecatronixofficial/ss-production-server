import { Module } from '@nestjs/common';
import { MastersModule } from '../masters/masters.module';
import { StoreController } from './store.controller';
import { StoreService } from './store.service';

@Module({ imports: [MastersModule], controllers: [StoreController], providers: [StoreService], exports: [StoreService] })
export class StoreModule {}
