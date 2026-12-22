import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { CardRulesData, parseCardRulesData } from '../game/card-rules';
import { readFile } from 'node:fs/promises';

interface CatalogCard {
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
  rulesData: CardRulesData;
}

@Injectable()
export class CardCatalogSeeder {
  private readonly logger = new Logger(CardCatalogSeeder.name);

  constructor(private readonly database: DatabaseService) {}

  async seed(): Promise<void> {
    const path = process.env.CARD_CATALOG_PATH;
    if (!path) {
      this.logger.warn('CARD_CATALOG_PATH is not configured; catalog seeding was skipped.');
      return;
    }

    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!Array.isArray(parsed)) {
      throw new Error('Card catalog must be a JSON array.');
    }
    const cards = parsed.map((item, index) => CardCatalogSeeder.parseCard(item, index));
    if (cards.length === 0) {
      throw new Error('Card catalog is empty.');
    }

    const result = await this.database.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', ['844572530010002']);
      const current = await client.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM cards',
      );
      const shouldInsert = Number(current.rows[0].count) === 0;

      if (shouldInsert) {
        const batchSize = 250;
        for (let offset = 0; offset < cards.length; offset += batchSize) {
          const batch = cards.slice(offset, offset + batchSize);
          const values: unknown[] = [];
          const placeholders = batch.map((card, index) => {
            const base = index * 12;
            values.push(
              card.id,
              card.name,
              card.civilization,
              card.cardType,
              card.manaCost,
              card.manaNumber,
              card.power,
              card.race,
              card.imagePath,
              card.keywords,
              card.scriptEffectId,
              JSON.stringify(card.rulesData),
            );
            return `(${Array.from({ length: 12 }, (_, field) => `$${base + field + 1}`).join(', ')})`;
          });
          await client.query(
            `INSERT INTO cards
             (id, name, civilization, card_type, mana_cost, mana_number, power,
              race, image_path, keywords, script_effect_id, rules_data)
             VALUES ${placeholders.join(', ')}`,
            values,
          );
        }
      } else {
        await client.query(
          `UPDATE cards AS card
           SET rules_data = catalog.rules_data
           FROM jsonb_to_recordset($1::jsonb) AS catalog(id text, rules_data jsonb)
           WHERE card.id = catalog.id`,
          [JSON.stringify(cards.map((card) => ({ id: card.id, rules_data: card.rulesData })))],
        );
      }

      const matched = await client.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM cards WHERE id = ANY($1::text[])',
        [cards.map((card) => card.id)],
      );
      if (Number(matched.rows[0].count) !== cards.length) {
        throw new Error('Card catalog does not match all card IDs in the Nest database.');
      }
      return shouldInsert ? 'inserted' : 'updated';
    });

    this.logger.log(
      result === 'inserted'
        ? `Seeded ${cards.length} cards from the catalog.`
        : `Updated rules data for ${cards.length} cards from the catalog.`,
    );
  }

  private static parseCard(value: unknown, index: number): CatalogCard {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`Card catalog entry ${index} must be an object.`);
    }
    const row = value as Record<string, unknown>;
    if (typeof row.id !== 'string' || typeof row.cardType !== 'string') {
      throw new Error(`Card catalog entry ${index} is missing required string fields.`);
    }
    if (
      typeof row.manaCost !== 'number'
      || !Number.isInteger(row.manaCost)
      || typeof row.manaNumber !== 'number'
      || !Number.isInteger(row.manaNumber)
    ) {
      throw new Error(`Card catalog entry ${index} has invalid mana values.`);
    }
    const keywords = row.keywords ?? [];
    if (!Array.isArray(keywords) || !keywords.every((keyword) => typeof keyword === 'string')) {
      throw new Error(`Card catalog entry ${index} has invalid keywords.`);
    }
    const power = row.power;
    if (power !== null && power !== undefined && (typeof power !== 'number' || !Number.isInteger(power))) {
      throw new Error(`Card catalog entry ${index} has invalid power.`);
    }
    if (typeof row.imagePath !== 'string') {
      throw new Error(`Card catalog entry ${index} has an invalid image path.`);
    }
    const scriptEffectId = row.scriptEffectId ?? 'VANILLA';
    if (typeof scriptEffectId !== 'string') {
      throw new Error(`Card catalog entry ${index} has an invalid script effect id.`);
    }

    return {
      id: row.id,
      name: CardCatalogSeeder.nullableString(row.name),
      civilization: CardCatalogSeeder.nullableString(row.civilization),
      cardType: row.cardType,
      manaCost: row.manaCost,
      manaNumber: row.manaNumber,
      power: typeof power === 'number' ? power : null,
      race: CardCatalogSeeder.nullableString(row.race),
      imagePath: row.imagePath,
      keywords,
      scriptEffectId,
      rulesData: parseCardRulesData(row, index),
    };
  }

  private static nullableString(value: unknown): string | null {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value !== 'string') {
      throw new Error('Card catalog contains a value where a string was expected.');
    }
    return value;
  }
}
