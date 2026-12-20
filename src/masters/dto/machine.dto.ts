import { PartialType } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { MachineStatus } from '@prisma/client';

export class MachineDto {
  @IsString() @IsNotEmpty() code!: string;
  @IsString() @IsNotEmpty() name!: string;
  /** Machines are knitting machines; Knitting when left out. */
  @IsOptional() @IsString() @IsNotEmpty() department?: string;
  @IsOptional() @IsString() type?: string;
  /** Cylinder diameter in inches. */
  @IsOptional() @IsString() dia?: string;
  /** Needle gauge (GG). */
  @IsOptional() @IsString() gauge?: string;
  /** The yarn the machine is normally loaded with (KG): each knitting job starts it with this much. */
  @IsOptional() @IsNumber() @Min(0.001) capacityKg?: number;
  /** Knitting charge per KG of fabric. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) ratePerKg?: number;
  @IsOptional() @IsString() manufacturer?: string;
  @IsOptional() @IsEnum(MachineStatus) status?: MachineStatus;
}

export class UpdateMachineDto extends PartialType(MachineDto) {}
