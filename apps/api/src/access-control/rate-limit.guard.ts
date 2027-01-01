import type { IncomingMessage } from 'node:http';
import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { callerOf } from '../auth/access-token.guard.ts';
import { LIMITS } from '../rate-limit/limits.ts';
import { RateLimiter } from '../rate-limit/rate-limiter.ts';
import { audienceOf } from './route-audience.ts';

/** Limits every route that needs a token, per user. Login, registration and refresh have limits of their own. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(private readonly limiter: RateLimiter) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (audienceOf(context.getHandler()) === 'PUBLIC') return true;
    const { method } = context.switchToHttp().getRequest<IncomingMessage>();
    await this.limiter.take(method === 'GET' ? LIMITS.readByUser : LIMITS.otherByUser, callerOf(context).userId);
    return true;
  }
}
