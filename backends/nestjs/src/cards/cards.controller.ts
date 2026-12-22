import {
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DatabaseService } from '../database/database.service';

interface CardResponse {
  id: string;
  name: string | null;
  civilization: string | null;
  cardType: string;
  manaCost: number;
  manaNumber: number;
  power: number | null;
  race: string | null;
  imagePath: string;
  keywords: string[];
  scriptEffectId: string;
}

@Controller('api/cards')
@UseGuards(JwtAuthGuard)
export class CardsController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async getCards(
    @Query('set') set?: string,
    @Query('civilization') civilization?: string,
    @Query('cardType') cardType?: string,
    @Query('powerfulOrEqual') powerfulOrEqual?: string,
  ): Promise<{ count: number; cards: CardResponse[] }> {
    const filters: string[] = [];
    const values: unknown[] = [];
    const addFilter = (expression: string, value: unknown): void => {
      values.push(value);
      filters.push(expression.replace('?', `$${values.length}`));
    };

    if (set?.trim()) {
      addFilter('starts_with(id, ?)', set.toLowerCase().replaceAll('-', '_'));
    }
    if (civilization?.trim()) {
      addFilter('civilization = ?', civilization);
    }
    if (cardType?.trim()) {
      addFilter('card_type = ?', cardType);
    }
    if (powerfulOrEqual?.trim()) {
      const power = Number(powerfulOrEqual);
      if (!Number.isInteger(power)) {
        throw new BadRequestException({ error: 'Invalid power filter.' });
      }
      addFilter('power >= ?', power);
      filters.push('power IS NOT NULL');
    }

    const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
    const cards = await this.database.query<CardResponse>(
      `SELECT id, name, civilization, card_type AS "cardType",
              mana_cost AS "manaCost", mana_number AS "manaNumber", power, race,
              image_path AS "imagePath", keywords, script_effect_id AS "scriptEffectId"
       FROM cards ${where} ORDER BY id`,
      values,
    );
    return { count: cards.length, cards };
  }

  @Get(':id')
  async getCard(@Param('id') id: string): Promise<CardResponse> {
    const rows = await this.database.query<CardResponse>(
      `SELECT id, name, civilization, card_type AS "cardType",
              mana_cost AS "manaCost", mana_number AS "manaNumber", power, race,
              image_path AS "imagePath", keywords, script_effect_id AS "scriptEffectId"
       FROM cards WHERE id = $1`,
      [id],
    );
    if (!rows[0]) {
      throw new NotFoundException({ error: 'Card not found.' });
    }
    return rows[0];
  }
}
