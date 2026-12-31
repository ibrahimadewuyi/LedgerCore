import type { IncomingMessage } from 'node:http';
import {
  type CanActivate, createParamDecorator, type ExecutionContext, Injectable, SetMetadata, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AccessTokens, type Caller } from './access-tokens.ts';

const PUBLIC = 'auth:public';

/** Lets callers in without a token. Mark each route, not a class: a route added later must not become public. */
export const Public = () => SetMetadata(PUBLIC, true);

type AuthenticatedRequest = IncomingMessage & { caller?: Caller };

/** The caller of a route that needs a token. */
export const CurrentCaller = createParamDecorator((_: unknown, context: ExecutionContext): Caller => {
  const { caller } = context.switchToHttp().getRequest<AuthenticatedRequest>();
  if (!caller) throw new Error('CurrentCaller was used on a public route');
  return caller;
});

/** Covers every route, so a forgotten mark blocks callers and does not let them in. */
@Injectable()
export class AccessTokenGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly tokens: AccessTokens) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [context.getHandler(), context.getClass()])) return true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = /^Bearer ([\w.-]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    request.caller = token === undefined ? undefined : await this.tokens.verify(token);
    if (!request.caller) throw new UnauthorizedException();
    return true;
  }
}
