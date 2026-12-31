// B15 and B16: whose address is counted and stored.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { canonicalAddress, countedAddress } from '../src/client-address.ts';
import { LOCAL, NO_REDIS, type RunningApi, startApi } from './support/api.ts';
import { AuthClient, PASSWORD } from './support/auth.ts';

test.each([
  ['203.0.113.5', '203.0.113.5', '203.0.113.5'],
  ['::ffff:203.0.113.5', '203.0.113.5', '203.0.113.5'],
  ['::FFFF:cb00:7105', '203.0.113.5', '203.0.113.5'],
  ['0:0:0:0:0:ffff:1.2.3.4', '1.2.3.4', '1.2.3.4'],
  ['2001:DB8:0:1::5', '2001:db8:0:1::5', '2001:db8:0:1::/64'],
  ['2001:db8:0:1:ffff:0:0:1', '2001:db8:0:1:ffff::1', '2001:db8:0:1::/64'],
  ['2001:db8::1', '2001:db8::1', '2001:db8:0:0::/64'],
  ['1:2:3:4:5:6:7:8', '1:2:3:4:5:6:7:8', '1:2:3:4::/64'],
  ['fe80::1%en0', 'fe80::1', 'fe80:0:0:0::/64'],
  ['::1', '::1', '0:0:0:0::/64'],
])('%s is stored as %s and counted as %s', (value, stored, counted) => {
  expect(canonicalAddress(value)).toBe(stored);
  expect(countedAddress(stored)).toBe(counted);
});

test.each(['', 'unknown', '1.2.3', '1.2.3.4:80', '[::1]', '010.1.1.1', '10', '1.2.3.4, 5.6.7.8'])('%j is not an address', (value) => {
  expect(canonicalAddress(value)).toBeUndefined();
});

