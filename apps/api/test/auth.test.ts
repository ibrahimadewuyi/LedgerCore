// A1 to A3, A6, A9, A13 and A14: registration, login and the life of a refresh token.
import { createPublicKey, randomUUID } from 'node:crypto';
import { jwtVerify } from 'jose';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { JWT, type RunningApi, startApi } from './support/api.ts';
import { AuthClient, PASSWORD, race, TokenTable } from './support/auth.ts';

const THIRTY_DAYS = 30 * 24 * 60 * 60;
const ATTRIBUTES = ['HttpOnly', 'Path=/auth', 'SameSite=Strict', 'Secure'];
const CLEARED = 'refresh_token=; Max-Age=0; Path=/auth; HttpOnly; Secure; SameSite=Strict';

describeWithDatabase('registration, login, refresh and logout', (db) => {
  let admin: Client;
  let owner: Client;
  let api: RunningApi;
  let auth: AuthClient;
  let tokens: TokenTable;
  beforeAll(async () => {
    [admin, owner] = [await db.connect(), await db.connect('ledgercore_owner')];
    api = await startApi(db.server.url('ledgercore_api', db.name));
    auth = new AuthClient((path, options) => api.request(path, options));
    tokens = new TokenTable(admin);
  });
  afterAll(() => api.close());

  const auditOf = async (requestId: string) =>
    (await admin.query<Record<string, unknown>>(
      `SELECT actor_type, actor_id, action, resource_type, resource_id, outcome, metadata FROM audit_logs
       WHERE request_id = $1 ORDER BY created_at`, [requestId],
    )).rows;
  const usersWith = async (email: string) =>
    (await admin.query<Record<string, unknown>>('SELECT email, role, status FROM users WHERE lower(email) = lower($1)', [email])).rows;

  test('A1: register, log in, refresh, log out; then the refresh token is refused', async () => {
    const [name, id] = [`${randomUUID()}@example.test`, randomUUID()];
    const registered = await auth.register({ email: `  ${name.toUpperCase()} `, password: PASSWORD }, `${id}-1`);
    expect(registered).toMatchObject({ status: 201, body: { id: expect.any(String) as unknown, email: name }, setCookie: null });
    expect(Object.keys(registered.body).sort()).toEqual(['email', 'id']);
    expect(await usersWith(name)).toEqual([{ email: name, role: 'CUSTOMER', status: 'ACTIVE' }]);
    const user = registered.body.id as string;

    const login = await auth.login(name.toUpperCase(), PASSWORD, `${id}-2`);
    expect(login).toMatchObject({ status: 200, body: { accessToken: expect.any(String) as unknown } });
    const refreshed = await auth.refresh(login.refreshToken, `${id}-3`);
    expect(refreshed).toMatchObject({ status: 200, body: { accessToken: expect.any(String) as unknown } });
    expect(refreshed.body.accessToken).not.toBe(login.body.accessToken);
    expect(refreshed.refreshToken).not.toBe(login.refreshToken);
    const [old, current] = await tokens.of(user);
    expect(old).toMatchObject({ used: true, revoked: false, replaced_by_id: current.id });
    expect(current).toMatchObject({ used: false, revoked: false, replaced_by_id: null });

    expect(await auth.logout(refreshed.refreshToken, `${id}-4`)).toMatchObject({ status: 204, text: '' });
    expect(await auth.refresh(refreshed.refreshToken)).toMatchObject({ status: 401, body: { code: 'INVALID_REFRESH_TOKEN' } });
    expect(await tokens.live(user)).toEqual([]);

    const byUser = { actor_type: 'USER', actor_id: user, resource_type: 'user', resource_id: user, outcome: 'SUCCESS' };
    expect(await auditOf(`${id}-1`)).toEqual([{ ...byUser, action: 'auth.register', metadata: {} }]);
    expect(await auditOf(`${id}-2`)).toEqual([{ ...byUser, action: 'auth.login', metadata: {} }]);
    expect(await auditOf(`${id}-3`)).toEqual([]);
    expect(await auditOf(`${id}-4`)).toEqual([{ ...byUser, action: 'auth.logout', metadata: { familyId: old.family_id } }]);
  });

  test.each(['CUSTOMER', 'ADMIN'])('A1: the access tokens from login and from refresh name the user and the role %s', async (role) => {
    const user = await auth.newUser();
    // The API has no grant to change a role, so the database owner does it.
    if (role === 'ADMIN') await owner.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [user.id]);
    const login = await auth.login(user.email);
    const refreshed = await auth.refresh(login.refreshToken);
    const named = await Promise.all([login, refreshed].map(async ({ body }) => {
      const { payload } = await jwtVerify(body.accessToken as string, createPublicKey(JWT.privateKey), {
        algorithms: ['EdDSA'], issuer: JWT.issuer, audience: JWT.audience,
      });
      return { sub: payload.sub, role: payload.role };
    }));
    expect({ login: named[0], refresh: named[1] }).toEqual({ login: { sub: user.id, role }, refresh: { sub: user.id, role } });
  });

  test('logout answers 204 without a cookie, with an unknown token and when repeated', async () => {
    const token = await auth.newSession((await auth.newUser()).email);
    for (const [i, sent] of [undefined, 'x', 'A'.repeat(43), token, token].entries()) {
      const requestId = `out-${i}`;
      expect(await auth.logout(sent, requestId)).toMatchObject({ status: 204, setCookie: CLEARED });
      expect(await auditOf(requestId)).toHaveLength(i === 3 ? 1 : 0); // only the logout that ended something
    }
  });

  test('A2: a taken email in other letter case gives 409 and changes nothing', async () => {
    const { email } = await auth.newUser();
    const reply = await auth.register({ email: email.toUpperCase(), password: 'another password' });
    expect(reply).toMatchObject({ status: 409, body: { code: 'EMAIL_TAKEN' } });
    expect(await usersWith(email)).toHaveLength(1);
    expect((await auth.login(email)).status).toBe(200);
  });

  test.each<[string, Record<string, unknown>, string]>([
    ['a role', { role: 'ADMIN' }, 'only email and password are allowed.'],
    ['an unknown property', { 'secret-name': 1 }, 'only email and password are allowed.'],
    ['no email', { email: undefined }, 'email is missing or invalid.'],
    ['an email that is not text', { email: { secret: 1 } }, 'email is missing or invalid.'],
    ['an email without a domain', { email: 'secret@' }, 'email is missing or invalid.'],
    // JavaScript lowercases the Kelvin sign to an ordinary k; PostgreSQL may not.
    ['an email with the Kelvin sign', { email: 'secret\u212a@example.test' }, 'email is missing or invalid.'],
    ['a long email', { email: `secret@${'a.'.repeat(130)}test` }, 'email is missing or invalid.'],
    ['11 characters', { password: 'secret-pass' }, 'password is missing or invalid.'],
    ['11 emoji, which are 22 UTF-16 units', { password: '\u{1f600}'.repeat(11) }, 'password is missing or invalid.'],
    ['129 characters', { password: 'secret'.padEnd(129, 'x') }, 'password is missing or invalid.'],
    ['half a surrogate pair', { password: 'secret-pass-\ud83d' }, 'password is missing or invalid.'],
    ['two bad fields', { email: 'secret', password: 'secret' }, 'email is missing or invalid; password is missing or invalid.'],
  ])('A2: registering with %s gives 400, without the value, and no user', async (_, change, message) => {
    const email = `${randomUUID()}@example.test`;
    const reply = await auth.register({ email, password: PASSWORD, ...change });
    expect(reply).toMatchObject({ status: 400, body: { code: 'VALIDATION_FAILED', message } });
    expect(reply.text).not.toContain('secret');
    expect(await usersWith(email)).toEqual([]);
  });

  test.each([undefined, [], 'text', null])('A2: the body %j gives 400', async (body) => {
    // JSON.stringify(undefined) sends no body at all.
    expect([(await auth.register(body)).status, (await api.request('/auth/login', { method: 'POST', body })).status]).toEqual([400, 400]);
  });

  test.each([12, 128])('A2: a password of %i characters is accepted', async (length) => {
    const password = '\u{1f600}'.repeat(length);
    const { email } = await auth.newUser(password);
    expect((await auth.login(email, password)).status).toBe(200);
    expect((await auth.login(email, password.slice(2))).status).toBe(401);
  });

  test('A3: two simultaneous registrations with one email give one 201, one 409 and one user', async () => {
    const email = `${randomUUID()}@example.test`;
    // The first has inserted its user but cannot write its audit row yet; the second waits for the unique index.
    const [first, second] = await race(owner, admin, 'LOCK TABLE audit_logs IN SHARE MODE',
      () => auth.register({ email, password: PASSWORD }, `first-${email}`.slice(0, 40)),
      () => auth.register({ email: email.toUpperCase(), password: PASSWORD }));
    expect([first.status, second.status, second.body.code]).toEqual([201, 409, 'EMAIL_TAKEN']);
    expect(await usersWith(email)).toHaveLength(1);
    expect(await auditOf(second.requestId!)).toEqual([]);
  });

  describe('A6: reuse', () => {
    test('after 10 seconds it revokes the whole family with one audit row, and no other login', async () => {
      const user = await auth.newUser();
      const other = await auth.newSession(user.email);
      const first = await auth.newSession(user.email);
      const second = await auth.nextToken(first);
      const third = await auth.nextToken(second);
      await tokens.usedSecondsAgo(first, 10); // exactly the limit, which has passed by the time of the check

      const id = randomUUID();
      const reply = await auth.refresh(first, id);
      expect(reply).toMatchObject({ status: 401, body: { code: 'INVALID_REFRESH_TOKEN' }, setCookie: CLEARED });
      const rows = await tokens.of(user.id);
      const family = rows[1].family_id;
      expect(rows.map((row) => [row.family_id === family, row.revoked])).toEqual([[false, false], [true, true], [true, true], [true, true]]);
      expect(await auditOf(id)).toEqual([{
        actor_type: 'SYSTEM', actor_id: null, action: 'auth.refresh_family_revoked', resource_type: 'refresh_token_family',
        resource_id: family, outcome: 'SUCCESS', metadata: { reason: 'TOKEN_REUSED', userId: user.id },
      }]);
      expect((await auth.refresh(third)).status).toBe(401);
      expect((await auth.refresh(other)).status).toBe(200);
    });

    test('a token of a revoked family gives 401 and changes nothing', async () => {
      const user = await auth.newUser();
      const first = await auth.newSession(user.email);
      const second = await auth.nextToken(first);
      await tokens.usedSecondsAgo(first, 60);
      await auth.refresh(first);
      const snapshot = async () =>
        (await admin.query('SELECT * FROM refresh_tokens WHERE user_id = $1 ORDER BY id', [user.id])).rows as unknown[];
      const before = await snapshot();
      for (const token of [first, second]) {
        const id = randomUUID();
        expect(await auth.refresh(token, id)).toMatchObject({ status: 401, setCookie: CLEARED });
        expect(await auditOf(id)).toEqual([]);
      }
      expect(await snapshot()).toEqual(before);
    });

    test('it is noticed even if the token has also expired', async () => {
      const user = await auth.newUser();
      const first = await auth.newSession(user.email);
      await auth.nextToken(first);
      await tokens.set(first, `used_at = now() - interval '2 days', created_at = now() - interval '9 days', expires_at = now() - interval '1 day'`);
      const id = randomUUID();
      expect((await auth.refresh(first, id)).status).toBe(401);
      expect(await tokens.live(user.id)).toEqual([]);
      expect(await auditOf(id)).toHaveLength(1);
    });
  });

  test('A9: if the audit row of a revocation fails, nothing is revoked and the next attempt tries again', async () => {
    const user = await auth.newUser();
    const first = await auth.newSession(user.email);
    await auth.nextToken(first);
    await tokens.usedSecondsAgo(first, 60);
    const before = await tokens.of(user.id);
    const { rows } = await admin.query<{ columns: string }>(
      `SELECT string_agg(attname, ', ') AS columns FROM pg_attribute
       WHERE attrelid = 'audit_logs'::regclass AND attnum > 0 AND has_column_privilege('ledgercore_api', attrelid, attnum, 'INSERT')`,
    );
    const id = randomUUID();
    await admin.query('REVOKE INSERT ON audit_logs FROM ledgercore_api');
    try {
      expect(await auth.refresh(first, id)).toMatchObject({ status: 500, body: { code: 'INTERNAL_ERROR' }, setCookie: null });
    } finally {
      await admin.query(`GRANT INSERT (${rows[0].columns}) ON audit_logs TO ledgercore_api`);
    }
    expect(await tokens.of(user.id)).toEqual(before);
    expect(await auditOf(id)).toEqual([]);
    expect(await tokens.live(user.id)).toHaveLength(1);

    expect((await auth.refresh(first, id)).status).toBe(401);
    expect(await tokens.live(user.id)).toEqual([]);
    expect(await auditOf(id)).toHaveLength(1);
  });

  test('A13: a new token keeps the expiry of the one it replaced, to the microsecond', async () => {
    const user = await auth.newUser();
    const first = await auth.newSession(user.email);
    const { rows } = await admin.query<{ seconds: number }>(
      'SELECT extract(epoch FROM expires_at - created_at)::float AS seconds FROM refresh_tokens WHERE user_id = $1', [user.id],
    );
    expect(Math.abs(rows[0].seconds - THIRTY_DAYS)).toBeLessThan(5);

    await tokens.set(first, `expires_at = now() + interval '1 day 0.123456 seconds'`);
    const reply = await auth.refresh(first);
    await auth.nextToken(reply.refreshToken);
    const expiries = (await tokens.of(user.id)).map((row) => row.expires_at);
    expect(expiries).toEqual([expiries[0], expiries[0], expiries[0]]);
    const maxAge = Number(/Max-Age=(\d+)/.exec(reply.setCookie!)![1]);
    expect(maxAge).toBeGreaterThan(24 * 60 * 60 - 60);
    expect(maxAge).toBeLessThanOrEqual(24 * 60 * 60);
  });

  test('an expired token gives 401 and changes nothing', async () => {
    const user = await auth.newUser();
    const token = await auth.newSession(user.email);
    await tokens.set(token, `created_at = now() - interval '9 days', expires_at = now() - interval '1 second'`);
    const before = await tokens.of(user.id);
    const id = randomUUID();
    expect(await auth.refresh(token, id)).toMatchObject({ status: 401, setCookie: CLEARED });
    expect([await tokens.of(user.id), await auditOf(id)]).toEqual([before, []]);
  });

  test('a disabled user cannot refresh, even if the tokens were not revoked', async () => {
    const user = await auth.newUser();
    const token = await auth.newSession(user.email);
    await owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [user.id]);
    expect((await auth.refresh(token)).status).toBe(401);
    expect(await tokens.of(user.id)).toHaveLength(1);
  });

  test('A14: the cookie has the agreed attributes, and only a 409 or a failure leaves it alone', async () => {
    const { email } = await auth.newUser();
    const login = await auth.login(email);
    const refreshed = await auth.refresh(login.refreshToken);
    for (const reply of [login, refreshed]) {
      const [pair, ...attributes] = reply.setCookie!.split('; ');
      expect(pair).toMatch(/^refresh_token=[A-Za-z0-9_-]{43}$/);
      const maxAge = attributes.find((attribute) => attribute.startsWith('Max-Age='))!;
      expect(attributes.filter((attribute) => attribute !== maxAge).sort()).toEqual(ATTRIBUTES);
      expect(Math.abs(Number(maxAge.slice(8)) - THIRTY_DAYS)).toBeLessThan(60);
    }

    await tokens.usedSecondsAgo(login.refreshToken, 5);
    const repeated = await auth.refresh(login.refreshToken);
    expect(repeated).toMatchObject({ status: 409, body: { code: 'REFRESH_ALREADY_USED' }, setCookie: null });
    expect(repeated.headers.get('retry-after')).toBe('1');

    const unknown = await auth.refresh('A'.repeat(43));
    const missing = await auth.refresh();
    const loggedOut = await auth.logout(refreshed.refreshToken);
    expect([unknown.status, missing.status, loggedOut.status]).toEqual([401, 401, 204]);
    expect([unknown.setCookie, missing.setCookie, loggedOut.setCookie]).toEqual([CLEARED, CLEARED, CLEARED]);

    const refused = await auth.login(email, 'wrong password');
    const invalid = await auth.register({});
    expect([refused.setCookie, invalid.setCookie]).toEqual([null, null]);
    for (const reply of [login, refreshed, repeated, unknown, loggedOut, refused, invalid]) {
      expect(reply.headers.get('cache-control')).toBe('no-store');
    }
  });
});
