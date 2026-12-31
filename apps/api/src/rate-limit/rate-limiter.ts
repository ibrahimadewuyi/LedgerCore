import { Inject, Injectable } from '@nestjs/common';
import { ApiError } from '../errors/api-error.ts';
import type { Logger } from '../logging/logger.ts';
import { RedisService } from '../redis/redis.service.ts';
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
    let counter = await this.redis.count(key, WINDOW_MS);
    if (!counter) {
      if (limit.withoutRedis === 'allow') return;
      counter = this.memory.count(key);
    }
    if (counter.count <= limit.perMinute) return;
    // Logged and not audited: an attacker could fill a table that cannot be cleaned up.
    this.logger.warn({ limit: limit.name, ipAddress: currentIpAddress() }, 'rate limit reached');
    throw new RateLimitedError(Math.max(1, Math.ceil(counter.millisecondsLeft / 1_000)));
  }
}
