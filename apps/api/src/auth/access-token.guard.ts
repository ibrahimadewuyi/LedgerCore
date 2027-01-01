import type { IncomingMessage } from 'node:http';
import { type CanActivate, createParamDecorator, type ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { audienceOf } from '../access-control/route-audience.ts';
import { AccessTokens, type Caller } from './access-tokens.ts';

type AuthenticatedRequest = IncomingMessage & { caller?: Caller };

export function callerOf(context: ExecutionContext): Caller {
  const { caller } = context.switchToHttp().getRequest<AuthenticatedRequest>();
  if (!caller) throw new Error('a public route has no caller');
  return caller;
}

/** The caller of a route that needs a token. */
export const CurrentCaller = createParamDecorator((_: unknown, context: ExecutionContext): Caller => callerOf(context));

/** Covers every route, so a forgotten mark blocks callers and does not let them in. */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(private readonly tokens: AccessTokens) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (audienceOf(context.getHandler()) === 'PUBLIC') return true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = /^Bearer ([\w.-]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    request.caller = token === undefined ? undefined : await this.tokens.verify(token);
    if (!request.caller) throw new UnauthorizedException();
    return true;
  }
}
