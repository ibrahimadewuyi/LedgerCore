// A11 and A12. PostgreSQL is unreachable here, which also shows that the guard does not need it.
import { createPublicKey, generateKeyPairSync, type KeyObject, randomUUID } from 'node:crypto';
import { Controller, Get, Post } from '@nestjs/common';
import { decodeJwt, decodeProtectedHeader, type JWTPayload, SignJWT, UnsecuredJWT } from 'jose';
import { CustomerOnly } from '../src/access-control/route-audience.ts';
import { CurrentCaller } from '../src/auth/access-token.guard.ts';
import { AccessTokens, type Caller } from '../src/auth/access-tokens.ts';
import { JWT, type RunningApi, startApi } from './support/api.ts';
import { AuthClient } from './support/auth.ts';

@Controller('closed')
class ClosedController {
  @CustomerOnly()
  @Get()
  read(@CurrentCaller() caller: Caller) {
    return caller;
  }
  @CustomerOnly()
  @Post('nested/:id')
  write() {
    return { written: true };
  }
}

/** Every route that works without a token. Adding one here is a decision, not a formality. */
const PUBLIC_ROUTES = [
  'GET /health/live', 'GET /health/ready', 'POST /auth/login', 'POST /auth/logout', 'POST /auth/refresh', 'POST /auth/register',
];

describe('access tokens', () => {
  let api: RunningApi;
  const caller: Caller = { userId: randomUUID(), role: 'CUSTOMER' };
  beforeAll(async () => {
    api = await startApi('postgresql://ledgercore_api:unused@127.0.0.1:1/ledgercore', { controllers: [ClosedController] });
  });
  afterAll(() => api.close());

  const read = (authorization?: string) =>
    api.request('/closed', { headers: authorization === undefined ? {} : { Authorization: authorization } });
  const REFUSED = { status: 401, body: { code: 'UNAUTHORIZED' } };

  test('a signed token has the agreed claims for 15 minutes, and tells the route who is calling', async () => {
    const tokens = api.app.get(AccessTokens, { strict: false });
    const [token, other] = [await tokens.sign(caller), await tokens.sign(caller)];
    const claims = decodeJwt(token);
    expect(Object.keys(claims).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'jti', 'role', 'sub']);
    expect(claims).toMatchObject({ sub: caller.userId, role: 'CUSTOMER', iss: JWT.issuer, aud: JWT.audience });
    expect(claims.exp! - claims.iat!).toBe(15 * 60);
    expect(Math.abs(claims.iat! - Date.now() / 1_000)).toBeLessThan(5);
    expect(decodeJwt(other).jti).not.toBe(claims.jti);
    expect(decodeProtectedHeader(token).alg).toBe('EdDSA');
    expect(await read(`Bearer ${token}`)).toMatchObject({ status: 200, body: caller });
    expect((await read(`bearer ${token}`)).status).toBe(200);
  });

  describe('A11', () => {
    const now = Math.floor(Date.now() / 1_000);
    const valid: JWTPayload = {
      sub: caller.userId, role: 'CUSTOMER', iss: JWT.issuer, aud: JWT.audience, iat: now, exp: now + 600, jti: randomUUID(),
    };
    const sign = (change: JWTPayload = {}, key: KeyObject | Uint8Array = JWT.privateKey, alg = 'EdDSA') =>
      new SignJWT({ ...valid, ...change }).setProtectedHeader({ alg }).sign(key);
    const publicKey = createPublicKey(JWT.privateKey);

    test('control: the same token without any change is accepted', async () => {
      expect((await read(`Bearer ${await sign()}`)).status).toBe(200);
    });

    test.each<[string, () => string | Promise<string>]>([
      ['expired', () => sign({ exp: now - 1 })],
      ['without an expiry', () => sign({ exp: undefined })],
      ['with another key', () => sign({}, generateKeyPairSync('ed25519').privateKey)],
      ['from another issuer', () => sign({ iss: 'other' })],
      ['without an issuer', () => sign({ iss: undefined })],
      ['for another audience', () => sign({ aud: 'other' })],
      ['without an audience', () => sign({ aud: undefined })],
      ['with alg: none', () => new UnsecuredJWT(valid).encode()],
      // The same key and a correct signature: only the fixed algorithm refuses it.
      ['with the algorithm name Ed25519', () => sign({}, JWT.privateKey, 'Ed25519')],
      ['with ES256', () => sign({}, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, 'ES256')],
      ['with HS256 and the public key as the secret', () => sign({}, publicKey.export({ type: 'spki', format: 'der' }), 'HS256')],
      ['with an unknown role', () => sign({ role: 'OWNER' })],
      ['without a user', () => sign({ sub: undefined })],
      ['with a changed payload', async () => {
        const [header, , signature] = (await sign()).split('.');
        return [header, Buffer.from(JSON.stringify({ ...valid, role: 'ADMIN' })).toString('base64url'), signature].join('.');
      }],
      ['that is not a token', () => 'x'],
    ])('a token %s gives 401', async (_, token) => {
      expect(await read(`Bearer ${await token()}`)).toMatchObject(REFUSED);
    });

    test('no header, an empty one and another scheme give 401', async () => {
      const token = await sign();
      for (const header of [undefined, '', 'Bearer', `Basic ${token}`, token]) expect(await read(header)).toMatchObject(REFUSED);
    });
  });

  test('A12: every route needs a token, except those on the list', async () => {
    interface Layer { route?: { path: string; methods: Record<string, boolean> } }
    const { router } = api.app.getHttpAdapter().getInstance() as { router: { stack: Layer[] } };
    const routes = router.stack.flatMap(({ route }) =>
      route ? Object.keys(route.methods).map((method) => ({ method: method.toUpperCase(), path: route.path })) : []);
    const open: string[] = [];
    const closed: string[] = [];
    for (const { method, path } of routes) {
      const reply = await api.request(path.replace(':id', '1'), { method });
      // The code tells the guard's 401 from the one a refresh without a cookie gets.
      (reply.status === 401 && reply.body.code === 'UNAUTHORIZED' ? closed : open).push(`${method} ${path}`);
    }
    expect(open.sort()).toEqual(PUBLIC_ROUTES);
    expect(closed.sort()).toEqual([
      'GET /accounts', 'GET /accounts/:id', 'GET /closed', 'POST /accounts', 'POST /admin/accounts/:id/close',
      'POST /admin/accounts/:id/freeze', 'POST /admin/accounts/:id/unfreeze', 'POST /closed/nested/:id',
    ]);
  });

  test('without PostgreSQL the auth endpoints give 503 and leave the cookie alone', async () => {
    const auth = new AuthClient((path, options) => api.request(path, options));
    const token = 'A'.repeat(43);
    for (const reply of [await auth.login('a@example.test'), await auth.refresh(token), await auth.logout(token)]) {
      expect(reply).toMatchObject({ status: 503, body: { code: 'SERVICE_UNAVAILABLE' }, setCookie: null });
    }
  });
});
