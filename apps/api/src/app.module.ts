import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AccessControlModule } from './access-control/access-control.module.ts';
import { AccountsModule } from './accounts/accounts.module.ts';
import { AuditModule } from './audit/audit.module.ts';
import { AuthModule } from './auth/auth.module.ts';
import type { Config } from './config.ts';
import { DatabaseModule } from './database/database.module.ts';
import { DatabaseErrorMapper } from './errors/database-error-mapper.ts';
import { ErrorFilter } from './errors/error.filter.ts';
import { HealthModule } from './health/health.module.ts';
import type { Logger } from './logging/logger.ts';
import { CONFIG, LOGGER } from './tokens.ts';

@Module({})
export class AppModule {
  static register(config: Config, logger: Logger): DynamicModule {
    return {
      module: AppModule,
      global: true, // so every module can inject what is exported below
      imports: [DatabaseModule, AuditModule, AuthModule, AccessControlModule, AccountsModule, HealthModule],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: LOGGER, useValue: logger },
        DatabaseErrorMapper,
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
      exports: [CONFIG, LOGGER, DatabaseErrorMapper],
    };
  }
}
