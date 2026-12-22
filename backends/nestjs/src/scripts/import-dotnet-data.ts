import { Logger } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { readFile } from 'node:fs/promises';
import { CardRulesData, parseCardRulesData } from '../game/card-rules';

interface LegacyCard extends QueryResultRow {
  Id: string;
  Name: string | null;
  Civilization: string | null;
  CardType: string;
  ManaCost: number;
  ManaNumber: number;
  Power: number | null;
  Race: string | null;
  ImagePath: string;
  Keywords: string[];
  ScriptEffectId: string;
}

interface LegacyUser extends QueryResultRow {
  Id: string;
  Username: string;
  Email: string;
  PasswordHash: string;
}

interface LegacyDeck extends QueryResultRow {
  Id: string;
  UserId: string;
  Name: string;
  CreatedAt: Date;
  UpdatedAt: Date;
}

interface LegacyDeckCard extends QueryResultRow {
  Id: string;
  DeckId: string;
  CardId: string;
  Count: number;
}

interface LegacyProfile extends QueryResultRow {
  UserId: string;
  Country: string;
  AvatarBase64: string;
  BackgroundBase64: string;
  FavouriteDeckId: string | null;
  Nickname: string;
  DateOfBirth: Date | null;
  Bio: string;
  Rating: number;
  OnlineWins: number;
  OnlineLosses: number;
  UpdatedAtUtc: Date;
}

interface LegacyMatchRecord extends QueryResultRow {
  Code: string;
  HostUserId: string | null;
  HostName: string;
  HostDeckId: string | null;
  JoinerUserId: string | null;
  JoinerName: string;
  JoinerDeckId: string | null;
  CreatedAtUtc: Date;
  FinishedAtUtc: Date | null;
  WinnerSide: string | null;
  IsRanked: boolean;
  SnapshotJson: string | null;
  SnapshotRevision: string;
}

interface LegacyMatchRound extends QueryResultRow {
  Id: string;
  MatchCode: string;
  RoundNumber: number;
  HostUserId: string | null;
  HostDeckId: string | null;
  JoinerUserId: string | null;
  JoinerDeckId: string | null;
  StartedAtUtc: Date;
  FinishedAtUtc: Date | null;
  WinnerSide: string | null;
  IsRanked: boolean;
}

interface LegacyDuelResult extends QueryResultRow {
  Id: string;
  UserId: string;
  MatchCode: string;
  MatchRoundId: string | null;
  Won: boolean;
  DeckId: string | null;
  PlayedAtUtc: Date;
}

const logger = new Logger('DotnetDataImport');

