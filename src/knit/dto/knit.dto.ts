import { KnittingShift } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

/** Yarn taken from the yarn store for the job, by its code. */
export class JobYarnDto {
  @IsUUID() itemId!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001, { message: 'Enter the yarn weight taken' }) @Max(9_999_999) weightKg!: number;
  @IsInt() @Min(0) @Max(1_000_000) count!: number;
}

/** One machine on a new job and the fabric it knits; its Dia and GG are taken from the machine. */
export class JobMachineDto {
  @IsUUID() machineId!: string;
  @Transform(upper) @IsString() @IsNotEmpty({ message: 'Enter the fabric for every machine' }) @MaxLength(160) fabricName!: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) gsm?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) loopLength?: string;
  /** The yarn loaded on this machine (KG), its capacity by default. Given on every machine or none. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001, { message: 'Enter the yarn loaded on every machine' }) @Max(9_999_999) yarnKg?: number;
}

/**
 * Starting a knitting job: the yarn and one or more machines. Each machine's fabric is given in `machines`; the
 * older form, one fabric for all of `machineIds`, still works.
 */
export class StartJobDto {
  @IsDateString() startDate!: string;
  @IsOptional() @IsEnum(KnittingShift) startShift?: KnittingShift;
  @IsOptional() @Transform(upper) @IsString() @IsNotEmpty({ message: 'Enter the fabric' }) @MaxLength(160) fabricName?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) dia?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) gauge?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) gsm?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) loopLength?: string;
  @IsOptional() @Transform(upper) @IsString() @MaxLength(60) colour?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) notes?: string;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  machineIds?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => JobMachineDto)
  machines?: JobMachineDto[];
  @IsArray()
  @ArrayMinSize(1, { message: 'Pick the yarn' })
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => JobYarnDto)
  yarns!: JobYarnDto[];
}

/** One machine's fabric for the shift. 0 KG and 0 rolls clears an entry made before. */
export class EntryLineDto {
  @IsUUID() machineId!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0) @Max(9_999_999) fabricKg!: number;
  @IsInt() @Min(0) @Max(100_000) rolls!: number;
}

/** One shift of one day and the fabric each machine knitted in it. */
export class ShiftEntriesDto {
  @IsDateString() date!: string;
  @IsEnum(KnittingShift) shift!: KnittingShift;
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => EntryLineDto) lines!: EntryLineDto[];
}

/**
 * Fabric knitted by each machine of the job: in several shifts at once (`shifts`, e.g. every shift since the last
 * entry), or in one (`date`, `shift`, `lines`); optionally completing the job.
 */
export class EntriesDto {
  @IsOptional() @IsDateString() date?: string;
  @IsOptional() @IsEnum(KnittingShift) shift?: KnittingShift;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => EntryLineDto) lines?: EntryLineDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(62) @ValidateNested({ each: true }) @Type(() => ShiftEntriesDto) shifts?: ShiftEntriesDto[];
  @IsOptional() @IsBoolean() complete?: boolean;
  /** With `complete`: yarn not used, back into the yarn store. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 3 }) @Min(0) yarnReturnKg?: number;
}

/**
 * Stopping one machine of a job, on its own: the day and shift it stopped in and, optionally, all the fabric weighed
 * off it (e.g. 900 KG after running 3 days without shift entries). With `complete`, the job is also completed: allowed
 * once every other machine has stopped.
 */
/** Why a machine stops: paused for one of the first four (it stays on the job), or DONE with its part. */
export const STOP_REASONS = ['MAINTENANCE', 'BREAKDOWN', 'POWER', 'OTHER', 'DONE'] as const;
export type StopReason = (typeof STOP_REASONS)[number];

export class StopMachineDto {
  @IsUUID() machineId!: string;
  /** DONE when left out. */
  @IsOptional() @IsIn(STOP_REASONS) reason?: StopReason;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) note?: string;
  @IsDateString() date!: string;
  @IsEnum(KnittingShift) shift!: KnittingShift;
  /** All the fabric off this machine on this job; leave out to take the sum of its shift entries. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 3 }) @Min(0) @Max(9_999_999) fabricKg?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) rolls?: number;
  @IsOptional() @IsBoolean() complete?: boolean;
  /**
   * Balance yarn back into the yarn store. On a job whose machines were loaded with yarn: what comes off this machine
   * as it finishes (DONE). Otherwise, with `complete`: the job's yarn not used.
   */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 3 }) @Min(0) yarnReturnKg?: number;
}
