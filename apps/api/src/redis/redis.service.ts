import { Inject, Injectable, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { createClient } from 'redis';
import type { Config } from '../config.ts';
import { describeError } from '../logging/describe-error.ts';
import type { Logger } from '../logging/logger.ts';
import { CONFIG, LOGGER } from '../tokens.ts';

const PING_TIMEOUT_MS = 1_000;
const COUNT_TIMEOUT_MS = 100;
// A Redis that hangs answers none of them. Beyond this, commands fail at once and do not fill the memory.
const UNANSWERED_COMMANDS = 1_000;

/** An attempt counter: how often it was counted, and when it ends. */
export interface Counter {
  count: number;
  millisecondsLeft: number;
}

// One script is one atomic step, so there is never a counter without an expiry.
const COUNT = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
  return {count, redis.call('PTTL', KEYS[1])}`;

/** Redis is never an authority, so the API starts and works without it. */
@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly client;
  private reported = false;

  constructor(@Inject(CONFIG) config: Config, @Inject(LOGGER) private readonly logger: Logger) {
    this.client = createClient({
      url: config.redisUrl,
      disableOfflineQueue: true, // fail at once while disconnected, instead of waiting
      commandsQueueMaxLength: UNANSWERED_COMMANDS,
      socket: { connectTimeout: PING_TIMEOUT_MS },
    });
    this.client.on('ready', () => (this.reported = false));
    // The client retries by itself and reports every attempt; one line for each outage is enough.
    this.client.on('error', (error) => this.report(error));
  }

  onModuleInit(): void {
    this.client.connect().catch(() => undefined); // not awaited: it resolves only once Redis is up
  }

  async isUp(): Promise<boolean> {
    return within(PING_TIMEOUT_MS, this.client.ping()).then(() => true, () => false);
  }

  /** Counts one more, or returns undefined if Redis is down or slow. A slow Redis may still have counted it. */
  async count(key: string, lifetimeMs: number): Promise<Counter | undefined> {
    if (!this.client.isReady) return undefined;
    try {
      const answer = await within(COUNT_TIMEOUT_MS, this.client.eval(COUNT, { keys: [key], arguments: [String(lifetimeMs)] }));
      const [count, millisecondsLeft] = answer as [number, number];
      this.reported = false;
      return { count, millisecondsLeft };
    } catch (error) {
      this.report(error);
      return undefined;
    }
  }

  onApplicationShutdown(): void {
    if (this.client.isOpen) this.client.destroy();
  }

  private report(error: unknown): void {
    if (!this.reported) this.logger.warn({ error: describeError(error) }, 'Redis is unavailable');
    this.reported = true;
  }
}

function within<T>(milliseconds: number, answer: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${milliseconds} ms`)), milliseconds);
  });
  return Promise.race([answer, timeout]).finally(() => clearTimeout(timer));
}
