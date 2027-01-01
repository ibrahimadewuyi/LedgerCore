import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Client } from 'pg';
import type { Config } from '../config.ts';
import { CHECK_TIMEOUT_MS, ConnectionCheck } from '../database/connection-check.ts';
import { describeError } from '../logging/describe-error.ts';
import type { Logger } from '../logging/logger.ts';
import { RedisService } from '../redis/redis.service.ts';
import { CONFIG, LOGGER } from '../tokens.ts';
import { REQUIRED_MIGRATION } from './required-migration.ts';

export interface Readiness {
  status: 'ok' | 'unavailable';
  database: 'ok' | 'unavailable';
  redis: 'ok' | 'degraded';
}

const REUSE_MS = 1_000;

@Injectable()
export class ReadinessService implements OnModuleDestroy {
  private last?: { result: Promise<Readiness>; until: number };
  private stopping = false;

  constructor(
    @Inject(CONFIG) private readonly config: Config,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly connectionCheck: ConnectionCheck,
    private readonly redis: RedisService,
  ) {}

  /** Simultaneous calls share one check, and its result is reused for a second. */
  async check(): Promise<Readiness> {
    if (!this.last || performance.now() >= this.last.until) {
      const started = { result: this.runChecks(), until: Infinity };
      this.last = started;
      void started.result.then(() => (started.until = performance.now() + REUSE_MS));
    }
    const result = await this.last.result;
    return this.stopping ? { ...result, status: 'unavailable' } : result;
  }

  /** The first step of a shutdown, before the HTTP server closes. */
  onModuleDestroy(): void {
    this.stopping = true;
  }

  private async runChecks(): Promise<Readiness> {
    const [database, redis] = await Promise.all([this.databaseIsReady(), this.redis.isUp()]);
    return {
      status: database ? 'ok' : 'unavailable',
      database: database ? 'ok' : 'unavailable',
      redis: redis ? 'ok' : 'degraded',
    };
  }

  /** Uses its own connection: it sees a new bad setting at once, and a busy pool cannot make it fail. */
  private async databaseIsReady(): Promise<boolean> {
    const client = new Client({
      connectionString: this.config.databaseUrl,
      connectionTimeoutMillis: CHECK_TIMEOUT_MS,
      query_timeout: CHECK_TIMEOUT_MS,
    });
    client.on('error', () => undefined); // a lost connection also fails the query below
    try {
      await client.connect();
      await this.connectionCheck.verify(client);
      const { rows } = await client.query<{ applied: boolean }>(
        `SELECT EXISTS (SELECT FROM _prisma_migrations WHERE migration_name = $1
                        AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS applied`,
        [REQUIRED_MIGRATION],
      );
      if (!rows[0].applied) throw new Error(`migration ${REQUIRED_MIGRATION} is not applied`);
      return true;
    } catch (error) {
      this.logger.error({ error: describeError(error) }, 'not ready: the database check failed');
      return false;
    } finally {
      // Not awaited: a server that stopped answering would never confirm it.
      client.end().catch(() => undefined);
    }
  }
}
