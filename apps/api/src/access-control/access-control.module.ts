import { Module } from '@nestjs/common';
import { APP_GUARD, DiscoveryModule } from '@nestjs/core';
import { AuditModule } from '../audit/audit.module.ts';
import { AccessTokenGuard } from '../auth/access-token.guard.ts';
import { AuthModule } from '../auth/auth.module.ts';
import { DatabaseModule } from '../database/database.module.ts';
import { RateLimitModule } from '../rate-limit/rate-limit.module.ts';
import { AccountAccess } from './account-access.ts';
import { AdminWrites } from './admin-writes.ts';
import { RateLimitGuard } from './rate-limit.guard.ts';
import { RoleCheck } from './role-check.ts';
import { RoleGuard } from './role.guard.ts';
import { RouteAudienceCheck } from './route-audience-check.ts';

@Module({
  imports: [DatabaseModule, AuditModule, AuthModule, RateLimitModule, DiscoveryModule],
  providers: [
    // APP_GUARD applies to every route of the API. They run in this order.
    { provide: APP_GUARD, useClass: AccessTokenGuard },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: RoleGuard },
    RouteAudienceCheck,
    AccountAccess,
    RoleCheck,
    AdminWrites,
  ],
  exports: [AccountAccess, RoleCheck, AdminWrites],
})
export class AccessControlModule {}
