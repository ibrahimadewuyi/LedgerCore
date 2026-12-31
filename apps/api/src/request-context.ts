import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { clientAddress, type ExpressRequest } from './client-address.ts';
import type { Logger } from './logging/logger.ts';

interface RequestContext {
  requestId: string;
  ipAddress?: string;
  userAgent?: string;
}

const context = new AsyncLocalStorage<RequestContext>();

/** These describe the request being served, and are undefined outside one. */
export const currentRequestId = (): string | undefined => context.getStore()?.requestId;
export const currentIpAddress = (): string | undefined => context.getStore()?.ipAddress;
export const currentUserAgent = (): string | undefined => context.getStore()?.userAgent;

// Also the length of audit_logs.request_id.
const ACCEPTED = /^[A-Za-z0-9._-]{1,64}$/;
const USER_AGENT_LENGTH = 512; // of refresh_tokens.user_agent

/** Keeps a well-formed id from the caller. Callers can repeat an id, so it proves nothing. */
export function requestIdFrom(header: string | string[] | undefined): string {
  return typeof header === 'string' && ACCEPTED.test(header) ? header : randomUUID();
}

/** Must run before the body parser, so a malformed body also gets an id. */
export const requestContext = (logger: Logger) => (request: ExpressRequest, response: ServerResponse, next: () => void): void => {
  const requestId = requestIdFrom(request.headers['x-request-id']);
  response.setHeader('X-Request-Id', requestId);
  const { address, malformed } = clientAddress(request);
  const userAgent = request.headers['user-agent']?.slice(0, USER_AGENT_LENGTH) || undefined;
  context.run({ requestId, ipAddress: address, userAgent }, () => {
    if (malformed) logger.warn({ connection: address }, 'a trusted proxy sent an X-Forwarded-For that is not an IP address');
    next();
  });
};
