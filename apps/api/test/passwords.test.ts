// A4 and A16, with every call to the Argon2 package recorded. The checks themselves are real.
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import * as argon2 from '@node-rs/argon2';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import type { RunningApi } from './support/api.ts';
import type { AuthClient as Auth, AuthReply } from './support/auth.ts';

const CURRENT = '$argon2id$v=19$m=19456,t=2,p=1$';

const calls: { operation: 'hash' | 'verify'; settings?: string }[] = [];
let running = 0;
let mostRunning = 0;
/** Holds every check back while it is unresolved. */
let gate = Promise.resolve();

async function recorded<T>(operation: 'hash' | 'verify', settings: string | undefined, work: () => Promise<T>): Promise<T> {
  calls.push({ operation, settings });
  mostRunning = Math.max(mostRunning, ++running);
  try {
    await gate;
    return await work();
  } finally {
    running--;
  }
}
const settingsOf = (hash: string) => /^\$argon2\w+\$v=\d+\$[^$]+\$/.exec(hash)?.[0];

// Before the API is imported, so that it gets these functions.
jest.unstable_mockModule('@node-rs/argon2', () => ({
  parseOptions: argon2.parseOptions,
  hash: (password: string, options?: argon2.Options) => recorded('hash', undefined, () => argon2.hash(password, options)),
  verify: (hash: string, password: string) => recorded('verify', settingsOf(hash), () => argon2.verify(hash, password)),
}));
const { eventually, startApi } = await import('./support/api.ts');
const { AuthClient, PASSWORD, TokenTable } = await import('./support/auth.ts');

// The LLD's numbers, not the code's, so that changing the code fails here.
const RUNNING_LIMIT = 4;
const WAITING_LIMIT = 40;

describeWithDatabase('password checks', (db) => {
  let admin: Client;
  let api: RunningApi;
  let auth: Auth;
  beforeAll(async () => {
    admin = await db.connect();
    api = await startApi(db.server.url('ledgercore_api', db.name));
    auth = new AuthClient((path, options) => api.request(path, options));
  });
  afterAll(() => api.close());

  const hashOf = async (id: string) =>
    (await admin.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [id])).rows[0].password_hash;

  test('A4: unknown email, wrong password and disabled user cannot be told apart', async () => {
    const [user, disabled] = [await auth.newUser(), await auth.newUser()];
    await (await db.connect('ledgercore_owner')).query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [disabled.id]);
    const typed = `${randomUUID()}@example.test`;
    const attempts: [email: string, password: string, reason: string, userId: string | null][] = [
      [typed, PASSWORD, 'UNKNOWN_EMAIL', null],
      [user.email, 'wrong password', 'WRONG_PASSWORD', user.id],
      [disabled.email, PASSWORD, 'USER_DISABLED', disabled.id],
      [disabled.email, 'wrong password', 'WRONG_PASSWORD', disabled.id],
    ];
    const visible = ({ status, text, headers }: AuthReply) =>
      ({ status, text, headers: [...headers].filter(([name]) => name !== 'date') });
    const seen: ReturnType<typeof visible>[] = [];
    for (const [email, password] of attempts) {
      calls.length = 0;
      seen.push(visible(await auth.login(email, password, 'the-same')));
      expect(calls).toEqual([{ operation: 'verify', settings: CURRENT }]);
    }
    expect(seen[0]).toMatchObject({ status: 401, text: expect.stringContaining('INVALID_CREDENTIALS') as unknown });
    expect(seen).toEqual(attempts.map(() => seen[0]));

    const { rows } = await admin.query(
      `SELECT actor_type, actor_id, action, resource_id, outcome, metadata FROM audit_logs WHERE request_id = 'the-same' ORDER BY created_at`,
    );
    expect(rows).toEqual(attempts.map(([, , reason, resource_id]) =>
      ({ actor_type: 'ANONYMOUS', actor_id: null, action: 'auth.login', resource_id, outcome: 'DENIED', metadata: { reason } })));

    // Control: with the right password the same user gets in.
    calls.length = 0;
    expect((await auth.login(user.email, PASSWORD)).status).toBe(200);
    expect(calls).toEqual([{ operation: 'verify', settings: CURRENT }]);
  });

  test('a login with an older setting stores a new hash, once', async () => {
    const user = await auth.newUser();
    expect(await hashOf(user.id)).toContain(CURRENT);
    const old = await argon2.hash(PASSWORD, { memoryCost: 8_192, timeCost: 1, parallelism: 1 });
    await admin.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, old]);
    expect((await auth.login(user.email, 'wrong password')).status).toBe(401);
    expect(await hashOf(user.id)).toBe(old);

    expect((await auth.login(user.email)).status).toBe(200);
    const renewed = await hashOf(user.id);
    expect(renewed).toContain(CURRENT);
    expect((await auth.login(user.email)).status).toBe(200);
    expect(await hashOf(user.id)).toBe(renewed);
  });

  test('A16: beyond the limit logins get 503, health checks keep answering, and the rest finish', async () => {
    const user = await auth.newUser();
    const accepted = RUNNING_LIMIT + WAITING_LIMIT;
    const extra = 6;
    let open = () => {};
    gate = new Promise((resolve) => (open = resolve));
    [calls.length, mostRunning] = [0, 0];
    const replies: AuthReply[] = [];
    const all = Array.from({ length: accepted + extra }, () =>
      auth.login(user.email, 'wrong password').then((reply) => replies.push(reply)));
    try {
      await eventually('the extra logins are refused', () => replies.length >= extra);
      expect(replies.map((reply) => [reply.status, reply.body.code])).toEqual(replies.map(() => [503, 'SERVICE_UNAVAILABLE']));
      expect(running).toBe(RUNNING_LIMIT);
      expect((await api.request('/health/live')).status).toBe(200);
      expect((await api.request('/health/ready')).status).toBe(200);
      expect((await auth.register({ email: `${randomUUID()}@example.test`, password: PASSWORD })).status).toBe(503);
      expect(replies).toHaveLength(extra); // the others are still waiting
    } finally {
      open();
    }
    // Now the real checks run, and health checks answer before they are done.
    expect((await api.request('/health/live')).status).toBe(200);
    expect(replies.length).toBeLessThan(accepted + extra);
    await Promise.all(all);
    expect(replies.filter((reply) => reply.status === 503)).toHaveLength(extra);
    expect(replies.filter((reply) => reply.status === 401)).toHaveLength(accepted);
    expect([calls.length, mostRunning]).toEqual([accepted, RUNNING_LIMIT]);
    expect(await new TokenTable(admin).of(user.id)).toEqual([]);
    // Every place was given back.
    expect((await auth.login(user.email)).status).toBe(200);
  });
});
