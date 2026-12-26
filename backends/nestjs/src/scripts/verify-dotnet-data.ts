import { Logger } from '@nestjs/common';
import { Pool, QueryResultRow } from 'pg';

const logger = new Logger('DotnetDataVerify');

interface CountRow extends QueryResultRow {
  cards: string;
  users: string;
  decks: string;
  deckCards: string;
  profiles: string;
  matchRecords: string;
  matchRounds: string;
  duelResults: string;
}

async function verifyData(): Promise<void> {
  const sourceUrl = process.env.DOTNET_DATABASE_URL;
  const targetUrl = process.env.DATABASE_URL;
  if (!sourceUrl || !targetUrl) {
    throw new Error('DOTNET_DATABASE_URL and DATABASE_URL must both be configured.');
  }

  const source = new Pool({ connectionString: sourceUrl, max: 1 });
  const target = new Pool({ connectionString: targetUrl, max: 1 });

  try {
    const [sourceClient, targetClient] = await Promise.all([
      source.connect(),
      target.connect(),
    ]);
    try {
      await sourceClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await targetClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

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

      const [sourceCounts, targetCounts] = await Promise.all([
        sourceClient.query<CountRow>(dotnetCounts()),
        targetClient.query<CountRow>(nestCounts()),
      ]);

      const countNames = [
        'cards', 'users', 'decks', 'deckCards', 'profiles',
        'matchRecords', 'matchRounds', 'duelResults',
      ] as const;
      const mismatches: string[] = [];
      const counts: Record<string, { source: number; target: number }> = {};
      for (const name of countNames) {
        const sourceCount = Number(sourceCounts.rows[0][name]);
        const targetCount = Number(targetCounts.rows[0][name]);
        counts[name] = { source: sourceCount, target: targetCount };
        if (sourceCount !== targetCount) {
          mismatches.push(`${name}: source=${sourceCount}, target=${targetCount}`);
        }
      }

      const idChecks = [
        ['cards', 'SELECT "Id" AS id FROM "Cards"', 'SELECT id FROM cards'],
        ['users', 'SELECT "Id" AS id FROM "Users"', 'SELECT id::text AS id FROM users'],
        ['decks', 'SELECT "Id" AS id FROM "Decks"', 'SELECT id::text AS id FROM decks'],
        ['profiles', 'SELECT "UserId" AS id FROM "PlayerProfiles"', 'SELECT user_id::text AS id FROM player_profiles'],
        ['matchRecords', 'SELECT "Code" AS id FROM "MatchRecords"', 'SELECT code AS id FROM match_records'],
        ['matchRounds', 'SELECT "Id" AS id FROM "MatchRounds"', 'SELECT id::text AS id FROM match_rounds'],
        ['duelResults', 'SELECT "Id" AS id FROM "DuelResults"', 'SELECT id::text AS id FROM duel_results'],
      ] as const;

      for (const [name, sourceQuery, targetQuery] of idChecks) {
        const [sourceIds, targetIds] = await Promise.all([
          sourceClient.query<{ id: string }>(sourceQuery),
          targetClient.query<{ id: string }>(targetQuery),
        ]);
        const sourceSet = new Set(sourceIds.rows.map((row) => row.id));
        const targetSet = new Set(targetIds.rows.map((row) => row.id));
        const missingFromTarget = [...sourceSet].filter((id) => !targetSet.has(id));
        const extraInTarget = [...targetSet].filter((id) => !sourceSet.has(id));
        if (missingFromTarget.length > 0 || extraInTarget.length > 0) {
          mismatches.push(
            `${name} ids: missing=${missingFromTarget.length}, extra=${extraInTarget.length}`,
          );
        }
      }

      logger.log(JSON.stringify({
        verified: mismatches.length === 0,
        counts,
        mismatches,
      }));
      if (mismatches.length > 0) {
        process.exitCode = 1;
      }

      await sourceClient.query('COMMIT');
      await targetClient.query('COMMIT');
    } finally {
      sourceClient.release();
      targetClient.release();
    }
  } finally {
    await Promise.all([source.end(), target.end()]);
  }
}

function dotnetCounts(): string {
  return `
    SELECT
      (SELECT COUNT(*)::text FROM "Cards") AS cards,
      (SELECT COUNT(*)::text FROM "Users") AS users,
      (SELECT COUNT(*)::text FROM "Decks") AS decks,
      (SELECT COUNT(*)::text FROM "DeckCards") AS "deckCards",
      (SELECT COUNT(*)::text FROM "PlayerProfiles") AS profiles,
      (SELECT COUNT(*)::text FROM "MatchRecords") AS "matchRecords",
      (SELECT COUNT(*)::text FROM "MatchRounds") AS "matchRounds",
      (SELECT COUNT(*)::text FROM "DuelResults") AS "duelResults"
  `;
}

function nestCounts(): string {
  return `
    SELECT
      (SELECT COUNT(*)::text FROM cards) AS cards,
      (SELECT COUNT(*)::text FROM users) AS users,
      (SELECT COUNT(*)::text FROM decks) AS decks,
      (SELECT COUNT(*)::text FROM deck_cards) AS "deckCards",
      (SELECT COUNT(*)::text FROM player_profiles) AS profiles,
      (SELECT COUNT(*)::text FROM match_records) AS "matchRecords",
      (SELECT COUNT(*)::text FROM match_rounds) AS "matchRounds",
      (SELECT COUNT(*)::text FROM duel_results) AS "duelResults"
  `;
}

void verifyData().catch((error: unknown) => {
  logger.error('Data verification failed.', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
