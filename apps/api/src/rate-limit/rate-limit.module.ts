import { Module } from '@nestjs/common';
import { RedisModule } from '../redis/redis.module.ts';
import { RateLimiter } from './rate-limiter.ts';

@Module({ imports: [RedisModule], providers: [RateLimiter], exports: [RateLimiter] })
export class RateLimitModule {}
