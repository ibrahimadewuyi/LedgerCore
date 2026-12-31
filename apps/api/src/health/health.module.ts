import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.ts';
import { RedisModule } from '../redis/redis.module.ts';
import { HealthController } from './health.controller.ts';
import { ReadinessService } from './readiness.service.ts';

@Module({ imports: [DatabaseModule, RedisModule], controllers: [HealthController], providers: [ReadinessService] })
export class HealthModule {}