async function importData(): Promise<void> {
  const sourceUrl = process.env.DOTNET_DATABASE_URL;
  const targetUrl = process.env.DATABASE_URL;
  if (!sourceUrl || !targetUrl) {
    throw new Error('DOTNET_DATABASE_URL and DATABASE_URL must both be configured.');
  }

  const source = new Pool({ connectionString: sourceUrl, max: 1 });
  const target = new Pool({ connectionString: targetUrl, max: 1 });
  const sourceClient = await source.connect();
  const targetClient = await target.connect();
  let sourceTransaction = false;
  let targetTransaction = false;

  try {
    await sourceClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    sourceTransaction = true;
    await targetClient.query('BEGIN');
    targetTransaction = true;
    await targetClient.query('SELECT pg_advisory_xact_lock($1::bigint)', ['844572530010003']);

    const [sourceIdentity, targetIdentity] = await Promise.all([
      sourceClient.query<{ database: string; address: string | null }>(
        'SELECT current_database() AS database, inet_server_addr()::text AS address',
      ),
      targetClient.query<{ database: string; address: string | null }>(
        'SELECT current_database() AS database, inet_server_addr()::text AS address',
      ),
    ]);
    if (
      sourceIdentity.rows[0].database === targetIdentity.rows[0].database
      && sourceIdentity.rows[0].address === targetIdentity.rows[0].address
    ) {
      throw new Error('Source and target point to the same PostgreSQL database.');
    }

    const targetCounts = await targetClient.query<{
      users: string;
      decks: string;
      deckCards: string;
      profiles: string;
      matchRecords: string;
      matchRounds: string;
      duelResults: string;
    }>(`
      SELECT
        (SELECT COUNT(*)::text FROM users) AS users,
        (SELECT COUNT(*)::text FROM decks) AS "decks",
        (SELECT COUNT(*)::text FROM deck_cards) AS "deckCards",
        (SELECT COUNT(*)::text FROM player_profiles) AS profiles,
        (SELECT COUNT(*)::text FROM match_records) AS "matchRecords",
        (SELECT COUNT(*)::text FROM match_rounds) AS "matchRounds",
        (SELECT COUNT(*)::text FROM duel_results) AS "duelResults"
    `);
    const occupied = Object.entries(targetCounts.rows[0])
      .filter(([, count]) => BigInt(count) > 0n)
      .map(([table]) => table);
    if (occupied.length > 0) {
      throw new Error(
        `Import refused: target contains application data in ${occupied.join(', ')}. `
        + 'Only an existing seeded card catalog may be replaced.',
      );
    }

    const cards = await sourceClient.query<LegacyCard>(
      `SELECT "Id", "Name", "Civilization", "CardType", "ManaCost", "ManaNumber",
              "Power", "Race", "ImagePath", "Keywords", "ScriptEffectId"
       FROM "Cards" ORDER BY "Id"`,
    );
    const users = await sourceClient.query<LegacyUser>(
      `SELECT "Id", "Username", "Email", "PasswordHash" FROM "Users" ORDER BY "Id"`,
    );
    const decks = await sourceClient.query<LegacyDeck>(
      `SELECT "Id", "UserId", "Name", "CreatedAt", "UpdatedAt"
       FROM "Decks" ORDER BY "Id"`,
    );
    const deckCards = await sourceClient.query<LegacyDeckCard>(
      `SELECT "Id", "DeckId", "CardId", "Count" FROM "DeckCards" ORDER BY "Id"`,
    );
    const profiles = await sourceClient.query<LegacyProfile>(
      `SELECT "UserId", "Country", "AvatarBase64", "BackgroundBase64",
              "FavouriteDeckId", "Nickname", "DateOfBirth", "Bio", "Rating",
              "OnlineWins", "OnlineLosses", "UpdatedAtUtc"
       FROM "PlayerProfiles" ORDER BY "UserId"`,
    );
    const matches = await sourceClient.query<LegacyMatchRecord>(
      `SELECT "Code", "HostUserId", "HostName", "HostDeckId", "JoinerUserId",
              "JoinerName", "JoinerDeckId", "CreatedAtUtc", "FinishedAtUtc",
              "WinnerSide", "IsRanked", "SnapshotJson", "SnapshotRevision"
       FROM "MatchRecords" ORDER BY "Code"`,
    );
    const rounds = await sourceClient.query<LegacyMatchRound>(
      `SELECT "Id", "MatchCode", "RoundNumber", "HostUserId", "HostDeckId",
              "JoinerUserId", "JoinerDeckId", "StartedAtUtc", "FinishedAtUtc",
              "WinnerSide", "IsRanked"
       FROM "MatchRounds" ORDER BY "Id"`,
    );
    const results = await sourceClient.query<LegacyDuelResult>(
      `SELECT "Id", "UserId", "MatchCode", "MatchRoundId", "Won", "DeckId",
              "PlayedAtUtc"
       FROM "DuelResults" ORDER BY "Id"`,
    );

    if (cards.rows.length === 0) {
      throw new Error('Import refused: the .NET database has an empty card catalog.');
    }
    const rulesByCardId = await readCardRules();
    const missingRules = cards.rows.filter((card) => !rulesByCardId.has(card.Id));
    if (missingRules.length > 0) {
      throw new Error(
        `Import refused: ${missingRules.length} .NET card(s) have no rules data in the configured catalog.`,
      );
    }

    await targetClient.query('DELETE FROM cards');
    await insertRows(targetClient, 'cards',
      ['id', 'name', 'civilization', 'card_type', 'mana_cost', 'mana_number', 'power',
        'race', 'image_path', 'keywords', 'script_effect_id', 'rules_data'],
      cards.rows,
      (row) => [
        row.Id, row.Name, row.Civilization, row.CardType, row.ManaCost, row.ManaNumber,
        row.Power, row.Race, row.ImagePath, row.Keywords, row.ScriptEffectId,
        JSON.stringify(rulesByCardId.get(row.Id)),
      ]);
    await insertRows(targetClient, 'users',
      ['id', 'username', 'email', 'password_hash'],
      users.rows,
      (row) => [row.Id, row.Username, row.Email, row.PasswordHash]);
    await insertRows(targetClient, 'decks',
      ['id', 'user_id', 'name', 'created_at', 'updated_at'],
      decks.rows,
      (row) => [row.Id, row.UserId, row.Name, row.CreatedAt, row.UpdatedAt]);
    await insertRows(targetClient, 'deck_cards',
      ['id', 'deck_id', 'card_id', 'count'],
      deckCards.rows,
      (row) => [row.Id, row.DeckId, row.CardId, row.Count]);
    await insertRows(targetClient, 'player_profiles',
      ['user_id', 'country', 'avatar_base64', 'background_base64', 'favourite_deck_id',
        'nickname', 'date_of_birth', 'bio', 'rating', 'online_wins', 'online_losses',
        'updated_at_utc'],
      profiles.rows,
      (row) => [
        row.UserId, row.Country, row.AvatarBase64, row.BackgroundBase64,
        row.FavouriteDeckId, row.Nickname, row.DateOfBirth, row.Bio, row.Rating,
        row.OnlineWins, row.OnlineLosses, row.UpdatedAtUtc,
      ]);
    await insertRows(targetClient, 'match_records',
      ['code', 'host_user_id', 'host_name', 'host_deck_id', 'joiner_user_id',
        'joiner_name', 'joiner_deck_id', 'created_at_utc', 'finished_at_utc',
        'winner_side', 'is_ranked', 'snapshot_json', 'snapshot_revision'],
      matches.rows,
      (row) => [
        row.Code, row.HostUserId, row.HostName, row.HostDeckId, row.JoinerUserId,
        row.JoinerName, row.JoinerDeckId, row.CreatedAtUtc, row.FinishedAtUtc,
        row.WinnerSide, row.IsRanked,
        row.SnapshotJson === null ? null : JSON.parse(row.SnapshotJson),
        row.SnapshotRevision,
      ]);
    await insertRows(targetClient, 'match_rounds',
      ['id', 'match_code', 'round_number', 'host_user_id', 'host_deck_id',
        'joiner_user_id', 'joiner_deck_id', 'started_at_utc', 'finished_at_utc',
        'winner_side', 'is_ranked'],
      rounds.rows,
      (row) => [
        row.Id, row.MatchCode, row.RoundNumber, row.HostUserId, row.HostDeckId,
        row.JoinerUserId, row.JoinerDeckId, row.StartedAtUtc, row.FinishedAtUtc,
        row.WinnerSide, row.IsRanked,
      ]);
    await insertRows(targetClient, 'duel_results',
      ['id', 'user_id', 'match_code', 'match_round_id', 'won', 'deck_id', 'played_at_utc'],
      results.rows,
      (row) => [
        row.Id, row.UserId, row.MatchCode, row.MatchRoundId, row.Won, row.DeckId,
        row.PlayedAtUtc,
      ]);

    const actualCounts = await targetClient.query<{
      cards: string;
      users: string;
      decks: string;
      deckCards: string;
      profiles: string;
      matchRecords: string;
      matchRounds: string;
      duelResults: string;
    }>(`
      SELECT
        (SELECT COUNT(*)::text FROM cards) AS cards,
        (SELECT COUNT(*)::text FROM users) AS users,
        (SELECT COUNT(*)::text FROM decks) AS decks,
        (SELECT COUNT(*)::text FROM deck_cards) AS "deckCards",
        (SELECT COUNT(*)::text FROM player_profiles) AS profiles,
        (SELECT COUNT(*)::text FROM match_records) AS "matchRecords",
        (SELECT COUNT(*)::text FROM match_rounds) AS "matchRounds",
        (SELECT COUNT(*)::text FROM duel_results) AS "duelResults"
    `);
    const countChecks: Array<[string, number, string]> = [
      ['cards', cards.rows.length, actualCounts.rows[0].cards],
      ['users', users.rows.length, actualCounts.rows[0].users],
      ['decks', decks.rows.length, actualCounts.rows[0].decks],
      ['deck_cards', deckCards.rows.length, actualCounts.rows[0].deckCards],
      ['player_profiles', profiles.rows.length, actualCounts.rows[0].profiles],
      ['match_records', matches.rows.length, actualCounts.rows[0].matchRecords],
      ['match_rounds', rounds.rows.length, actualCounts.rows[0].matchRounds],
      ['duel_results', results.rows.length, actualCounts.rows[0].duelResults],
    ];
    for (const [table, expected, actual] of countChecks) {
      if (BigInt(actual) !== BigInt(expected)) {
        throw new Error(`Import validation failed: row count mismatch for ${table}.`);
      }
    }

    await targetClient.query('COMMIT');
    targetTransaction = false;
    await sourceClient.query('COMMIT');
    sourceTransaction = false;
    logger.log(JSON.stringify({
      imported: {
        cards: cards.rowCount,
        users: users.rowCount,
        decks: decks.rowCount,
        deckCards: deckCards.rowCount,
        profiles: profiles.rowCount,
        matchRecords: matches.rowCount,
        matchRounds: rounds.rowCount,
        duelResults: results.rowCount,
      },
    }));
  } catch (error) {
    if (targetTransaction) {
      await targetClient.query('ROLLBACK');
    }
    if (sourceTransaction) {
      await sourceClient.query('ROLLBACK');
    }
    throw error;
  } finally {
    sourceClient.release();
    targetClient.release();
    await Promise.all([source.end(), target.end()]);
  }
}

