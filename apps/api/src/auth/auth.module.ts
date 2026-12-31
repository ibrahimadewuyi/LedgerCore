import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuditModule } from '../audit/audit.module.ts';
import { DatabaseModule } from '../database/database.module.ts';
import { RateLimitModule } from '../rate-limit/rate-limit.module.ts';
import { AccessTokenGuard } from './access-token.guard.ts';
import { AccessTokens } from './access-tokens.ts';
import { AuthController } from './auth.controller.ts';
import { AuthService } from './auth.service.ts';
import { PasswordHasher } from './password-hasher.ts';
import { RefreshTokens } from './refresh-tokens.ts';

@Module({
  imports: [DatabaseModule, AuditModule, RateLimitModule],
  controllers: [AuthController],
  // APP_GUARD applies to every route of the API, not only to this module's.
  providers: [AuthService, PasswordHasher, RefreshTokens, AccessTokens, { provide: APP_GUARD, useClass: AccessTokenGuard }],
})
export class AuthModule {}
