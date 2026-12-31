// S16, without starting a process. startup.test.ts shows that the process exits.
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { join } from 'node:path';
import { ROOT, run } from '../../../db/test/support/server.ts';
import { loadConfig } from '../src/config.ts';
import { JWT, JWT_VARIABLES } from './support/api.ts';

const base64 = (key: KeyObject, type: 'pkcs8' | 'spki' = 'pkcs8') => key.export({ type, format: 'der' }).toString('base64');

const VALID = {
  LEDGERCORE_ENV: 'ci',
  API_HOST: '127.0.0.1',
  API_PORT: '3000',
  API_DATABASE_URL: 'postgresql://ledgercore_api:secret-value@127.0.0.1:5432/ledgercore',
  REDIS_URL: 'redis://:secret-value@127.0.0.1:6379',
  TRUSTED_PROXIES: 'none',
  ...JWT_VARIABLES,
};

test('complete settings are accepted, and no other variable is read', () => {
  const read = new Set<string>();
  const environment = new Proxy<NodeJS.ProcessEnv>({ ...VALID, MIGRATION_DATABASE_URL: 'x', POSTGRES_SUPERUSER_PASSWORD: 'x' }, {
    get: (target, name) => {
      read.add(String(name));
      return target[String(name)];
    },
  });
  const { jwt, ...rest } = loadConfig(environment);
  expect(jwt).toEqual({ ...JWT, privateKey: expect.anything() as unknown });
  expect(jwt.privateKey.equals(JWT.privateKey)).toBe(true);
  expect(rest).toEqual({
    environment: 'ci', host: '127.0.0.1', port: 3000, databaseUrl: VALID.API_DATABASE_URL, redisUrl: VALID.REDIS_URL, trustedProxies: [],
  });
  expect([...read].sort()).toEqual(Object.keys(VALID).sort());
});

const invalid: [name: string, value: string | undefined][] = [
  ...Object.keys(VALID).flatMap((name): [string, string | undefined][] => [[name, undefined], [name, '']]),
  ['LEDGERCORE_ENV', 'secret-staging'],
  ['API_HOST', 'secret host'],
  ['API_HOST', 'http://secret-host'],
  ['API_HOST', 'secret-host:3000'],
  ['API_HOST', '127.0.0.256'],
  ['API_PORT', 'secret-port'],
  ['API_PORT', '0'],
  ['API_PORT', '65536'],
  ['API_PORT', '80.5'],
  ['API_DATABASE_URL', 'secret-not-a-url'],
  ['API_DATABASE_URL', 'mysql://secret-user@127.0.0.1/ledgercore'],
  ['REDIS_URL', 'http://secret-host'],
  ['TRUSTED_PROXIES', 'secret-proxy'],
  ['TRUSTED_PROXIES', 'loopback'],
  ['TRUSTED_PROXIES', 'none,10.0.0.1'],
  ['TRUSTED_PROXIES', '10.0.0.1,'],
  ['TRUSTED_PROXIES', '10.0.0.1/33'],
  ['TRUSTED_PROXIES', '10.0.0.1/255.0.0.0'],
  // Every address, so anyone could choose the address we count.
  ['TRUSTED_PROXIES', '0.0.0.0/0'],
  ['TRUSTED_PROXIES', '10.0.0.1,::/0'],
  ['TRUSTED_PROXIES', '10.0.0.1/00'],
  ['TRUSTED_PROXIES', '::ffff:0:0/96'],
  ['TRUSTED_PROXIES', '::ffff:10.0.0.1/0'],
  ['JWT_PRIVATE_KEY', 'secret-not-a-key'],
  ['JWT_PRIVATE_KEY', base64(generateKeyPairSync('ed25519').publicKey, 'spki')],
  ['JWT_PRIVATE_KEY', base64(generateKeyPairSync('x25519').privateKey)],
  ['JWT_PRIVATE_KEY', base64(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)],
  ['JWT_ISSUER', 'secret issuer'],
  ['JWT_AUDIENCE', 'secret\naudience'],
];
test.each(invalid)('S16: %s=%s is refused by name, without the value', (name, value) => {
  let message = '';
  try {
    loadConfig({ ...VALID, [name]: value });
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toMatch(new RegExp(`^${name} is (not set|invalid)`));
  expect(message).not.toContain('secret');
  if (value) expect(message).not.toContain(value);
  expect(message).not.toContain(';'); // only this variable is reported
});

test.each(['0.0.0.0', '::', '::1', 'localhost', 'api-1.internal'])('API_HOST=%s is accepted', (host) => {
  expect(loadConfig({ ...VALID, API_HOST: host }).host).toBe(host);
});

test('TRUSTED_PROXIES accepts addresses and networks', () => {
  const value = '10.0.1.5, 10.0.2.0/24,2001:db8::1,2001:db8::/32, ::ffff:10.0.3.0/120';
  expect(loadConfig({ ...VALID, TRUSTED_PROXIES: value }).trustedProxies)
    .toEqual(['10.0.1.5', '10.0.2.0/24', '2001:db8::1', '2001:db8::/32', '::ffff:10.0.3.0/120']);
});

test('S16: every problem is reported at once', () => {
  expect(() => loadConfig({})).toThrow(
    'LEDGERCORE_ENV is not set; API_HOST is not set; API_PORT is not set; API_DATABASE_URL is not set; REDIS_URL is not set; '
      + 'TRUSTED_PROXIES is not set; JWT_PRIVATE_KEY is not set; JWT_ISSUER is not set; JWT_AUDIENCE is not set',
  );
});

test('the key script prints a line for .env with a key the API accepts, and a new one each time', async () => {
  const generate = () => run(process.execPath, [join(ROOT, 'apps/api/scripts/generate-jwt-key.mts')], process.env);
  const [first, second] = [await generate(), await generate()];
  expect(first).toMatchObject({ code: 0, stdout: expect.stringMatching(/^JWT_PRIVATE_KEY=[A-Za-z0-9+/=]+\n$/) as unknown });
  expect(second.stdout).not.toBe(first.stdout);
  const value = first.stdout.trim().slice('JWT_PRIVATE_KEY='.length);
  expect(loadConfig({ ...VALID, JWT_PRIVATE_KEY: value }).jwt.privateKey.asymmetricKeyType).toBe('ed25519');
});
