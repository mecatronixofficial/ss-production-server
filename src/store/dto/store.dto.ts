import { StoreRateOn, StoreSection } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEnum,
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

/** One lot on a received challan: it goes into the store as a new item with a new code. */
export class ReceiveLineDto {
  @Transform(trim) @IsString() @IsNotEmpty({ message: 'Enter the name of every item' }) @MaxLength(160) name!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001, { message: 'Enter the weight of every item' }) @Max(9_999_999) weightKg!: number;
  @IsInt() @Min(0) @Max(1_000_000) count!: number;
  /** BAG, ROLL, BOX, CONE, PCS… */
  @Transform(upper) @IsString() @IsNotEmpty() @MaxLength(20) unit!: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(99_999_999) rate?: number;
  @IsOptional() @IsEnum(StoreRateOn) rateOn?: StoreRateOn;
  /** The price of this lot as a total (admins); used instead of `rate` when given. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Price can have at most 2 decimals' }) @Min(0) @Max(1e11) amount?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) notes?: string;
}

class ChallanHeadDto {
  @IsEnum(StoreSection) section!: StoreSection;
  /** Received into / delivered from; the default warehouse when left out. */
  @IsOptional() @IsUUID() warehouseId?: string;
  @IsDateString() date!: string;
  @Transform(trim) @IsString() @IsNotEmpty({ message: 'Enter the party' }) @MaxLength(160) party!: string;
  @IsOptional() @Transform(upper) @IsString() @MaxLength(40) vehicleNo?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) notes?: string;
}

/** Material received into a store: a received challan is made and each line becomes a new coded item. */
export class ReceiveDto extends ChallanHeadDto {
  /** The party's own DC or bill number. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) partyRef?: string;
  @IsArray()
  @ArrayMinSize(1, { message: 'Add at least one item' })
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReceiveLineDto)
  lines!: ReceiveLineDto[];
}

/** One item going out, by its code: how much of it. */
export class DeliverLineDto {
  @IsUUID() itemId!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001, { message: 'Enter the weight going out of every item' }) @Max(9_999_999) weightKg!: number;
  @IsInt() @Min(0) @Max(1_000_000) count!: number;
}

/** Items going out of a store: a delivery challan is made and their balances go down. */
export class DeliverDto extends ChallanHeadDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Add at least one item' })
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => DeliverLineDto)
  lines!: DeliverLineDto[];
}
