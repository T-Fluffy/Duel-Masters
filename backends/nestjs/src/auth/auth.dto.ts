import { IsOptional, IsString } from 'class-validator';

export class RegisterDto {
  @IsString()
  username!: string;

  @IsOptional()
  @IsString()
  email?: string | null;

  @IsString()
  password!: string;

  @IsOptional()
  @IsString()
  nickname?: string | null;
}

export class LoginDto {
  @IsString()
  username!: string;

  @IsString()
  password!: string;
}
