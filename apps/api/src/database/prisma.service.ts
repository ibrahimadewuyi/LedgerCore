import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../../../generated/prisma/client.ts';
import type { Config } from '../config.ts';
import { describeError } from '../logging/describe-error.ts';
import type { Logger } from '../logging/logger.ts';
import { CONFIG, LOGGER } from '../tokens.ts';
import { CheckedPool } from './checked-pool.ts';
import { ConnectionCheck, ConnectionMisconfiguredError } from './connection-check.ts';

/** The ordinary client, for reads. A change goes through TransactionRunner. */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  private readonly pool: CheckedPool;

  constructor(@Inject(CONFIG) config: Config, @Inject(LOGGER) private readonly logger: Logger, check: ConnectionCheck) {
    const pool = new CheckedPool(config.databaseUrl, check, logger);
    super({ adapter: new PrismaPg(pool) });
    this.pool = pool;
  }

  /** A wrong role or setting stops the API. An unreachable database does not: later requests try again. */
  async onModuleInit(): Promise<void> {
    try {
      (await this.pool.connect()).release();
    } catch (error) {
      const { cause } = error as Error;
      if (cause instanceof ConnectionMisconfiguredError) throw cause;
      this.logger.error({ error: describeError(error) }, 'started without a database connection');
    }
  }

  /** NestJS calls this after the HTTP server has finished its running requests. */
  async onApplicationShutdown(): Promise<void> {
    await this.$disconnect();
    await this.pool.end();
  }
}
