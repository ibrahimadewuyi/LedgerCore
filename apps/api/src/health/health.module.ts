import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.ts';
import { HealthController } from './health.controller.ts';
import { ReadinessService } from './readiness.service.ts';
import { RedisService } from './redis.service.ts';

@Module({ imports: [DatabaseModule], controllers: [HealthController], providers: [ReadinessService, RedisService] })
export class HealthModule {}