async function readCardRules(): Promise<Map<string, CardRulesData>> {
  const path = process.env.CARD_CATALOG_PATH;
  if (!path) {
    throw new Error('CARD_CATALOG_PATH must be configured to import card rules data.');
  }
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!Array.isArray(parsed)) {
    throw new Error('Configured card catalog must be a JSON array.');
  }

  const rules = new Map<string, CardRulesData>();
  parsed.forEach((value, index) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`Card catalog entry ${index} must be an object.`);
    }
    const row = value as Record<string, unknown>;
    if (typeof row.id !== 'string' || rules.has(row.id)) {
      throw new Error(`Card catalog entry ${index} has an invalid or duplicate ID.`);
    }
    rules.set(row.id, parseCardRulesData(row, index));
  });
  return rules;
}

async function insertRows<Row extends QueryResultRow>(
  client: PoolClient,
  table: string,
  columns: string[],
  rows: Row[],
  toValues: (row: Row) => unknown[],
): Promise<void> {
  const batchSize = 250;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const values = batch.flatMap(toValues);
    const placeholders = batch.map((_, rowIndex) => {
      const base = rowIndex * columns.length;
      return `(${columns.map((__, columnIndex) => `$${base + columnIndex + 1}`).join(', ')})`;
    });
    await client.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${placeholders.join(', ')}`,
      values,
    );
  }
}

void importData().catch((error: unknown) => {
  logger.error('Data import failed.', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
