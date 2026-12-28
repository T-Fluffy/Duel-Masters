import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Session-scoped lock: the current MatchService stores authoritative rooms and
// socket ownership in process memory, so only one instance may serve a database.
// Keep this key distinct from migration and catalog-seeding transaction locks.
const matchInstanceLockId = '844572530010003';

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: Pool;
  private matchInstanceLease: PoolClient | null = null;

  constructor(config: ConfigService) {
    const connectionString = config.get<string>('DATABASE_URL');
    if (!connectionString) {
      throw new Error('DATABASE_URL must be configured.');
    }

    this.pool = new Pool({ connectionString });
    this.pool.on('error', (error: Error) => {
      this.logger.error('Unexpected PostgreSQL pool error.', error.stack);
    });
  }

  async onModuleInit(): Promise<void> {
    await this.pool.query('SELECT 1');
    await this.applyMigrations();
  }

  async onModuleDestroy(): Promise<void> {
    await this.releaseMatchInstanceLease();
    await this.pool.end();
  }

  /**
   * Prevents two NestJS processes sharing one database from independently
   * accepting seats for matches whose rooms are held in process-local memory.
   * The dedicated session keeps PostgreSQL's advisory lock alive for this
   * process lifetime; PostgreSQL releases it if the process or connection dies.
   */
  async acquireMatchInstanceLease(): Promise<void> {
    if (this.matchInstanceLease !== null) {
      return;
    }

    const client = await this.pool.connect();
    try {
      const result = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
        [matchInstanceLockId],
      );
      if (result.rows[0]?.acquired !== true) {
        throw new Error(
          'Another NestJS instance already owns matches for this database. '
          + 'Run one match-serving instance until shared room coordination is configured.',
        );
      }
      this.matchInstanceLease = client;
    } catch (error) {
      client.release();
      throw error;
    }
  }

  private async releaseMatchInstanceLease(): Promise<void> {
    const client = this.matchInstanceLease;
    this.matchInstanceLease = null;
    if (client === null) {
      return;
    }

    try {
      await client.query(
        'SELECT pg_advisory_unlock($1::bigint)',
        [matchInstanceLockId],
      );
    } finally {
      client.release();
    }
  }

  async query<Row extends QueryResultRow>(
    text: string,
    values: readonly unknown[] = [],
  ): Promise<Row[]> {
    const result = await this.pool.query<Row>(text, [...values]);
    return result.rows;
  }

  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        this.logger.error(
          'Database transaction rollback failed.',
          rollbackError instanceof Error ? rollbackError.stack : String(rollbackError),
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async applyMigrations(): Promise<void> {
    const client = await this.pool.connect();
    const lockId = '844572530010001';
    try {
      await client.query('SELECT pg_advisory_lock($1::bigint)', [lockId]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);

      const directory = process.env.MIGRATIONS_DIR ?? join(process.cwd(), 'migrations');
      const files = (await readdir(directory))
        .filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name))
        .sort();
      if (files.length === 0) {
        throw new Error(`No database migrations found in ${directory}.`);
      }

      for (const name of files) {
        const applied = await client.query(
          'SELECT 1 FROM schema_migrations WHERE name = $1',
          [name],
        );
        if (applied.rowCount !== 0) {
          continue;
        }

        await this.applyMigration(client, directory, name);
      }
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [lockId]);
      } finally {
        client.release();
      }
    }
  }

  private async applyMigration(
    client: PoolClient,
    directory: string,
    name: string,
  ): Promise<void> {
    const sql = await readFile(join(directory, name), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
      await client.query('COMMIT');
      this.logger.log(`Applied database migration ${name}.`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Database migration ${name} failed.`, { cause: error });
    }
  }
}
