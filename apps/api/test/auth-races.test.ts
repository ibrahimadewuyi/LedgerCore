// A5, A7, A8 and A10. Each race holds a lock until both sessions are seen waiting, so the order is certain.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { fund, inTransaction, openAccount, transfer } from '../../../db/test/support/ledger.ts';
import { sqlstate } from '../../../db/test/support/server.ts';
import { TransactionRunner } from '../src/database/transaction-runner.ts';
import { type RunningApi, startApi } from './support/api.ts';
import { AuthClient, BEFORE_THE_FIRST_WRITE, beforeTheUserLock, race, TokenTable, untilWaiting } from './support/auth.ts';

describeWithDatabase('races between refresh, reuse, logout, login and disabling', (db) => {
  let admin: Client;
  let owner: Client;
  let holder: Client;
  let api: RunningApi;
  let auth: AuthClient;
  let tokens: TokenTable;
  beforeAll(async () => {
    admin = await db.connect();
    [owner, holder] = [await db.connect('ledgercore_owner'), await db.connect('ledgercore_owner')];
    api = await startApi(db.server.url('ledgercore_api', db.name));
    auth = new AuthClient((path, options) => api.request(path, options));
    tokens = new TokenTable(admin);
  });
  afterAll(() => api.close());

  /** What a later feature will do. The API has no grant for it yet, so the database owner does it. */
  const lockUser = (id: string) => owner.query('SELECT FROM users WHERE id = $1 FOR NO KEY UPDATE', [id]);
  const disableLocked = async (id: string) => {
    await owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [id]);
    await owner.query('UPDATE refresh_tokens SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
  };
  const disable = (id: string) =>
    inTransaction(owner, async () => {
      await lockUser(id);
      await disableLocked(id);
    });
  /** Runs `request` against a change to its user that has begun but not committed. */
  async function during<T>(id: string, change: () => Promise<unknown>, request: () => Promise<T>): Promise<T> {
    let reply: Promise<T> | undefined;
    try {
      await inTransaction(owner, async () => {
        await lockUser(id);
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

  const LOCKS: [string, (userId: string) => string][] = [
    ['both wait for the user', beforeTheUserLock],
    ['the second arrives while the first is writing', () => BEFORE_THE_FIRST_WRITE],
  ];

  describe.each(LOCKS)('when %s', (_, lock) => {
    test('A5: two refreshes with one token give one 200 and one 409, and the new token works', async () => {
      const user = await auth.newUser();
      const token = await auth.newSession(user.email);
      const [first, second] = await race(holder, admin, lock(user.id), () => auth.refresh(token), () => auth.refresh(token));
      expect([first.status, second.status, second.body.code]).toEqual([200, 409, 'REFRESH_ALREADY_USED']);
      expect([second.setCookie, second.headers.get('retry-after')]).toEqual([null, '1']);
      expect(await tokens.of(user.id)).toHaveLength(2);
      expect(await tokens.live(user.id)).toHaveLength(1);
      expect((await auth.refresh(first.refreshToken)).status).toBe(200);
    });

    async function reusable() {
      const user = await auth.newUser();
      const old = await auth.newSession(user.email);
      const newest = await auth.nextToken(old);
      await tokens.usedSecondsAgo(old, 60);
      return { user, old, newest };
    }

    test('A7: reuse before a refresh of the newest token leaves no live token', async () => {
      const { user, old, newest } = await reusable();
      const [reuse, refresh] = await race(holder, admin, lock(user.id), () => auth.refresh(old), () => auth.refresh(newest));
      expect([reuse.status, refresh.status]).toEqual([401, 401]);
      expect(await tokens.live(user.id)).toEqual([]);
    });

    test('A7: reuse after a refresh of the newest token leaves no live token', async () => {
      const { user, old, newest } = await reusable();
      const [refresh, reuse] = await race(holder, admin, lock(user.id), () => auth.refresh(newest), () => auth.refresh(old));
      expect(await tokens.live(user.id)).toEqual([]);
      expect([refresh.status, reuse.status]).toEqual([200, 401]);
      expect((await auth.refresh(refresh.refreshToken)).status).toBe(401);
    });

    test('A8: logout before a refresh leaves no live token', async () => {
      const user = await auth.newUser();
      const token = await auth.newSession(user.email);
      const [logout, refresh] = await race(holder, admin, lock(user.id), () => auth.logout(token), () => auth.refresh(token));
      expect([logout.status, refresh.status]).toEqual([204, 401]);
      expect(await tokens.live(user.id)).toEqual([]);
    });

    test('A8: logout after a refresh with the same token also ends the new one', async () => {
      const user = await auth.newUser();
      const token = await auth.newSession(user.email);
      const [refresh, logout] = await race(holder, admin, lock(user.id), () => auth.refresh(token), () => auth.logout(token));
      expect(await tokens.live(user.id)).toEqual([]);
      expect([refresh.status, logout.status]).toEqual([200, 204]);
    });

    test.each(['logout', 'login'])('A8: logout racing with a new login, %s first, ends only its own login', async (order) => {
      const user = await auth.newUser();
      const token = await auth.newSession(user.email);
      const [family] = await tokens.of(user.id);
      const [out, login] = [() => auth.logout(token), () => auth.login(user.email)];
      const replies = order === 'logout'
        ? await race(holder, admin, lock(user.id), out, login)
        : (await race(holder, admin, lock(user.id), login, out)).reverse();
      expect(replies.map((reply) => reply.status)).toEqual([204, 200]);
      const live = await tokens.live(user.id);
      expect(live).toHaveLength(1);
      expect(live[0].family_id).not.toBe(family.family_id);
    });

    test.each(['refresh', 'login'] as const)('A8: disabling after a %s leaves no live token', async (kind) => {
      const user = await auth.newUser();
      const token = await auth.newSession(user.email);
      const [reply] = await race(holder, admin, lock(user.id),
        () => (kind === 'refresh' ? auth.refresh(token) : auth.login(user.email)), () => disable(user.id));
      expect(reply.status).toBe(200); // it was first
      expect(await tokens.of(user.id)).toHaveLength(2);
      expect(await tokens.live(user.id)).toEqual([]);
    });
  });

  test.each([['refresh', 'INVALID_REFRESH_TOKEN'], ['login', 'INVALID_CREDENTIALS']] as const)(
    'A8: disabling before a %s leaves no live token', async (kind, code) => {
      const user = await auth.newUser();
      const token = await auth.newSession(user.email);
      // The login has already checked the password and the status it read before the lock.
      const reply = await during(user.id, () => disableLocked(user.id),
        () => (kind === 'refresh' ? auth.refresh(token) : auth.login(user.email)));
      expect([reply.status, reply.body.code]).toEqual([401, code]);
      expect(await tokens.of(user.id)).toHaveLength(1);
      expect(await tokens.live(user.id)).toEqual([]);
    },
  );

  test('a login whose password changes while it waits is refused', async () => {
    const [user, other] = [await auth.newUser(), await auth.newUser('another password')];
    const id = randomUUID();
    const reply = await during(user.id,
      () => owner.query('UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE id = $2) WHERE id = $1', [user.id, other.id]),
      () => auth.login(user.email, undefined, id));
    expect([reply.status, reply.body.code]).toEqual([401, 'INVALID_CREDENTIALS']);
    expect(await tokens.of(user.id)).toEqual([]);
    const { rows } = await admin.query('SELECT outcome, metadata FROM audit_logs WHERE request_id = $1', [id]);
    expect(rows).toEqual([{ outcome: 'DENIED', metadata: { reason: 'PASSWORD_CHANGED' } }]);
  });

  test('the 10 seconds end at the moment of the check, not at the start of the transaction', async () => {
    const user = await auth.newUser();
    const token = await auth.newSession(user.email);
    await auth.nextToken(token);
    const reply = await during(user.id, async () => {
      // The refresh is waiting. When its transaction began, these 10 seconds had not passed; now they have.
      const { rows } = await admin.query<{ started: string }>(
        `SELECT xact_start::text AS started FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      await tokens.set(token, `used_at = '${rows[0].started}'::timestamptz - interval '9.999 seconds'`);
      const { rows: clock } = await admin.query<{ later: boolean }>(
        `SELECT clock_timestamp() > $1::timestamptz + interval '1 millisecond' AS later`, [rows[0].started],
      );
      expect(clock).toEqual([{ later: true }]);
    }, () => auth.refresh(token));
    expect(reply.status).toBe(401);
    expect(await tokens.live(user.id)).toEqual([]);
  });

  test('used_at is the moment of use, not the start of the transaction', async () => {
    const user = await auth.newUser();
    const token = await auth.newSession(user.email);
    let released = '';
    const reply = await during(user.id, async () => {
      released = (await admin.query<{ t: string }>('SELECT clock_timestamp()::text AS t')).rows[0].t;
    }, () => auth.refresh(token));
    expect(reply.status).toBe(200);
    const { rows } = await admin.query(
      'SELECT used_at > $2::timestamptz AS after FROM refresh_tokens WHERE user_id = $1 AND used_at IS NOT NULL', [user.id, released],
    );
    expect(rows).toEqual([{ after: true }]);
  });

  test('A10: a transfer that refers to the user does not wait for a running refresh', async () => {
    const user = await auth.newUser();
    const token = await auth.newSession(user.email);
    const client = await db.connect('ledgercore_api');
    const [a, b] = [await openAccount(client, user.id), await openAccount(client, user.id)];
    await inTransaction(client, () => fund(client, 'DEPOSIT', a, user.id, 1_000n));
    await client.query(`SET lock_timeout = '500ms'`);
    const pay = () => inTransaction(client, () => transfer(client, a, b, user.id, 100n));

    // Control: the foreign key check does wait for a stronger lock, so this test could fail.
    await inTransaction(owner, async () => {
      await owner.query('SELECT FROM users WHERE id = $1 FOR UPDATE', [user.id]);
      expect(await sqlstate(pay())).toBe('55P03');
    });

    let refresh: ReturnType<typeof auth.refresh> | undefined;
    try {
      await inTransaction(owner, async () => {
        await owner.query(BEFORE_THE_FIRST_WRITE);
        refresh = auth.refresh(token);
        await untilWaiting(admin, 1);
        // The refresh holds the user: another session cannot take the same lock.
        expect(await sqlstate(admin.query('SELECT FROM users WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [user.id]))).toBe('55P03');
        await pay();
        await untilWaiting(admin, 1); // still running
      });
    } finally {
      await refresh?.catch(() => undefined);
    }
    expect((await refresh!).status).toBe(200);
  });

  describe('when the database default is a stricter isolation level', () => {
    let strict: RunningApi;
    beforeAll(async () => {
      await admin.query(`ALTER DATABASE ${db.name} SET default_transaction_isolation = 'repeatable read'`);
      strict = await startApi(db.server.url('ledgercore_api', db.name));
    });
    afterAll(async () => {
      await admin.query(`ALTER DATABASE ${db.name} RESET default_transaction_isolation`);
      await strict.close();
    });

    test('these transactions still use READ COMMITTED', async () => {
      const level = (options?: { isolationLevel: 'ReadCommitted' }) =>
        strict.app.get(TransactionRunner, { strict: false }).run(
          async (tx) => (await tx.$queryRaw<unknown[]>`SELECT current_setting('transaction_isolation') AS level`)[0], options,
        );
      expect([await level(), await level({ isolationLevel: 'ReadCommitted' })]).toEqual([{ level: 'repeatable read' }, { level: 'read committed' }]);

      const client = new AuthClient((path, options) => strict.request(path, options));
      const user = await client.newUser();
      const lock = beforeTheUserLock(user.id);
      const token = await client.newSession(user.email);
      const [one, two] = await race(holder, admin, lock, () => client.refresh(token), () => client.refresh(token));
      expect([one.status, two.status]).toEqual([200, 409]);

      await tokens.usedSecondsAgo(token, 60);
      const [refresh, reuse] = await race(holder, admin, lock, () => client.refresh(one.refreshToken), () => client.refresh(token));
      expect([refresh.status, reuse.status]).toEqual([200, 401]);
      expect(await tokens.live(user.id)).toEqual([]);

      const [login, logout] = await race(holder, admin, lock, () => client.login(user.email), () => client.logout(refresh.refreshToken));
      expect([login.status, logout.status]).toEqual([200, 204]);
    });
  });
});
