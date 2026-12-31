// Calls the auth endpoints as a client, and arranges requests so that they really wait for each other.
import { randomInt, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { inTransaction } from '../../../../db/test/support/ledger.ts';
import { eventually, type Reply } from './api.ts';

export const PASSWORD = 'correct horse battery staple';

export interface AuthReply extends Reply {
  /** The Set-Cookie header, or null if the client's cookie does not change. */
  setCookie: string | null;
  /** The refresh token in it. */
  refreshToken: string;
}

type Request = (path: string, options: { method: 'POST'; body?: unknown; requestId?: string; headers?: Record<string, string> }) => Promise<Reply>;

/** Like most people on the internet, somebody whose address nobody else in the test has. */
export const someAddress = () => `100.${[0, 0, 0].map(() => randomInt(1, 255)).join('.')}`;

export class AuthClient {
  /** Without a fixed address, every request comes from another one, so no limit per address is reached. */
  constructor(private readonly request: Request, private readonly address: () => string = someAddress) {}

  /** The same client, calling from one address. */
  from = (address: string) => new AuthClient(this.request, () => address);

  register = (body: unknown, requestId?: string) => this.post('register', { body, requestId });
  login = (email: string, password = PASSWORD, requestId?: string) => this.post('login', { body: { email, password }, requestId });
  refresh = (token?: string, requestId?: string) => this.post('refresh', { token, requestId });
  logout = (token?: string, requestId?: string) => this.post('logout', { token, requestId });

  async newUser(password = PASSWORD): Promise<{ id: string; email: string }> {
    const reply = await this.register({ email: `${randomUUID()}@example.test`, password });
    if (reply.status !== 201) throw new Error(`registration gave ${reply.status}`);
    return reply.body as { id: string; email: string };
  }

  /** Logs in, which must succeed, and returns the refresh token. */
  async newSession(email: string): Promise<string> {
    return this.tokenOf(await this.login(email));
  }

  /** Refreshes, which must succeed, and returns the new token. */
  async nextToken(token: string): Promise<string> {
    return this.tokenOf(await this.refresh(token));
  }

  private tokenOf(reply: AuthReply): string {
    if (reply.status !== 200 || !reply.refreshToken) throw new Error(`expected a refresh token, got ${reply.status} ${reply.text}`);
    return reply.refreshToken;
  }

  private async post(path: string, options: { body?: unknown; token?: string; requestId?: string }): Promise<AuthReply> {
    const { body, token, requestId } = options;
    const headers = {
      'X-Forwarded-For': this.address(), ...(token !== undefined && { Cookie: `other=1; refresh_token=${token}` }),
    };
    const reply = await this.request(`/auth/${path}`, { method: 'POST', body, requestId, headers });
    const setCookie = reply.headers.get('set-cookie');
    return { ...reply, setCookie, refreshToken: /^refresh_token=([^;]*)/.exec(setCookie ?? '')?.[1] ?? '' };
  }
}

export interface TokenRow {
  id: string;
  family_id: string;
  used: boolean;
  revoked: boolean;
  replaced_by_id: string | null;
  expires_at: string;
}

export class TokenTable {
  constructor(private readonly admin: Client) {}

  async of(userId: string): Promise<TokenRow[]> {
    const { rows } = await this.admin.query<TokenRow>(
      `SELECT id, family_id, used_at IS NOT NULL AS used, revoked_at IS NOT NULL AS revoked, replaced_by_id, expires_at::text
       FROM refresh_tokens WHERE user_id = $1 ORDER BY created_at`, [userId],
    );
    return rows;
  }

  live = async (userId: string) => (await this.of(userId)).filter((row) => !row.used && !row.revoked);

  /** Changes the row of this token as an administrator, for example to move its times into the past. */
  async set(token: string, assignment: string): Promise<void> {
    const { rowCount } = await this.admin.query(
      `UPDATE refresh_tokens SET ${assignment} WHERE token_hash = sha256(convert_to($1, 'UTF8'))`, [token],
    );
    if (rowCount !== 1) throw new Error('no such refresh token');
  }

  usedSecondsAgo = (token: string, seconds: number) =>
    this.set(token, `used_at = clock_timestamp() - make_interval(secs => ${seconds})`);
}

/** Waits until exactly this many sessions of the database are really blocked by a lock. */
export async function untilWaiting(admin: Client, sessions: number): Promise<void> {
  let seen = -1;
  const waiting = async () => {
    const { rows } = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND cardinality(pg_blocking_pids(pid)) > 0`,
    );
    seen = rows[0].n;
    return seen === sessions;
  };
  // Shorter than the server's lock_timeout of 3 seconds, so a failure here says what happened.
  await eventually(`${sessions} sessions wait for a lock`, waiting, 2_000).catch((error: Error) => {
    throw new Error(`${error.message}, but ${seen} did`);
  });
}

/**
 * Holds a lock, starts the two operations, releases the lock only when both are waiting, and returns their
 * results. PostgreSQL serves a row's waiters in order, so `first` also goes first.
 */
export async function race<A, B>(
  holder: Client, admin: Client, lock: string, first: () => Promise<A>, second: () => Promise<B>,
): Promise<[A, B]> {
  await holder.query('BEGIN');
  await holder.query(lock);
  const started: Promise<unknown>[] = [];
  try {
    const a = first();
    started.push(a);
    await untilWaiting(admin, 1);
    const b = second();
    started.push(b);
    await untilWaiting(admin, 2);
    await holder.query('COMMIT');
    return [await a, await b];
  } finally {
    await holder.query('ROLLBACK'); // only a warning after COMMIT
    await Promise.allSettled(started);
  }
}

/** Both operations wait before they hold anything. */
export const beforeTheUserLock = (userId: string) => `SELECT FROM users WHERE id = '${userId}' FOR NO KEY UPDATE`;
/** The first operation waits in the middle: it holds its row locks, but cannot write to refresh_tokens yet. */
export const BEFORE_THE_FIRST_WRITE = 'LOCK TABLE refresh_tokens IN SHARE MODE';

/** Runs `request` against a change to its user that has begun but not committed. */
export async function during<T>(
  owner: Client, admin: Client, userId: string, change: () => Promise<unknown>, request: () => Promise<T>,
): Promise<T> {
  let reply: Promise<T> | undefined;
  try {
    await inTransaction(owner, async () => {
      await owner.query(beforeTheUserLock(userId));
      reply = request();
      await untilWaiting(admin, 1);
      await change();
    });
  } catch (error) {
    await reply?.catch(() => undefined);
    throw error;
  }
  return reply!;
}
