import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.ts';
import { callerOf } from '../auth/access-token.guard.ts';
import type { Caller } from '../auth/access-tokens.ts';
import type { ExpressRequest } from '../client-address.ts';
import { ForbiddenError, type ForbiddenReason } from './forbidden-error.ts';
import { RoleCheck } from './role-check.ts';
import { audienceOf } from './route-audience.ts';

/** The last guard, because it may query the database. */
@Injectable()
export class RoleGuard implements CanActivate {
  constructor(private readonly roles: RoleCheck, private readonly audit: AuditService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const audience = audienceOf(context.getHandler());
    if (audience === 'PUBLIC') return true;
    const caller = callerOf(context);
    const reason = await this.refusalOf(audience, caller);
    if (!reason) return true;
    const { method, route } = context.switchToHttp().getRequest<ExpressRequest>();
    await this.audit.recordRefusal({
      actorType: 'USER',
      actorId: caller.userId,
      action: 'route.access',
      resourceType: 'route',
      outcome: 'DENIED',
      metadata: { reason, route: `${method} ${route?.path}` }, // the pattern, not what the caller typed
    });
    throw new ForbiddenError(reason);
  }

  private async refusalOf(audience: 'CUSTOMER' | 'ADMIN' | undefined, caller: Caller): Promise<ForbiddenReason | undefined> {
    if (audience === 'ADMIN') return this.roles.refusalOf(caller);
    if (audience === 'CUSTOMER') return caller.role === 'CUSTOMER' ? undefined : 'WRONG_ROLE';
    return 'ROUTE_NOT_MARKED'; // the start-up check should have found it
  }
}
