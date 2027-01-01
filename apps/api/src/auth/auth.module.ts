import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.ts';
import { DatabaseModule } from '../database/database.module.ts';
import { RateLimitModule } from '../rate-limit/rate-limit.module.ts';
import { AccessTokens } from './access-tokens.ts';
import { AuthController } from './auth.controller.ts';
import { AuthService } from './auth.service.ts';
import { PasswordHasher } from './password-hasher.ts';
import { RefreshTokens } from './refresh-tokens.ts';

@Module({
  imports: [DatabaseModule, AuditModule, RateLimitModule],
  controllers: [AuthController],
  providers: [AuthService, PasswordHasher, RefreshTokens, AccessTokens],
  exports: [AccessTokens],
})
export class AuthModule {}
