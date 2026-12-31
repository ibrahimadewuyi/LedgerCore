// A15 with the compiled API as its own process, so that nothing it prints can be missed.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { freePort, JWT_VARIABLES, NO_REDIS, type Reply, send, spawnApi } from './support/api.ts';
import { AuthClient, TokenTable } from './support/auth.ts';

describeWithDatabase('A15: passwords and tokens', (db) => {
  /** The names of the secrets that occur in the text. */
  const found = (secrets: Map<string, string>, text: string) =>
    [...secrets].filter(([, value]) => text.includes(value)).map(([name]) => name);

  /** Every row of every table, as text. `password_hash` can be left out of users, the only place where a hash belongs. */
  async function allRows(admin: Client, { withoutPasswordHash = false } = {}): Promise<string> {
    const { rows: tables } = await admin.query<{ name: string }>(
      `SELECT quote_ident(table_name) AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const texts: string[] = [];
    for (const { name } of tables) {
      const row = withoutPasswordHash && name === 'users' ? `to_jsonb(t) - 'password_hash'` : 'to_jsonb(t)';
      const { rows } = await admin.query<{ row: string }>(`SELECT (${row})::text AS row FROM ${name} t`);
      texts.push(...rows.map(({ row }) => row));
    }
    return texts.join('\n');
  }

  test('they appear in no row, log line or response, except the tokens given to their owner', async () => {
    const admin = await db.connect();
    const tokens = new TokenTable(admin);
    const port = await freePort();
    const api = spawnApi({
      LEDGERCORE_ENV: 'ci', API_HOST: '127.0.0.1', API_PORT: String(port), API_DATABASE_URL: db.server.url('ledgercore_api', db.name), REDIS_URL: NO_REDIS,
    });
    try {
      await run();
    } finally {
      api.child.kill('SIGKILL');
    }

    async function run() {
      await api.logged('the API is listening');
      const replies: Reply[] = [];
      const url = `http://127.0.0.1:${port}`;
      const auth = new AuthClient(async (path, options) => {
        const reply = await send(url + path, options);
        replies.push(reply);
        return reply;
      });

      const [password, wrong, short] = ['right', 'wrong', 'x'].map((word) => `${word}-${randomUUID()}`);
      const typedEmail = `my-password-${randomUUID()}@example.test`;
      const secrets = new Map([
        ['password', password], ['wrong password', wrong], ['password in a refused request', short], ['typed email', typedEmail],
        ['signing key', JWT_VARIABLES.JWT_PRIVATE_KEY],
      ]);

      const user = await auth.newUser(password);
      const login = await auth.login(user.email, password);
      const refreshed = await auth.refresh(login.refreshToken);
      const other = await auth.login(user.email, password);
      for (const [name, reply] of Object.entries({ login, refreshed, other })) {
        expect([reply.status, reply.refreshToken.length]).toEqual([200, 43]);
        secrets.set(`access token of ${name}`, reply.body.accessToken as string).set(`refresh token of ${name}`, reply.refreshToken);
      }

      // Every refusal and failure that handles a secret.
      const statuses = [
        await auth.login(user.email, wrong, 'refused-login'),
        await auth.login(typedEmail, wrong),
        await auth.register({ email: user.email, password: short, [short]: short }),
        await auth.register({ email: user.email, password }),
        await send(`${url}/auth/login`, { raw: `{"password":"${short}` }),
        await send(`${url}/nothing/${short}`, { headers: { Authorization: `Bearer ${login.body.accessToken as string}` } }),
        await auth.refresh(login.refreshToken),
      ].map((reply) => (replies.push(reply), reply.status));
      expect(statuses).toEqual([401, 401, 400, 409, 400, 404, 409]);
      await tokens.usedSecondsAgo(login.refreshToken, 60);
      expect((await auth.refresh(login.refreshToken)).status).toBe(401);
      expect((await auth.logout(other.refreshToken)).status).toBe(204);

      // Prisma's error for a failed insert repeats its arguments, and the log describes that error.
      await admin.query('REVOKE INSERT ON users, refresh_tokens FROM ledgercore_api');
      expect((await auth.register({ email: typedEmail, password })).status).toBe(500);
      expect((await auth.login(user.email, password)).status).toBe(500);

      api.child.kill('SIGTERM');
      expect(await api.ended()).toBe(0);
      const rows = await allRows(admin);
      const { rows: hashes } = await admin.query<{ password_hash: string }>('SELECT password_hash FROM users');
      const withHashes = new Map([...secrets, ...hashes.map((row, i): [string, string] => [`hash ${i}`, row.password_hash])]);

      expect(found(secrets, rows)).toEqual([]);
      const outsidePasswordHash = await allRows(admin, { withoutPasswordHash: true });
      expect(found(withHashes, outsidePasswordHash)).toEqual([]);
      expect(found(withHashes, api.output())).toEqual([]);
      const owners: Reply[] = [login, refreshed, other];
      for (const reply of replies) {
        const { status, text, headers } = reply;
        const own = Object.entries({ login, refreshed, other }).find(([, owner]) => owner.text === text)?.[0];
        expect([status, found(withHashes, text)]).toEqual([status, own ? [`access token of ${own}`] : []]);
        expect([status, found(withHashes, JSON.stringify([...headers]))]).toEqual([status, own ? [`refresh token of ${own}`] : []]);
      }
      expect(replies.filter((reply) => owners.some((owner) => owner.text === reply.text))).toHaveLength(3);

      // Controls: the search covers these rows and this output, and finds a secret that is there.
      expect(rows).toContain(hashes[0].password_hash);
      expect(rows).toContain('UNKNOWN_EMAIL');
      expect(outsidePasswordHash).toContain(user.email); // the rest of users is still searched
      expect(api.logs('refresh refused').map((line) => line.reason)).toEqual(['used recently', 'reused']);
      expect(api.logs('request failed').map((line) => line.status)).toEqual([500, 500]);
      for (const [name, leaked] of [['refresh token of login', login.refreshToken], ['hash 0', hashes[0].password_hash]]) {
        await admin.query('BEGIN');
        await admin.query(
          `INSERT INTO audit_logs (actor_type, action, resource_type, outcome, metadata) VALUES ('SYSTEM', 'x', 'x', 'SUCCESS', $1)`,
          [{ leaked }],
        );
        expect(found(withHashes, await allRows(admin, { withoutPasswordHash: true }))).toEqual([name]);
        await admin.query('ROLLBACK');
      }
      for (const [name, value] of withHashes) expect(found(withHashes, `${api.output()}{"leaked":"${value}"}`)).toEqual([name]);
    }
  });
});
