import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  BadRequestException,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthenticatedRequest, JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DatabaseService } from '../database/database.service';
import { DeckRequestDto } from './decks.dto';

interface DeckLine {
  cardId: string;
  count: number;
}

interface DeckRow {
  id: string;
  name: string;
  cardCount: number;
  cards: DeckLine[];
}

@Controller('api/decks')
@UseGuards(JwtAuthGuard)
export class DecksController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async getMyDecks(@Req() request: AuthenticatedRequest): Promise<DeckRow[]> {
    return this.getDeckRows(request.user.id);
  }

  @Get(':id')
  async getDeck(
    @Req() request: AuthenticatedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<DeckRow> {
    const rows = await this.getDeckRows(request.user.id, id);
    if (!rows[0]) {
      throw new NotFoundException({ error: 'Deck not found.' });
    }
    return rows[0];
  }

  @Post()
  async createDeck(
    @Req() request: AuthenticatedRequest,
    @Body() body: DeckRequestDto,
  ): Promise<DeckRow> {
    const name = body.name.trim();
    const cards = await this.validateAndNormalize(body.cards ?? []);
    const deckId = await this.database.transaction(async (client) => {
      const inserted = await client.query<{ id: string }>(
        'INSERT INTO decks (user_id, name) VALUES ($1, $2) RETURNING id',
        [request.user.id, name],
      );
      const id = inserted.rows[0].id;
      for (const card of cards) {
        await client.query(
          'INSERT INTO deck_cards (deck_id, card_id, count) VALUES ($1, $2, $3)',
          [id, card.cardId, card.count],
        );
      }
      return id;
    });

    return (await this.getDeckRows(request.user.id, deckId))[0];
  }

  @Put(':id')
  async updateDeck(
    @Req() request: AuthenticatedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: DeckRequestDto,
  ): Promise<DeckRow> {
    const name = body.name.trim();
    const cards = await this.validateAndNormalize(body.cards ?? []);
    const updated = await this.database.transaction(async (client) => {
      const result = await client.query(
        'UPDATE decks SET name = $1, updated_at = now() WHERE id = $2 AND user_id = $3',
        [name, id, request.user.id],
      );
      if (result.rowCount === 0) {
        return false;
      }

      await client.query('DELETE FROM deck_cards WHERE deck_id = $1', [id]);
      for (const card of cards) {
        await client.query(
          'INSERT INTO deck_cards (deck_id, card_id, count) VALUES ($1, $2, $3)',
          [id, card.cardId, card.count],
        );
      }
      return true;
    });
    if (!updated) {
      throw new NotFoundException({ error: 'Deck not found.' });
    }

    return (await this.getDeckRows(request.user.id, id))[0];
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteDeck(
    @Req() request: AuthenticatedRequest,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    const result = await this.database.query<{ id: string }>(
      'DELETE FROM decks WHERE id = $1 AND user_id = $2 RETURNING id',
      [id, request.user.id],
    );
    if (!result[0]) {
      throw new NotFoundException({ error: 'Deck not found.' });
    }
  }

  private async getDeckRows(userId: string, deckId?: string): Promise<DeckRow[]> {
    const values: unknown[] = [userId];
    let deckFilter = '';
    if (deckId) {
      values.push(deckId);
      deckFilter = 'AND d.id = $2';
    }
    return this.database.query<DeckRow>(
      `SELECT d.id, d.name,
              COALESCE(SUM(dc.count), 0)::integer AS "cardCount",
              COALESCE(
                json_agg(json_build_object('cardId', dc.card_id, 'count', dc.count)
                         ORDER BY dc.card_id) FILTER (WHERE dc.id IS NOT NULL),
                '[]'::json
              ) AS cards
       FROM decks d
       LEFT JOIN deck_cards dc ON dc.deck_id = d.id
       WHERE d.user_id = $1 ${deckFilter}
       GROUP BY d.id
       ORDER BY d.updated_at DESC`,
      values,
    );
  }

  private async validateAndNormalize(lines: DeckLine[]): Promise<DeckLine[]> {
    const merged = new Map<string, number>();
    for (const line of lines) {
      const id = line.cardId.toLowerCase();
      merged.set(id, (merged.get(id) ?? 0) + line.count);
    }

    for (const [cardId, count] of merged) {
      if (count > 4) {
        throw new BadRequestException({
          error: `Card '${cardId}' exceeds the 4-copy limit.`,
        });
      }
    }

    const total = [...merged.values()].reduce((sum, count) => sum + count, 0);
    if (total !== 40) {
      throw new BadRequestException({
        error: `A deck must contain exactly 40 cards (got ${total}).`,
      });
    }

    const ids = [...merged.keys()];
    const knownRows = await this.database.query<{ id: string }>(
      'SELECT id FROM cards WHERE id = ANY($1::text[])',
      [ids],
    );
    const known = new Set(knownRows.map((row) => row.id));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new BadRequestException({ error: `Unknown card id(s): ${unknown.join(', ')}.` });
    }

    return ids.map((cardId) => ({ cardId, count: merged.get(cardId)! }));
  }
}
