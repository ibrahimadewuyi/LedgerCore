import type { IncomingMessage, ServerResponse } from 'node:http';
import type { IssuedRefreshToken } from './refresh-tokens.ts';

const NAME = 'refresh_token';
const ATTRIBUTES = 'Path=/auth; HttpOnly; Secure; SameSite=Strict';

export function readRefreshCookie(request: IncomingMessage): string | undefined {
  const pairs = (request.headers.cookie ?? '').split(';').map((pair) => pair.trim());
  return pairs.find((pair) => pair.startsWith(`${NAME}=`))?.slice(NAME.length + 1);
}

/** Max-Age makes the browser keep it after it closes, for as long as the token is valid. */
export function setRefreshCookie(response: ServerResponse, { token, secondsLeft }: IssuedRefreshToken): void {
  response.setHeader('Set-Cookie', `${NAME}=${token}; Max-Age=${secondsLeft}; ${ATTRIBUTES}`);
}

export function clearRefreshCookie(response: ServerResponse): void {
  response.setHeader('Set-Cookie', `${NAME}=; Max-Age=0; ${ATTRIBUTES}`);
}
