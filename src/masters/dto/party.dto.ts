import { PartialType } from '@nestjs/swagger';
import { IsBoolean, IsEmail, IsNotEmpty, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * A party's details, entered once. No `code` on create: the server assigns the next `PTY-00001`. Lengths are the
 * tightest of the distributor, mill and textile records the party keeps in step.
 */
export class PartyDto {
  @IsString() @IsNotEmpty() @MaxLength(160) name!: string;
  @IsOptional() @IsString() @MaxLength(120) contactPerson?: string | null;
  @IsOptional() @IsString() @MaxLength(30) mobile?: string | null;
  @IsOptional() @IsString() @MaxLength(30) alternateMobile?: string | null;
  @IsOptional() @IsEmail() @MaxLength(160) email?: string | null;
  @IsOptional() @IsString() @MaxLength(30) gst?: string | null;
  @IsOptional() @IsString() @MaxLength(500) address?: string | null;
  @IsOptional() @IsString() @MaxLength(80) city?: string | null;
  @IsOptional() @IsString() @MaxLength(100) state?: string | null;
  @IsOptional() @IsString() @MaxLength(60) paymentTerms?: string | null;
  @IsOptional() @IsString() @MaxLength(500) notes?: string | null;
  /** Most they should owe at a time (informational). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Credit limit can have at most 2 decimals' })
  @Min(0)
  @Max(1e11)
  creditLimit?: number | null;
  /** Balance before the ERP: plus when they owed you, minus when you owed them. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Opening balance can have at most 2 decimals' })
  @Min(-1e11)
  @Max(1e11)
  openingBalance?: number | null;
}

export class UpdatePartyDto extends PartialType(PartyDto) {
  /** Parties are never deleted; an inactive one can't be picked for new purchases, production or sales. */
  @IsOptional() @IsBoolean() active?: boolean;
}
