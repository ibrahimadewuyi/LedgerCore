// A4, A16 and A17, with every call to the Argon2 package recorded. The checks themselves are real.
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import * as argon2 from '@node-rs/argon2';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import type { RunningApi } from './support/api.ts';
import type { AuthClient as Auth, AuthReply } from './support/auth.ts';

const CURRENT = '$argon2id$v=19$m=19456,t=2,p=1$';

const calls: { operation: 'hash' | 'verify'; settings?: string }[] = [];
/** The hash of every check, in order. */
const verified: string[] = [];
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
  verify: (hash: string, password: string) => {
    verified.push(hash);
    return recorded('verify', settingsOf(hash), () => argon2.verify(hash, password));
  },
}));
const { eventually, startApi } = await import('./support/api.ts');
const { AuthClient, beforeTheUserLock, during, PASSWORD, race, TokenTable, untilWaiting } = await import('./support/auth.ts');

// The LLD's numbers, not the code's, so that changing the code fails here.
const RUNNING_LIMIT = 4;
const WAITING_LIMIT = 40;

describeWithDatabase('password checks', (db) => {
  let admin: Client;
  let owner: Client;
  let api: RunningApi;
  let auth: Auth;
  beforeAll(async () => {
    [admin, owner] = [await db.connect(), await db.connect('ledgercore_owner')];
    api = await startApi(db.server.url('ledgercore_api', db.name));
    auth = new AuthClient((path, options) => api.request(path, options));
  });
  afterAll(() => api.close());

  const hashOf = async (id: string) =>
    (await admin.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [id])).rows[0].password_hash;

  test('A4: unknown email, wrong password and disabled user cannot be told apart', async () => {
    const [user, disabled] = [await auth.newUser(), await auth.newUser()];
    await owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [disabled.id]);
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

  describe('A17: the hash changes while a login waits for the lock', () => {
    const OLD = { memoryCost: 8_192, timeCost: 1, parallelism: 1 };
    const store = (client: Client, id: string, hash: string) =>
      client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [id, hash]);
    const outcomes = async (requestId: string) =>
      (await admin.query<{ outcome: string; reason: string | null }>(
        `SELECT outcome, metadata->>'reason' AS reason FROM audit_logs WHERE request_id = $1`, [requestId],
      )).rows;
    const tokensOf = (id: string) => new TokenTable(admin).of(id);

    test('two logins with an older setting both succeed, and one new hash is stored', async () => {
      const user = await auth.newUser();
      const old = await argon2.hash(PASSWORD, OLD);
      await store(admin, user.id, old);
      verified.length = 0;
      const replies = await race(owner, admin, beforeTheUserLock(user.id),
        () => auth.login(user.email, PASSWORD, 'older-1'), () => auth.login(user.email, PASSWORD, 'older-2'));
      expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
      // The second login checked the hash that the first one stored, and left it there.
      const stored = await hashOf(user.id);
      expect(stored).toContain(CURRENT);
      expect(verified).toEqual([old, old, stored]);
      const live = await new TokenTable(admin).live(user.id);
      expect(new Set(live.map((row) => row.family_id)).size).toBe(2);
      for (const id of ['older-1', 'older-2']) expect(await outcomes(id)).toEqual([{ outcome: 'SUCCESS', reason: null }]);
    });

    test('a different password gives 401 and one row, which says that the password is wrong', async () => {
      const user = await auth.newUser();
      const [before, changed] = [await hashOf(user.id), await argon2.hash('another password')];
      verified.length = 0;
      const reply = await during(owner, admin, user.id, () => store(owner, user.id, changed),
        () => auth.login(user.email, PASSWORD, 'different'));
      expect([reply.status, reply.body.code]).toEqual([401, 'INVALID_CREDENTIALS']);
      expect(verified).toEqual([before, changed]);
      expect(await outcomes('different')).toEqual([{ outcome: 'DENIED', reason: 'WRONG_PASSWORD' }]);
      expect(await tokensOf(user.id)).toEqual([]);
    });

    test('a user disabled at the same time is refused as disabled, without a restart', async () => {
      const user = await auth.newUser();
      const changed = await argon2.hash(PASSWORD);
      verified.length = 0;
      const reply = await during(owner, admin, user.id, async () => {
        await store(owner, user.id, changed);
        await owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [user.id]);
      }, () => auth.login(user.email, PASSWORD, 'disabled-too'));
      expect(reply.status).toBe(401);
      expect(verified).toHaveLength(1);
      expect(await outcomes('disabled-too')).toEqual([{ outcome: 'DENIED', reason: 'USER_DISABLED' }]);
    });

    test('a second change gives 401 without a third attempt, even for the same password', async () => {
      const user = await auth.newUser();
      const hashes = [await hashOf(user.id), await argon2.hash(PASSWORD), await argon2.hash(PASSWORD)];
      verified.length = 0;
      let open = () => {};
      let login: Promise<AuthReply> | undefined;
      try {
        await during(owner, admin, user.id, async () => {
          await store(owner, user.id, hashes[1]);
          gate = new Promise((resolve) => (open = resolve)); // stops the restart at its password check
        }, () => {
          login = auth.login(user.email, PASSWORD, 'twice');
          return Promise.resolve();
        });
        await eventually('the restarted login checks the password', () => verified.length === 2);
        // The check runs outside a transaction: nothing holds the user, so this gets the lock at once.
        await owner.query('BEGIN');
        await owner.query(`${beforeTheUserLock(user.id)} NOWAIT`);
        open();
        await untilWaiting(admin, 1);
        await store(owner, user.id, hashes[2]);
        await owner.query('COMMIT');
        const reply = await login!;
        expect([reply.status, reply.body.code]).toEqual([401, 'INVALID_CREDENTIALS']);
      } finally {
        open();
        await owner.query('ROLLBACK'); // only a warning after COMMIT
        await login?.catch(() => undefined);
      }
      expect(verified).toEqual(hashes.slice(0, 2));
      expect(await outcomes('twice')).toEqual([{ outcome: 'DENIED', reason: 'PASSWORD_CHANGED' }]);
      expect(await tokensOf(user.id)).toEqual([]);
    });
  });

  test('A16: beyond the limit logins get 503, health checks keep answering, and the rest finish', async () => {
    // Two users, because one email may be tried only 30 times a minute.
    const users = [await auth.newUser(), await auth.newUser()];
    const accepted = RUNNING_LIMIT + WAITING_LIMIT;
    const extra = 6;
    let open = () => {};
    gate = new Promise((resolve) => (open = resolve));
    [calls.length, mostRunning] = [0, 0];
    const replies: AuthReply[] = [];
    const all = Array.from({ length: accepted + extra }, (_, i) =>
      auth.login(users[i % 2].email, 'wrong password').then((reply) => replies.push(reply)));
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
    for (const { id, email } of users) {
      expect(await new TokenTable(admin).of(id)).toEqual([]);
      expect((await auth.login(email)).status).toBe(200); // every place was given back
    }
  });
});
