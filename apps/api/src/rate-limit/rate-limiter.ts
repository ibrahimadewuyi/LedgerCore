import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../errors/api-error.ts';
import type { Logger } from '../logging/logger.ts';
import { type Counter, RedisService } from '../redis/redis.service.ts';
import { currentIpAddress } from '../request-context.ts';
import { LOGGER } from '../tokens.ts';
import { type Limit, WINDOW_MS } from './limits.ts';
import { MemoryCounters } from './memory-counters.ts';

export class RateLimitedError extends ApiError {
  constructor(retryAfterSeconds: number) {
    super(429, 'RATE_LIMITED', 'Too many requests. Try again later.', retryAfterSeconds);
  }
}

@Injectable()
export class RateLimiter {
  private readonly memory = new MemoryCounters();

  constructor(private readonly redis: RedisService, @Inject(LOGGER) private readonly logger: Logger) {}

  /**
   * Counts one attempt and throws if it is over the limit. The subject becomes part of a Redis key, so it never
   * contains what a caller typed: hash that first.
   */
  async take(limit: Limit, subject: string): Promise<void> {
    const key = `rate:${limit.name}:${subject}`;
    const counters = limit.countedIn === 'Redis only' ? await this.countInRedis(key) : await this.countInBoth(key);
    const over = counters.filter(({ count }) => count > limit.perMinute); // the higher count decides
    if (over.length === 0) return;
    // Logged and not audited: an attacker could fill a table that cannot be cleaned up.
    this.logger.warn({ limit: limit.name, ipAddress: currentIpAddress() }, 'rate limit reached');
    const millisecondsLeft = Math.max(...over.map((counter) => counter.millisecondsLeft));
    throw new RateLimitedError(Math.max(1, Math.ceil(millisecondsLeft / 1_000)));
  }

  /** Empty if Redis is down or late. */
  private async countInRedis(key: string): Promise<Counter[]> {
    const counter = await this.redis.count(key, WINDOW_MS);
    return counter ? [counter] : [];
  }

  /**
   * Memory comes first, before Redis can be late: a late answer does not mean that Redis did not count, so memory
   * must already know the real number. Redis adds what the other copies of the API counted.
   */
  private async countInBoth(key: string): Promise<Counter[]> {
    const inMemory = this.memory.count(key);
    const inRedis = await this.countInRedis(key);
    // Memory is full and does not know this subject. Refusing it would let a flood of made-up emails lock out others.
    if (inMemory.count === Infinity && inRedis.length > 0) return inRedis;
    return [inMemory, ...inRedis];
  }
}