describeWithDatabase('the address of a request', (db) => {
  let admin: Client;
  beforeAll(async () => {
    admin = await db.connect();
  });

  /** Registers with this header, and returns the address in the audit row and what was logged. */
  async function register(api: RunningApi, forwarded: string | undefined) {
    const [requestId, email] = [randomUUID(), `${randomUUID()}@example.test`];
    const reply = await api.request('/auth/register', {
      body: { email, password: PASSWORD }, requestId, headers: forwarded === undefined ? {} : { 'X-Forwarded-For': forwarded },
    });
    const { rows } = await admin.query<{ ip: string }>('SELECT host(ip_address) AS ip FROM audit_logs WHERE request_id = $1', [requestId]);
    return { status: reply.status, ip: rows[0]?.ip, warnings: api.logs().filter((line) => line.level === 'warn' && line.requestId === requestId) };
  }

  test.each([
    ['with none', []],
    ['with a proxy, but called directly', ['10.9.9.9', '10.0.0.0/8']],
  ])('B15: %s, a forged header changes neither the stored nor the counted address', async (_, proxies) => {
    const api = await startApi(db.server.url('ledgercore_api', db.name), {}, NO_REDIS, proxies);
    try {
      const forged = [undefined, '203.0.113.1', '10.9.9.9', '203.0.113.2, 10.9.9.9', 'secret', ...Array.from({ length: 5 }, (_, i) => `203.0.113.${i}`)];
      for (const header of forged) expect(await register(api, header)).toEqual({ status: 201, ip: LOCAL, warnings: [] });
      expect((await register(api, '203.0.113.99')).status).toBe(429); // the eleventh from this connection
    } finally {
      await api.close();
    }
  });

  describe('through a proxy', () => {
    let api: RunningApi;
    beforeAll(async () => {
      api = await startApi(db.server.url('ledgercore_api', db.name), {}, NO_REDIS, [LOCAL, '10.0.0.0/8', '2001:db8:ffff::/48']);
    });
    afterAll(() => api.close());

    test('B15: the address is the one our proxy added, whatever the caller wrote before it', async () => {
      for (let i = 0; i < 10; i++) {
        expect(await register(api, `198.51.100.${i}, 203.0.113.50`)).toEqual({ status: 201, ip: '203.0.113.50', warnings: [] });
      }
      expect((await register(api, '198.51.100.77, 203.0.113.50')).status).toBe(429);
      expect((await register(api, '203.0.113.50, 198.51.100.77')).status).toBe(201); // someone else
    });

    test.each([
      ['a second proxy is skipped', '198.51.100.1, 203.0.113.51, 10.1.2.3', '203.0.113.51'],
      ['an IPv6 proxy too', '198.51.100.1, 203.0.113.52, 2001:db8:ffff::9', '203.0.113.52'],
      ['a proxy written as IPv4 inside IPv6 too', '198.51.100.1, 203.0.113.53, ::ffff:10.1.2.3', '203.0.113.53'],
      ['IPv4 inside IPv6 is IPv4', '::ffff:203.0.113.54', '203.0.113.54'],
      ['an IPv6 caller is stored in full', '2001:DB8:0:9:0::7', '2001:db8:0:9::7'],
      ['without a header it is the proxy itself', undefined, LOCAL],
    ])('B15: %s', async (_, header, ip) => {
      expect(await register(api, header)).toEqual({ status: 201, ip, warnings: [] });
    });

    test.each(['secret-text', '203.0.113.5:4711', 'unknown', '198.51.100.1, secret-text', '10'])(
      'B15: %j from a trusted proxy gives a warning and the address of the connection', async (header) => {
        const { status, ip, warnings } = await register(api, header);
        expect([status, ip]).toEqual([201, LOCAL]);
        expect(warnings).toEqual([expect.objectContaining({
          msg: 'a trusted proxy sent an X-Forwarded-For that is not an IP address', connection: LOCAL,
        })]);
        expect(JSON.stringify(warnings)).not.toContain('secret');
      },
    );

    test('B16: addresses in one IPv6 /64 share a counter, and those in another do not', async () => {
      for (let i = 0; i < 10; i++) {
        expect(await register(api, `2001:db8:1:2:${i}::${i + 1}`)).toMatchObject({ status: 201 });
      }
      expect((await register(api, '2001:db8:1:2:abcd:ef01:2345:6789')).status).toBe(429);
      expect((await register(api, '2001:db8:1:3::1')).status).toBe(201);
    });

    test('login, refresh and logout store the address, and each token its user agent', async () => {
      const { email, id } = await new AuthClient((path, options) => api.request(path, options)).newUser();
      const agent = `browser-${'x'.repeat(600)}`;
      const from = (address: string, userAgent: string) =>
        new AuthClient((path, options) => api.request(path, { ...options, headers: { ...options.headers, 'User-Agent': userAgent } }), () => address);
      const token = await from('2001:db8::1:2', 'first').newSession(email);
      const next = await from('203.0.113.61', agent).nextToken(token);
      await from('203.0.113.62', 'third').logout(next);
      await from('203.0.113.63', 'fourth').login(email, 'wrong password');

      const { rows: tokens } = await admin.query(
        'SELECT host(ip_address) AS ip, user_agent FROM refresh_tokens WHERE user_id = $1 ORDER BY created_at', [id],
      );
      expect(tokens).toEqual([{ ip: '2001:db8::1:2', user_agent: 'first' }, { ip: '203.0.113.61', user_agent: agent.slice(0, 512) }]);
      const { rows: events } = await admin.query(
        `SELECT action, outcome, host(ip_address) AS ip FROM audit_logs WHERE resource_id = $1 AND action <> 'auth.register' ORDER BY created_at`, [id],
      );
      expect(events).toEqual([
        { action: 'auth.login', outcome: 'SUCCESS', ip: '2001:db8::1:2' },
        { action: 'auth.logout', outcome: 'SUCCESS', ip: '203.0.113.62' },
        { action: 'auth.login', outcome: 'DENIED', ip: '203.0.113.63' },
      ]);
    });
  });
});
