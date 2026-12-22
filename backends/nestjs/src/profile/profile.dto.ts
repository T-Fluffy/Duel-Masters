import {
  IsDateString,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';

export class ProfileUpdateDto {
  @IsOptional()
  @IsString()
  nickname?: string | null;

  @IsOptional()
  @IsString()
  country?: string | null;

  @IsOptional()
  @IsString()
  avatarBase64?: string | null;

  @IsOptional()
  @IsUUID()
  favouriteDeckId?: string | null;

  @IsOptional()
  @IsDateString()
  dateOfBirth?: string | null;

  @IsOptional()
  @IsString()
  bio?: string | null;

  @IsOptional()
  @IsString()
  backgroundBase64?: string | null;
}
