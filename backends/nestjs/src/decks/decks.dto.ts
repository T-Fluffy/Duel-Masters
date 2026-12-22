import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

export class DeckLineDto {
  @IsString()
  cardId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(40)
  count!: number;
}

export class DeckRequestDto {
  @IsString()
  name!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => DeckLineDto)
  cards?: DeckLineDto[];
}
