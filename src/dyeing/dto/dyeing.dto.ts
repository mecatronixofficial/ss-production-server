import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const upper = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value);

/** Grey fabric sent to dyeing, by its store code: how much of it. */
export class GreyLineDto {
  @IsUUID() itemId!: string;
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001, { message: 'Enter the weight of every grey fabric sent' })
  @Max(9_999_999)
  weightKg!: number;
  @IsInt() @Min(0) @Max(100_000) rolls!: number;
}

/** One grey fabric to dye in a colour: a lot of its own (the same fabric can go in two colours, on two rows). */
export class DyeRowDto extends GreyLineDto {
  @Transform(upper) @IsString() @IsNotEmpty({ message: 'Enter the colour of every fabric' }) @MaxLength(60) colour!: string;
}

/**
 * Sending grey fabric to a dyeing mill. `rows`: each fabric in its own colour, one lot each, on one delivery challan
 * with the mill and DC no. in common. Or (the older form) `greys` all in one `colour`: one lot.
 */
export class SendDyeingDto {
  @IsDateString() date!: string;
  /**
   * A delivery challan the warehouse already made for this grey fabric (its DC no.), used instead of making a new one:
   * `rows` then share out exactly its lines, and nothing more leaves the store.
   */
  @IsOptional() @IsUUID() challanId?: string;
  @Transform(trim) @IsString() @IsNotEmpty({ message: 'Enter the dyeing mill' }) @MaxLength(160) dyeingMill!: string;
  /** The mill's DC or lot number. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) dyeingMillRef?: string;
  @IsOptional() @Transform(upper) @IsString() @MaxLength(160) fabricName?: string;
  @ValidateIf((o: SendDyeingDto) => !o.rows?.length)
  @Transform(upper)
  @IsString()
  @IsNotEmpty({ message: 'Enter the colour' })
  @MaxLength(60)
  colour?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) shade?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(80) process?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) dyeingRatePerKg?: number;
  /** Where it goes after dyeing: set now or when dyeing is completed. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(160) compactingMill?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) compactingRatePerKg?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) notes?: string;
  @ValidateIf((o: SendDyeingDto) => !o.rows?.length)
  @IsArray()
  @ArrayMinSize(1, { message: 'Pick the grey fabric' })
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => GreyLineDto)
  greys?: GreyLineDto[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => DyeRowDto)
  rows?: DyeRowDto[];
}

/**
 * Dyed fabric out of the warehouse to a compacting mill: on a new delivery challan, or on one the warehouse already
 * made (`challanId`, its DC no.) that has this lot's dyed fabric on it.
 */
export class SendCompactingDto {
  @IsDateString() date!: string;
  @Transform(trim) @IsString() @IsNotEmpty({ message: 'Enter the compacting mill' }) @MaxLength(160) compactingMill!: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) compactingMillRef?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) compactingRatePerKg?: number;
  @IsOptional() @IsUUID() challanId?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) notes?: string;
}

/** Compacting completed: the finished fabric received into the finished fabric store. */
export class CompactedDto {
  @IsDateString() date!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001, { message: 'Enter the finished weight' }) @Max(9_999_999) finishedKg!: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) rolls?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) gsm?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) width?: string;
  /** The compacting bill; rate × dyed KG when left out. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99_999_999) charge?: number;
  /** The compacting company's inward no (dyed fabric in) and outward no (finished fabric back). */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) inwardNo?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) outwardNo?: string;
  /** The finished fabric store's warehouse; the default one when left out. */
  @IsOptional() @IsUUID() warehouseId?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) notes?: string;
}

/**
 * Dyeing completed and the dyed fabric sent straight on to compacting (it does not come into the warehouse): the dyed
 * weight and rolls, the dyeing company's DC no, the charge, and the compacting company. Makes the transfer challan.
 */
export class DyedToCompactingDto {
  @IsDateString() date!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001, { message: 'Enter the dyed weight' }) @Max(9_999_999) dyedKg!: number;
  @IsOptional() @IsInt() @Min(0) @Max(100_000) rolls?: number;
  /** The dyeing company's DC no for the dyed fabric. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) dyeingDcNo?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99_999_999) charge?: number;
  @Transform(trim) @IsString() @IsNotEmpty({ message: 'Enter the compacting mill' }) @MaxLength(160) compactingMill!: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) compactingMillRef?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) compactingRatePerKg?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) notes?: string;
}

/** A lot's knitting, dyeing and compacting rate per KG, set on the Fabric profit page only; null clears it. */
export class LotChargesDto {
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) knittingRatePerKg?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) dyeingRatePerKg?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000) compactingRatePerKg?: number | null;
}
