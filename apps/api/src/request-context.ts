import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const context = new AsyncLocalStorage<{ requestId: string }>();

/** The id of the request being served, or undefined outside one. */
export const currentRequestId = (): string | undefined => context.getStore()?.requestId;

// Also the length of audit_logs.request_id.
const ACCEPTED = /^[A-Za-z0-9._-]{1,64}$/;

/** Keeps a well-formed id from the caller. Callers can repeat an id, so it proves nothing. */
export function requestIdFrom(header: string | string[] | undefined): string {
  return typeof header === 'string' && ACCEPTED.test(header) ? header : randomUUID();
}

/** Must run before the body parser, so a malformed body also gets an id. */
export function requestContext(request: IncomingMessage, response: ServerResponse, next: () => void): void {
  const requestId = requestIdFrom(request.headers['x-request-id']);
  response.setHeader('X-Request-Id', requestId);
  context.run({ requestId }, next);
}
