import { Module } from '@nestjs/common';
import { MastersController } from './masters.controller';
import { MastersService } from './masters.service';
import { PartiesService } from './parties.service';

@Module({ controllers: [MastersController], providers: [MastersService, PartiesService], exports: [PartiesService] })
export class MastersModule {}
