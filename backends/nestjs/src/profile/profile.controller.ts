import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DatabaseService } from '../database/database.service';
import { ProfileUpdateDto } from './profile.dto';

interface ProfileRow {
  userId: string;
  email: string;
  nickname: string;
  country: string;
  avatarBase64: string;
  favouriteDeckId: string | null;
  dateOfBirth: Date | null;
  bio: string;
  backgroundBase64: string;
  onlineWins: number;
  onlineLosses: number;
  updatedAtUtc: Date;
}

interface PublicProfileRow {
  userId: string;
  nickname: string;
  country: string;
  avatarBase64: string;
  bio: string;
  backgroundBase64: string;
  onlineWins: number;
  onlineLosses: number;
}

interface RecentDuelRow {
  won: boolean;
  matchCode: string;
  playedAtUtc: Date;
}

@Controller('api/profile')
@UseGuards(JwtAuthGuard)
export class ProfileController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async getSelf(@Req() request: AuthenticatedRequest): Promise<ProfileRow> {
    await this.ensureProfile(request.user.id);
    return this.getPrivateProfile(request.user.id);
  }

  @Get('by-nickname/:nickname')
  async getByNickname(@Param('nickname') nickname: string): Promise<PublicProfileRow> {
    const rows = await this.database.query<PublicProfileRow>(
      `SELECT user_id AS "userId", nickname, country,
              avatar_base64 AS "avatarBase64", bio,
              background_base64 AS "backgroundBase64",
              online_wins AS "onlineWins", online_losses AS "onlineLosses"
       FROM player_profiles WHERE nickname = $1`,
      [nickname],
    );
    if (!rows[0]) {
      throw new NotFoundException({ error: 'Profile not found.' });
    }
    return rows[0];
  }

  @Get('stats')
  async getStats(@Req() request: AuthenticatedRequest): Promise<{
    wins: number;
    losses: number;
    total: number;
    recent: RecentDuelRow[];
  }> {
    await this.ensureProfile(request.user.id);
    const [stats] = await this.database.query<{ wins: number; losses: number }>(
      `SELECT COUNT(*) FILTER (WHERE won)::integer AS wins,
              COUNT(*) FILTER (WHERE NOT won)::integer AS losses
       FROM duel_results WHERE user_id = $1`,
      [request.user.id],
    );
    const recent = await this.database.query<RecentDuelRow>(
      `SELECT won, match_code AS "matchCode", played_at_utc AS "playedAtUtc"
       FROM duel_results WHERE user_id = $1
       ORDER BY played_at_utc DESC LIMIT 10`,
      [request.user.id],
    );
    return {
      wins: stats.wins,
      losses: stats.losses,
      total: stats.wins + stats.losses,
      recent,
    };
  }

  @Get(':id')
  async getPublic(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<PublicProfileRow> {
    const rows = await this.database.query<PublicProfileRow>(
      `SELECT user_id AS "userId", nickname, country,
              avatar_base64 AS "avatarBase64", bio,
              background_base64 AS "backgroundBase64",
              online_wins AS "onlineWins", online_losses AS "onlineLosses"
       FROM player_profiles WHERE user_id = $1`,
      [id],
    );
    if (!rows[0]) {
      throw new NotFoundException({ error: 'Profile not found.' });
    }
    return rows[0];
  }

  @Put()
  async update(
    @Req() request: AuthenticatedRequest,
    @Body() body: ProfileUpdateDto,
  ): Promise<ProfileRow> {
    const userId = request.user.id;
    await this.ensureProfile(userId);
    const nickname = (body.nickname ?? '').trim();
    if (!nickname) {
      throw new BadRequestException({ error: 'Nickname is required.' });
    }
    if (nickname.length > 64) {
      throw new BadRequestException({ error: 'Nickname must be at most 64 characters.' });
    }

    const clash = await this.database.query<{ exists: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM player_profiles WHERE user_id <> $1 AND nickname = $2) AS exists',
      [userId, nickname],
    );
    if (clash[0]?.exists) {
      throw new ConflictException({ error: 'That nickname is already taken.' });
    }

    const dateOfBirth = body.dateOfBirth ? new Date(body.dateOfBirth).toISOString() : null;
    const bio = (body.bio ?? '').trim().slice(0, 500);
    try {
      await this.database.query(
        `UPDATE player_profiles
         SET nickname = $2, country = $3, avatar_base64 = $4,
             background_base64 = $5, favourite_deck_id = $6,
             date_of_birth = $7, bio = $8, updated_at_utc = now()
         WHERE user_id = $1`,
        [
          userId,
          nickname,
          (body.country ?? '').trim(),
          body.avatarBase64 ?? '',
          body.backgroundBase64 ?? '',
          body.favouriteDeckId ?? null,
          dateOfBirth,
          bio,
        ],
      );
    } catch (error) {
      if (ProfileController.isUniqueViolation(error)) {
        throw new ConflictException({ error: 'That nickname is already taken.' });
      }
      throw error;
    }
    return this.getPrivateProfile(userId);
  }

  private async ensureProfile(userId: string): Promise<void> {
    const nickname = `Player-${userId.replaceAll('-', '')}`;
    await this.database.query(
      `INSERT INTO player_profiles (user_id, nickname)
       VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING`,
      [userId, nickname],
    );
  }

  private async getPrivateProfile(userId: string): Promise<ProfileRow> {
    const rows = await this.database.query<ProfileRow>(
      `SELECT p.user_id AS "userId", u.email, p.nickname, p.country,
              p.avatar_base64 AS "avatarBase64",
              p.favourite_deck_id AS "favouriteDeckId",
              p.date_of_birth AS "dateOfBirth", p.bio,
              p.background_base64 AS "backgroundBase64",
              p.online_wins AS "onlineWins", p.online_losses AS "onlineLosses",
              p.updated_at_utc AS "updatedAtUtc"
       FROM player_profiles p JOIN users u ON u.id = p.user_id
       WHERE p.user_id = $1`,
      [userId],
    );
    if (!rows[0]) {
      throw new NotFoundException({ error: 'Profile not found.' });
    }
    return rows[0];
  }

  private static isUniqueViolation(
    error: unknown,
  ): error is Error & { code: string; constraint: string } {
    return error instanceof Error
      && 'code' in error
      && error.code === '23505'
      && 'constraint' in error
      && typeof error.constraint === 'string';
  }
}
