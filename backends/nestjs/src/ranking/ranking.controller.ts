import {
  Controller,
  Get,
  NotFoundException,
  ParseIntPipe,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DatabaseService } from '../database/database.service';

interface LeaderboardEntry {
  userId: string;
  nickname: string;
  country: string;
  avatarBase64: string;
  rating: number;
  onlineWins: number;
  onlineLosses: number;
}

@Controller('api/ranking')
@UseGuards(JwtAuthGuard)
export class RankingController {
  constructor(private readonly database: DatabaseService) {}

  @Get('leaderboard')
  async getLeaderboard(
    @Query('top', new ParseIntPipe({ optional: true })) top = 50,
  ): Promise<LeaderboardEntry[]> {
    const limit = Math.min(100, Math.max(1, top));
    return this.database.query<LeaderboardEntry>(
      `SELECT user_id AS "userId", nickname, country,
              avatar_base64 AS "avatarBase64", rating,
              online_wins AS "onlineWins", online_losses AS "onlineLosses"
       FROM player_profiles
       ORDER BY rating DESC, nickname
       LIMIT $1`,
      [limit],
    );
  }

  @Get('me')
  async getMine(@Req() request: AuthenticatedRequest): Promise<{
    userId: string;
    nickname: string;
    rating: number;
    rank: number;
    onlineWins: number;
    onlineLosses: number;
  }> {
    const rows = await this.database.query<{
      userId: string;
      nickname: string;
      rating: number;
      onlineWins: number;
      onlineLosses: number;
    }>(
      `SELECT user_id AS "userId", nickname, rating,
              online_wins AS "onlineWins", online_losses AS "onlineLosses"
       FROM player_profiles WHERE user_id = $1`,
      [request.user.id],
    );
    const me = rows[0];
    if (!me) {
      throw new NotFoundException({ error: 'Profile not found.' });
    }

    const [rankRow] = await this.database.query<{ rank: number }>(
      'SELECT (COUNT(*) + 1)::integer AS rank FROM player_profiles WHERE rating > $1',
      [me.rating],
    );
    return { ...me, rank: rankRow.rank };
  }
}
