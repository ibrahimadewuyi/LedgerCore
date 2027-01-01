// B17 to B19: the operator's commands, run as their own process.
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { inTransaction, openAccount } from '../../../db/test/support/ledger.ts';
import { cleanEnv, type Result, ROOT, run, sqlstate } from '../../../db/test/support/server.ts';
import { type RunningApi, startApi } from './support/api.ts';
import { AuthClient, beforeTheUserLock, race, TokenTable } from './support/auth.ts';

describeWithDatabase('admin:grant and admin:revoke', (db) => {
  let admin: Client;
  let owner: Client;
  let customer: Client;
  let api: RunningApi;
  let auth: AuthClient;
  let tokens: TokenTable;
  beforeAll(async () => {
    [admin, owner, customer] = [await db.connect(), await db.connect('ledgercore_owner'), await db.connect('ledgercore_api')];
    api = await startApi(db.server.url('ledgercore_api', db.name));
    auth = new AuthClient((path, options) => api.request(path, options));
    tokens = new TokenTable(admin);
  });
  afterAll(() => api.close());

  const outputs: string[] = [];
  const command = async (args: string[], url: string | undefined = db.server.url('ledgercore_owner', db.name)): Promise<Result> => {
    const result = await run(process.execPath, [join(ROOT, 'db/admin/cli.mts'), ...args], { ...cleanEnv(), MIGRATION_DATABASE_URL: url });
    outputs.push(result.stdout + result.stderr);
    return result;
  };
  const roleOf = async (id: string) => (await admin.query<{ role: string }>('SELECT role FROM users WHERE id = $1', [id])).rows[0].role;
  const audit = async (id: string) =>
    (await admin.query<Record<string, unknown>>(
      `SELECT actor_type, actor_id, action, resource_type, outcome FROM audit_logs
       WHERE resource_id = $1 AND action LIKE 'admin.%' ORDER BY created_at`, [id],
    )).rows;
  const row = (action: string) => ({ actor_type: 'SYSTEM', actor_id: null, action, resource_type: 'user', outcome: 'SUCCESS' });
  /** Everything a command could change. */
  const everything = async (id: string) => [
    (await admin.query('SELECT * FROM users WHERE id = $1', [id])).rows as unknown[],
    (await admin.query('SELECT * FROM refresh_tokens WHERE user_id = $1 ORDER BY id', [id])).rows as unknown[],
    (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs')).rows,
  ];

  test('B17: grant and revoke change the role, end every login and leave one row each; a repeat changes nothing', async () => {
    const user = await auth.newUser();
    for (const [operation, role] of [['grant', 'ADMIN'], ['revoke', 'CUSTOMER']]) {
      const sessions = [await auth.newSession(user.email), await auth.newSession(user.email)];
      const done = await command([operation, ` ${user.email.toUpperCase()} `]);
      expect(done).toEqual({ code: 0, stdout: `done: this user now has the role ${role} and must log in again\n`, stderr: '' });
      expect(await roleOf(user.id)).toBe(role);
      for (const token of sessions) expect((await auth.refresh(token)).status).toBe(401);
      expect(await tokens.live(user.id)).toEqual([]);

      await auth.newSession(user.email);
      const before = await everything(user.id);
      const repeated = await command([operation, user.email]);
      expect(repeated).toEqual({ code: 0, stdout: `nothing changed: this user already has the role ${role}\n`, stderr: '' });
      expect(await everything(user.id)).toEqual(before);
    }
    expect(await audit(user.id)).toEqual([row('admin.grant'), row('admin.revoke')]);
  });

  describe('B17: grant refuses', () => {
    test.each<[string, string, (id: string) => Promise<unknown>]>([
      ['a disabled user', 'this user is disabled', (id) => owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [id])],
      ['a user with an open account', 'this user has an account; an admin needs a separate user', (id) => openAccount(customer, id)],
      ['a user with a closed account', 'this user has an account; an admin needs a separate user', async (id) => {
        await customer.query(`UPDATE accounts SET status = 'CLOSED' WHERE id = $1`, [await openAccount(customer, id)]);
      }],
    ])('%s', async (_, message, prepare) => {
      const user = await auth.newUser();
      await auth.newSession(user.email);
      await prepare(user.id);
      const before = await everything(user.id);
      expect(await command(['grant', user.email])).toEqual({ code: 1, stdout: '', stderr: `${message}\n` });
      expect(await everything(user.id)).toEqual(before);
    });

    test('an unknown email, which revoke refuses too', async () => {
      for (const operation of ['grant', 'revoke']) {
        const result = await command([operation, `${randomUUID()}@example.test`]);
        expect(result).toEqual({ code: 1, stdout: '', stderr: 'no user has this email; they must register first\n' });
      }
    });
  });

  test('a disabled admin can lose the role', async () => {
    const user = await auth.newUser();
    await owner.query(`UPDATE users SET role = 'ADMIN', status = 'DISABLED' WHERE id = $1`, [user.id]);
    expect((await command(['revoke', user.email])).code).toBe(0);
    expect(await roleOf(user.id)).toBe('CUSTOMER');
  });

  test('if the audit row cannot be written, nothing changes', async () => {
    const user = await auth.newUser();
    await auth.newSession(user.email);
    const before = await everything(user.id);
    await admin.query(`ALTER TABLE audit_logs ADD CONSTRAINT refuse CHECK (action <> 'admin.grant') NOT VALID`);
    try {
      expect(await command(['grant', user.email])).toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('23514') as unknown });
    } finally {
      await admin.query('ALTER TABLE audit_logs DROP CONSTRAINT refuse');
    }
    expect(await everything(user.id)).toEqual(before);
  });

  test('it runs only as ledgercore_owner, and never prints a credential', async () => {
    const user = await auth.newUser();
    const { passwords } = db.server;
    const administrator = Object.keys(passwords).find((role) => !role.startsWith('ledgercore_'))!;
    const wrong = randomBytes(16).toString('hex');
    const ownerUrl = db.server.url('ledgercore_owner', db.name);
    const attempts: [url: string, stderr: RegExp][] = [
      [db.server.url('ledgercore_api', db.name), /must connect as ledgercore_owner; it is ledgercore_api/],
      [db.server.url(administrator, db.name), /must connect as ledgercore_owner; it is test_admin/],
      [`${db.server.url(administrator, db.name)}?options=-c%20role%3Dledgercore_owner`, /it is test_admin, acting as ledgercore_owner/],
      [ownerUrl.replace(passwords.ledgercore_owner, wrong), /failed \(28P01\)/],
      [ownerUrl.replace(/:\d+\//, ':1/'), /failed \(ECONNREFUSED\)/],
      [`secret:${wrong}`, /MIGRATION_DATABASE_URL is invalid/],
      ['', /MIGRATION_DATABASE_URL is not set/],
    ];
    for (const [url, stderr] of attempts) {
      const result = await command(['grant', user.email], url);
      expect(result).toMatchObject({ stdout: '', stderr: expect.stringMatching(stderr) as unknown });
      expect(result.code).not.toBe(0);
    }
    expect(await roleOf(user.id)).toBe('CUSTOMER');
    for (const secret of [...Object.values(passwords), wrong]) expect(outputs.join('').includes(secret)).toBe(false);
  });

  test.each([[[]], [['grant']], [['promote', 'a@example.test']], [['grant', 'a@example.test', 'b@example.test']]])(
    'the arguments %j print the usage', async (args) => {
      expect(await command(args)).toMatchObject({ code: 2, stderr: expect.stringContaining('usage:') as unknown });
    },
  );

  /** What phase 5 must do: lock the user, then read role and status. */
  const openAsPhase5 = (userId: string): Promise<'opened' | 'refused'> =>
    inTransaction(customer, async () => {
      await customer.query('SELECT FROM users WHERE id = $1 FOR NO KEY UPDATE', [userId]);
      const { rows } = await customer.query<{ allowed: boolean }>(
        `SELECT role = 'CUSTOMER' AND status = 'ACTIVE' AS allowed FROM users WHERE id = $1`, [userId],
      );
      if (!rows[0].allowed) return 'refused';
      await openAccount(customer, userId);
      return 'opened';
    });
  const accountsOf = async (id: string) =>
    (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM accounts WHERE user_id = $1', [id])).rows[0].n;

  describe('B18: grant racing with opening an account', () => {
    let holder: Client;
    beforeAll(async () => {
      holder = await db.connect('ledgercore_owner');
    });
    // Each lock lets the first operation take the user and stops it before its first or last write.
    const LOCKS: [string, (id: string) => string, (id: string) => string][] = [
      ['both wait for the user', beforeTheUserLock, beforeTheUserLock],
      ['the second arrives while the first is writing',
        () => 'LOCK TABLE accounts IN SHARE MODE', () => 'LOCK TABLE audit_logs IN SHARE MODE'],
    ];

    test.each(LOCKS)('the account first, when %s: the grant is refused', async (_, whileOpening) => {
      const user = await auth.newUser();
      const [opened, granted] = await race(holder, admin, whileOpening(user.id), () => openAsPhase5(user.id), () => command(['grant', user.email]));
      expect([await roleOf(user.id), await accountsOf(user.id)]).toEqual(['CUSTOMER', 1]);
      expect([opened, granted.code]).toEqual(['opened', 1]);
    });

    test.each(LOCKS)('the grant first, when %s: the account is refused', async (_, __, whileGranting) => {
      const user = await auth.newUser();
      const [granted, opened] = await race(holder, admin, whileGranting(user.id), () => command(['grant', user.email]), () => openAsPhase5(user.id));
      expect([await roleOf(user.id), await accountsOf(user.id)]).toEqual(['ADMIN', 0]);
      expect([granted.code, opened]).toEqual([0, 'refused']);
    });
  });

  test('B19: the API cannot change a role', async () => {
    const user = await auth.newUser();
    expect(await sqlstate(customer.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [user.id]))).toBe('42501');
    expect(await sqlstate(customer.query(
      `INSERT INTO users (email, password_hash, role) SELECT 'x' || email, password_hash, 'ADMIN' FROM users WHERE id = $1`, [user.id],
    ))).toBe('42501');
    // Control: the same statement on a column it may change.
    expect((await customer.query('UPDATE users SET updated_at = now() WHERE id = $1', [user.id])).rowCount).toBe(1);
  });
});
