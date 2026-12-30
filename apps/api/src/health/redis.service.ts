import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { createClient } from 'redis';
import type { Config } from '../config.ts';
import { describeError } from '../logging/describe-error.ts';
import type { Logger } from '../logging/logger.ts';
import { CONFIG, LOGGER } from '../tokens.ts';

const PING_TIMEOUT_MS = 1_000;

/** Redis is never an authority, so the API starts and works without it. */
@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly client;
  private reported = false;

  constructor(@Inject(CONFIG) config: Config, @Inject(LOGGER) private readonly logger: Logger) {
    this.client = createClient({
      url: config.redisUrl,
      disableOfflineQueue: true, // fail at once while disconnected, instead of waiting
      socket: { connectTimeout: PING_TIMEOUT_MS },
    });
    this.client.on('ready', () => (this.reported = false));
    // The client retries by itself and reports every attempt; one line for each outage is enough.
    this.client.on('error', (error) => {
      if (!this.reported) this.logger.warn({ error: describeError(error) }, 'Redis is unavailable');
      this.reported = true;
    });
  }

  onModuleInit(): void {
    this.client.connect().catch(() => undefined); // not awaited: it resolves only once Redis is up
  }

  async isUp(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), PING_TIMEOUT_MS)));
    const ping = this.client.ping().then(() => true, () => false);
    return Promise.race([ping, timeout]).finally(() => clearTimeout(timer));
  }

  onApplicationShutdown(): void {
    if (this.client.isOpen) this.client.destroy();
  }
}
