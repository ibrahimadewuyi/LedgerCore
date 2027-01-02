// B9 to B14 and B20: every limit, with Redis and in memory alone. The numbers are the LLD's, not the
// code's, so that changing the code fails here. This file starts its own Redis, because it stops it.
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { jest } from '@jest/globals';
import * as argon2 from '@node-rs/argon2';
import type { Client } from 'pg';
import { createClient } from 'redis';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { TestServer } from '../../../db/test/support/server.ts';
import type { Reply, RunningApi } from './support/api.ts';
import type { AuthClient as Auth, AuthReply } from './support/auth.ts';
import { RedisProxy } from './support/redis-proxy.ts';

let passwordChecks = 0;
// Before the API is imported, so that it gets this function. The checks themselves are real.
jest.unstable_mockModule('@node-rs/argon2', () => ({
  ...argon2,
  verify: (hash: string, password: string) => {
    passwordChecks++;
    return argon2.verify(hash, password);
  },
}));
const { ACCESS } = await import('./support/access.ts');
const { eventually, freePort, NO_REDIS, startApi } = await import('./support/api.ts');
const { AuthClient, during, PASSWORD, someAddress, TokenTable } = await import('./support/auth.ts');
const { AccessTokens } = await import('../src/auth/access-tokens.ts');
const { LIMITS } = await import('../src/rate-limit/limits.ts');
const { MEMORY_CAPACITY, MemoryCounters } = await import('../src/rate-limit/memory-counters.ts');
const { RedisService } = await import('../src/redis/redis.service.ts');
const { RateLimiter } = await import('../src/rate-limit/rate-limiter.ts');

const LIMITED = { status: 429, body: { code: 'RATE_LIMITED' } };
const someEmail = () => `${randomUUID()}@example.test`;
/** Moves the clock of the API's memory counters forward. Redis has its own clock. */
const moveMemoryClock = (milliseconds: number) => {
  const now = performance.now.bind(performance);
  return jest.spyOn(performance, 'now').mockImplementation(() => now() + milliseconds);
};
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

describe('MemoryCounters', () => {
  test('a counter lasts 60 seconds from the first attempt, however many follow', () => {
    let now = 1_000;
    const counters = new MemoryCounters(() => now);
    expect(counters.count('a')).toEqual({ count: 1, millisecondsLeft: 60_000 });
    now += 59_999;
    expect(counters.count('a')).toEqual({ count: 2, millisecondsLeft: 1 });
    expect(counters.count('b')).toEqual({ count: 1, millisecondsLeft: 60_000 });
    now += 1;
    expect(counters.count('a')).toEqual({ count: 1, millisecondsLeft: 60_000 });
    expect(counters.count('b')).toMatchObject({ count: 2 });
  });

  test('B14: when full, new subjects are over every limit until old counters end, and existing ones stay', () => {
    let now = 0;
    const counters = new MemoryCounters(() => now);
    counters.count('first');
    now = 10_000;
    for (let i = 1; i < 100_000; i++) expect(counters.count(`${i}`).count === 1).toBe(true);
    now = 20_000;
    expect(counters.count('new')).toEqual({ count: Infinity, millisecondsLeft: 40_000 });
    expect(counters.count('first')).toEqual({ count: 2, millisecondsLeft: 40_000 });
    expect(counters.count('99999')).toEqual({ count: 2, millisecondsLeft: 50_000 });
    now = 60_000; // only `first` has ended, so there is one free place
    expect(counters.count('new')).toMatchObject({ count: 1 });
    expect(counters.count('newer')).toMatchObject({ count: Infinity });
  });
});

describeWithDatabase('rate limits', (db) => {
  const server = new TestServer();
  let admin: Client;
  let owner: Client;
  let redis: ReturnType<typeof createClient>;
  let redisPort = 0;
  let redisUrl = (port: number) => String(port);
  const apis: Record<string, RunningApi> = {};
  beforeAll(async () => {
    [admin, owner] = [await db.connect(), await db.connect('ledgercore_owner')];
    // Docker would choose a new port at each start, and the API could not follow.
    redisPort = await freePort();
    server.env.REDIS_HOST_PORT = String(redisPort);
    await server.compose('up', '-d', '--wait', 'redis');
    redisUrl = (port) => `redis://:${server.env.REDIS_PASSWORD}@127.0.0.1:${port}`;
    const url = redisUrl(redisPort);
    redis = createClient({ url, socket: { reconnectStrategy: false } });
    redis.on('error', () => undefined); // the tests stop it
    await redis.connect();
    const databaseUrl = db.server.url('ledgercore_api', db.name);
    apis.Redis = await startApi(databaseUrl, ACCESS, url);
    apis.memory = await startApi(databaseUrl, ACCESS, NO_REDIS);
    await eventually('the API reaches Redis', async () => (await apis.Redis.request('/health/ready')).body.redis === 'ok');
  });
  afterAll(async () => {
    if (redis?.isOpen) redis.destroy();
    await Promise.all(Object.values(apis).map((api) => api.close()));
    await server.destroy();
  });

  const clientOf = (api: RunningApi): Auth => new AuthClient((path, options) => api.request(path, options));
  const tokenFor = (api: RunningApi, userId: string) =>
    api.app.get(AccessTokens, { strict: false }).sign({ userId, role: 'CUSTOMER' });
  /** Calls a route as this user. */
  const callerOf = async (api: RunningApi, userId: string) => {
    const headers = { Authorization: `Bearer ${await tokenFor(api, userId)}` };
    return (method: string) => api.request('/access/customer', { method, headers });
  };
  const auditRows = async (reply: Reply) =>
    (await admin.query('SELECT FROM audit_logs WHERE request_id = $1', [reply.requestId])).rowCount;

  /** Every attempt but the last must pass the limit. Returns the refusal, after checking what each refusal has. */
  async function expectLimit(api: RunningApi, allowed: number, accepted: number, attempt: (i: number) => Promise<Reply>): Promise<Reply> {
    const statuses: number[] = [];
    for (let i = 0; i < allowed; i++) statuses.push((await attempt(i)).status);
    expect(statuses).toEqual(statuses.map(() => accepted));
    expect(statuses).toHaveLength(allowed);
    const refused = await attempt(allowed);
    expect(refused).toMatchObject(LIMITED);
    const seconds = Number(refused.headers.get('retry-after'));
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(seconds).toBeLessThanOrEqual(60);
    expect(await auditRows(refused)).toBe(0);
    const lines = api.logs('rate limit reached').filter((line) => line.requestId === refused.requestId);
    expect(lines).toEqual([expect.objectContaining({ level: 'warn', limit: expect.any(String) as unknown })]);
    return refused;
  }

  describe.each(['Redis', 'memory'])('with the counters in %s', (store) => {
    let api: RunningApi;
    let auth: Auth;
    beforeAll(() => {
      api = apis[store];
      auth = clientOf(api);
    });

    test('B9: login, 5 for one address and email', async () => {
      const [address, email] = [someAddress(), someEmail()];
      await expectLimit(api, 5, 401, () => auth.from(address).login(email));
      expect((await auth.from(address).login(someEmail())).status).toBe(401);
      expect((await auth.login(email)).status).toBe(401);
      expect(api.logText()).not.toContain(email);
    });

    test('B9: successful logins count too, and spelling an email differently does not help', async () => {
      const [address, { email }] = [someAddress(), await auth.newUser()];
      const spellings = [email, email.toUpperCase(), ` ${email} `];
      await expectLimit(api, 5, 200, (i) => auth.from(address).login(spellings[i % 3]));
    });

    test('B9: login, 30 for one email', async () => {
      const email = someEmail();
      await expectLimit(api, 30, 401, () => auth.login(email));
      expect(api.logText()).not.toContain(email);
    });

    test('B9: login, 60 for one address', async () => {
      const address = someAddress();
      await expectLimit(api, 60, 401, () => auth.from(address).login(someEmail()));
      expect((await auth.login(someEmail())).status).toBe(401);
    });

    test('B9: registration, 10 for one address', async () => {
      const address = someAddress();
      await expectLimit(api, 10, 201, () => auth.from(address).register({ email: someEmail(), password: PASSWORD }));
      expect((await auth.register({ email: someEmail(), password: PASSWORD })).status).toBe(201);
    });

    test('failed registrations count too: a taken email gives 409 ten times, then 429', async () => {
      const [address, { email }] = [someAddress(), await auth.newUser()];
      await expectLimit(api, 10, 409, () => auth.from(address).register({ email, password: PASSWORD }));
      expect(await auth.from(address).register({ email: someEmail(), password: PASSWORD })).toMatchObject(LIMITED);
    });

    test('malformed logins get 400 and are not counted', async () => {
      const [address, email] = [someAddress(), someEmail()];
      const invalid = [JSON.stringify({ email }), JSON.stringify({ email, password: PASSWORD, extra: 1 })];
      const bodies = [`{"email":"${email}"`, ...Array.from({ length: 61 }, (_, i) => invalid[i % 2])]; // more than any limit
      for (const raw of bodies) {
        const reply = await api.request('/auth/login', { raw, headers: { 'X-Forwarded-For': address } });
        expect(reply.status).toBe(400);
      }
      await expectLimit(api, 5, 401, () => auth.from(address).login(email));
    });

    test('logout has no limit', async () => {
      const [address, { id, email }] = [someAddress(), await auth.newUser()];
      const token = await auth.newSession(email);
      // The token still names the user after the first logout, so a limit per user or per address would show.
      for (let i = 0; i < 65; i++) expect((await auth.from(address).logout(token)).status).toBe(204);
      expect(await new TokenTable(admin).live(id)).toEqual([]);
    });

    test('B9 and B20: refresh, 30 for one user; the 429 changes neither the cookie nor the token', async () => {
      const [user, other] = [await auth.newUser(), await auth.newUser()];
      let token = await auth.newSession(user.email);
      const refused = await expectLimit(api, 30, 200, async () => {
        const reply = await auth.refresh(token);
        token = reply.refreshToken || token;
        return reply;
      });
      expect((refused as AuthReply).setCookie).toBeNull();
      expect(await new TokenTable(admin).live(user.id)).toHaveLength(1);
      expect((await auth.refresh(await auth.newSession(other.email))).status).toBe(200);
      // Logout has no limit, and still works with the cookie that was left alone.
      expect((await auth.logout(token)).status).toBe(204);
      expect(await new TokenTable(admin).live(user.id)).toEqual([]);
    });

    test('B9: other requests that are not GET, 30 for one user in total', async () => {
      const [call, other] = [await callerOf(api, randomUUID()), await callerOf(api, randomUUID())];
      await expectLimit(api, 30, 200, (i) => call(i % 2 === 0 ? 'POST' : 'DELETE'));
      expect((await call('GET')).status).toBe(200); // reads are counted separately
      expect((await other('POST')).status).toBe(200);
    });

    if (store === 'Redis') {
      test('B9: GET, 300 for one user', async () => {
        const call = await callerOf(api, randomUUID());
        await expectLimit(api, 300, 200, () => call('GET'));
        expect((await call('POST')).status).toBe(200);
      });
    } else {
      test('B9: GET is allowed without a limit', async () => {
        const call = await callerOf(api, randomUUID());
        for (let i = 0; i < 310; i++) expect((await call('GET')).status).toBe(200);
      });
    }

    test('the limit comes before the role check, so a refused request leaves no DENIED row', async () => {
      const headers = { Authorization: `Bearer ${await tokenFor(api, randomUUID())}` };
      const path = `/access/admin/accounts/${randomUUID()}/freeze`;
      await expectLimit(api, 30, 403, () => api.request(path, { method: 'POST', headers }));
    });

    test('B10: one address that keeps failing Ada\'s login does not lock her out', async () => {
      const [{ email }, attacker] = [await auth.newUser(), auth.from(someAddress())];
      const statuses: number[] = [];
      for (let i = 0; i < 59; i++) statuses.push((await attacker.login(email, 'wrong password')).status);
      expect(statuses).toEqual(statuses.map((_, i) => (i < 5 ? 401 : 429)));
      expect((await auth.login(email)).status).toBe(200);
    });

    test('B11: a real and an unknown email meet the same limits with the same answers', async () => {
      const visible = ({ status, text, headers, requestId }: Reply) => ({
        status, text: text.replace(requestId!, 'id'), headers: [...headers.keys()].sort(), limited: headers.has('retry-after'),
      });
      const attempts = async (email: string) => {
        const seen = [];
        const address = someAddress();
        for (let i = 0; i < 7; i++) seen.push(visible(await auth.from(address).login(email, 'wrong password')));
        for (let i = 0; i < 27; i++) seen.push(visible(await auth.login(email, 'wrong password')));
        return seen;
      };
      const [known, unknown] = [await attempts((await auth.newUser()).email), await attempts(someEmail())];
      expect(known.map((reply) => reply.status)).toEqual([
        ...Array<number>(5).fill(401), 429, 429, ...Array<number>(25).fill(401), 429, 429,
      ]);
      expect(unknown).toEqual(known);
    });

    test('B12: of 50 simultaneous logins for one address and email, exactly 5 reach the password check', async () => {
      const [{ email }, address] = [await auth.newUser(), someAddress()];
      passwordChecks = 0;
      const replies = await Promise.all(Array.from({ length: 50 }, () => auth.from(address).login(email, 'wrong password')));
      expect(passwordChecks).toBe(5);
      expect(replies.map((reply) => reply.status).sort()).toEqual([...Array<number>(5).fill(401), ...Array<number>(45).fill(429)]);
    });
  });

  describe('the counters in Redis', () => {
    const keysOf = async (part: string) => (await redis.keys(`*${part}*`)).sort();

    test('they have an expiry from the first attempt, which later ones do not extend, and then start again', async () => {
      const [address, email, auth] = [someAddress(), someEmail(), clientOf(apis.Redis)];
      await auth.from(address).login(email);
      const key = `rate:login-address-email:${address}:${sha256(email)}`;
      const left = await redis.pTTL(key);
      expect(left).toBeGreaterThan(50_000);
      expect(left).toBeLessThanOrEqual(60_000);
      // Instead of waiting a minute, move the end closer, as time would: in Redis and in the API's memory.
      await redis.pExpire(key, 3_000);
      const clock = moveMemoryClock(57_000);
      try {
        for (let i = 0; i < 4; i++) expect((await auth.from(address).login(email)).status).toBe(401);
        const refused = await auth.from(address).login(email);
        expect(refused).toMatchObject(LIMITED);
        expect(Number(refused.headers.get('retry-after'))).toBeLessThanOrEqual(3);
        await eventually('the counter ends', async () => (await redis.exists(key)) === 0);
        expect((await auth.from(address).login(email)).status).toBe(401);
        expect(await redis.get(key)).toBe('1');
        expect(await redis.pTTL(key)).toBeGreaterThan(50_000);
      } finally {
        clock.mockRestore();
      }
    });

    test('a refused login counts against no later counter, and no key holds the typed email', async () => {
      const [address, email, auth] = [someAddress(), someEmail(), clientOf(apis.Redis)];
      const pair = `rate:login-address-email:${address}:${sha256(email)}`;
      const byEmail = `rate:login-email:${sha256(email)}`;
      for (let i = 0; i < 8; i++) await auth.from(address).login(email);
      expect(await redis.mGet([`rate:login-address:${address}`, pair, byEmail])).toEqual(['8', '8', '5']);

      // Now the address itself is over its limit, so the next email is not counted at all.
      await redis.set(`rate:login-address:${address}`, 60, { expiration: 'KEEPTTL' });
      const next = someEmail();
      expect(await auth.from(address).login(next)).toMatchObject(LIMITED);
      expect(await keysOf(sha256(next))).toEqual([]);
      expect(await keysOf('@')).toEqual([]);
      expect(await keysOf(email.split('@')[0])).toEqual([]);
    });

    test('a login that starts again because the hash changed counts once', async () => {
      const auth = clientOf(apis.Redis);
      const [user, address] = [await auth.newUser(), someAddress()];
      const changed = await argon2.hash(PASSWORD);
      passwordChecks = 0;
      const reply = await during(owner, admin, user.id,
        () => owner.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, changed]), () => auth.from(address).login(user.email));
      expect([reply.status, passwordChecks]).toEqual([200, 2]);
      const hashed = sha256(user.email);
      expect(await redis.mGet([`rate:login-address:${address}`, `rate:login-address-email:${address}:${hashed}`, `rate:login-email:${hashed}`]))
        .toEqual(['1', '1', '1']);
    });
  });

  test('the counter and its expiry reach Redis as one script', async () => {
    const [address, monitor, lines] = [someAddress(), redis.duplicate(), [] as string[]];
    monitor.on('error', () => undefined);
    await monitor.connect();
    try {
      await monitor.monitor((line) => void lines.push(line));
      const key = `rate:login-address:${address}`;
      await clientOf(apis.Redis).from(address).login(someEmail());
      const commands = () => lines.filter((line) => line.includes(key));
      await eventually('Redis reports the commands', () => commands().length >= 4);
      const names = (part: string[]) => part.map((line) => /\] "(\w+)"/.exec(line)?.[1].toUpperCase());
      const inScript = (line: string) => / lua\] /.test(line);
      expect(names(commands().filter((line) => !inScript(line)))).toEqual(['EVAL']);
      expect(names(commands().filter(inScript))).toEqual(['INCR', 'PEXPIRE', 'PTTL']);
    } finally {
      monitor.destroy();
    }
  });

  describe('counting in memory and in Redis', () => {
    let proxy: RedisProxy;
    let api: RunningApi;
    let auth: Auth;
    // A second copy of the API, whose connection to Redis the tests control.
    beforeAll(async () => {
      proxy = await RedisProxy.start(redisPort);
      api = await startApi(db.server.url('ledgercore_api', db.name), ACCESS, redisUrl(proxy.port));
      auth = clientOf(api);
      await redisIsUp(api);
    });
    afterEach(() => proxy.release());
    afterAll(async () => {
      await api?.close();
      proxy?.close();
    });
    const redisIsUp = (of: RunningApi) =>
      eventually('the API reaches Redis', async () => (await of.request('/health/ready')).body.redis === 'ok');
    const redisIsDown = (of: RunningApi) =>
      eventually('the API notices', async () => (await of.request('/health/ready')).body.redis === 'degraded');
    const pairKey = (address: string, email: string) => `rate:login-address-email:${address}:${sha256(email)}`;
    const retryAfter = (reply: Reply) => Number(reply.headers.get('retry-after'));
    async function fail(from: Auth, email: string, times: number) {
      for (let i = 0; i < times; i++) expect((await from.login(email)).status).toBe(401);
    }

    test.each([0, 3, 5])('B12: of 50 simultaneous logins, exactly 5 reach the password check when only %i counts of the pair arrive in time', async (inTime) => {
      const [{ email }, address] = [await auth.newUser(), someAddress()];
      passwordChecks = 0;
      proxy.holdAfter(50 + inTime); // the 50 counts of the address come first
      const replies = await Promise.all(Array.from({ length: 50 }, () => auth.from(address).login(email, 'wrong password')));
      expect(proxy.held).toBe(true); // so some answers were really late
      expect(passwordChecks).toBe(5);
      expect(replies.map((reply) => reply.status).sort()).toEqual([...Array<number>(5).fill(401), ...Array<number>(45).fill(429)]);
      proxy.release();
      // Redis had counted them all, although the API did not know.
      await eventually('Redis has counted', async () => (await redis.get(pairKey(address, email))) === '50');
    });

    test('B12a: after 5 attempts answered by Redis, one whose answer is late gets 429', async () => {
      const [address, email] = [someAddress(), someEmail()];
      await fail(auth.from(address), email, 5);
      expect(await redis.get(pairKey(address, email))).toBe('5');
      proxy.holdAfter(1); // the address in time, the pair late
      expect(await auth.from(address).login(email)).toMatchObject(LIMITED);
      expect(proxy.held).toBe(true);
    });

    test('B12b: after 5 attempts, deleted counters in Redis do not give new ones', async () => {
      const [address, email] = [someAddress(), someEmail()];
      await fail(auth.from(address), email, 5);
      expect(await redis.del(pairKey(address, email))).toBe(1);
      expect(await auth.from(address).login(email)).toMatchObject(LIMITED);
      expect(await redis.get(pairKey(address, email))).toBe('1'); // it was still counted there
    });

    test('B12b: attempts before and while Redis is down still count when it comes back empty', async () => {
      const [address, email] = [someAddress(), someEmail()];
      await fail(auth.from(address), email, 3);
      await server.compose('stop', 'redis');
      await redisIsDown(api);
      await fail(auth.from(address), email, 2);
      await server.compose('up', '-d', '--wait', 'redis');
      await redis.connect(); // this client does not reconnect by itself
      await Promise.all([redisIsUp(api), redisIsUp(apis.Redis)]);
      expect(await redis.dbSize()).toBe(0);
      expect(await auth.from(address).login(email)).toMatchObject(LIMITED);
      expect(await redis.get(pairKey(address, email))).toBe('1');
    });

    test('two copies of the API share a limit, although neither has seen all attempts', async () => {
      const [address, email] = [someAddress(), someEmail()];
      const other = clientOf(apis.Redis);
      await fail(auth.from(address), email, 3);
      await fail(other.from(address), email, 2);
      expect(await auth.from(address).login(email)).toMatchObject(LIMITED);
      expect(await other.from(address).login(email)).toMatchObject(LIMITED);
    });

    describe('Retry-After', () => {
      /** An address and email over the limit in both. Memory ends in about a minute. */
      async function overInBoth() {
        const [address, email] = [someAddress(), someEmail()];
        await fail(auth.from(address), email, 5);
        expect(retryAfter(await auth.from(address).login(email))).toBeGreaterThan(50);
        return { attempt: () => auth.from(address).login(email), key: pairKey(address, email) };
      }

      test('follows memory if that ends last', async () => {
        const { attempt, key } = await overInBoth();
        await redis.pExpire(key, 20_000);
        expect(retryAfter(await attempt())).toBeGreaterThan(50);
      });

      test('follows Redis if that ends last', async () => {
        const { attempt } = await overInBoth();
        const clock = moveMemoryClock(40_000);
        try {
          expect(retryAfter(await attempt())).toBeGreaterThan(50);
          // Control: memory really ends earlier, and without Redis it decides.
          proxy.holdAfter(0);
          expect(retryAfter(await attempt())).toBeLessThanOrEqual(20);
        } finally {
          clock.mockRestore();
        }
      });

      test('ignores a counter that is not over the limit', async () => {
        const [address, email] = [someAddress(), someEmail()];
        await redis.set(pairKey(address, email), 5, { expiration: { type: 'PX', value: 20_000 } });
        const byRedis = await auth.from(address).login(email); // the first in memory, for a minute
        expect(byRedis).toMatchObject(LIMITED);
        expect(retryAfter(byRedis)).toBeLessThanOrEqual(20);

        const { attempt, key } = await overInBoth();
        const clock = moveMemoryClock(40_000);
        try {
          await redis.set(key, 1, { expiration: { type: 'PX', value: 60_000 } });
          const byMemory = await attempt();
          expect(byMemory).toMatchObject(LIMITED);
          expect(retryAfter(byMemory)).toBeLessThanOrEqual(20);
        } finally {
          clock.mockRestore();
        }
      });
    });

    test('at most 1,000 commands wait for Redis; the next ones fail at once and are not sent', async () => {
      const [counters, key] = [api.app.get(RedisService, { strict: false }), `rate:test:${randomUUID()}`];
      proxy.holdAfter(0);
      const settled: unknown[] = [];
      const all = Array.from({ length: 1_200 }, () => counters.count(key, 60_000).then((counter) => settled.push(counter)));
      // Runs before any timer, so none of these can be a timeout.
      const atOnce = await new Promise((resolve) => setImmediate(() => resolve(settled.length)));
      expect(atOnce).toBe(200);
      await Promise.all(all);
      expect(settled.filter((counter) => counter !== undefined)).toEqual([]);
      proxy.release();
      await eventually('Redis has counted those that were sent', async () => (await redis.get(key)) === '1000');
    });

    test('B14: when memory is full, Redis decides alone for new subjects, and existing counters stay; GET uses no memory', async () => {
      const link = await RedisProxy.start(redisPort);
      const full = await startApi(db.server.url('ledgercore_api', db.name), ACCESS, redisUrl(link.port));
      try {
        await redisIsUp(full);
        const client = clientOf(full);
        const read = async () => (await (await callerOf(full, randomUUID()))('GET')).status;
        const [address, email, early] = [someAddress(), someEmail(), await callerOf(full, randomUUID())];
        await fail(client.from(address), email, 1);
        expect((await early('POST')).status).toBe(200);
        for (let i = 0; i < 20; i++) expect(await read()).toBe(200);

        link.disconnect(); // so that filling needs no 100,000 answers
        await redisIsDown(full);
        for (let i = 0; i < 20; i++) expect(await read()).toBe(200);
        const limiter = full.app.get(RateLimiter, { strict: false });
        let added = 0;
        const fill = async () => {
          for (; added <= MEMORY_CAPACITY; added++) await limiter.take(LIMITS.otherByUser, `filler-${added}`);
        };
        await expect(fill()).rejects.toMatchObject({ status: 429 });
        // The login used three counters and the POST one. The 40 users who only read used none.
        expect(added).toBe(100_000 - 4);
        const refused = someEmail();
        expect(await client.login(refused)).toMatchObject(LIMITED);

        link.reconnect();
        await redisIsUp(full);
        const [newAddress, newEmail] = [someAddress(), someEmail()];
        await fail(client.from(newAddress), newEmail, 5);
        const limited = await client.from(newAddress).login(newEmail);
        expect(limited).toMatchObject(LIMITED);
        expect(await redis.get(pairKey(newAddress, newEmail))).toBe('6');
        expect(retryAfter(limited)).toBeGreaterThan(30); // from Redis: the oldest counter in memory ends earlier
        expect((await client.login(refused)).status).toBe(401);
        // Existing counters still count in memory, also after Redis has lost them.
        await fail(client.from(address), email, 4);
        await redis.del(pairKey(address, email));
        expect(await client.from(address).login(email)).toMatchObject(LIMITED);

        link.disconnect();
        await redisIsDown(full);
        expect(await client.login(someEmail())).toMatchObject(LIMITED);
        for (let i = 0; i < 29; i++) expect((await early('POST')).status).toBe(200);
        expect(await early('POST')).toMatchObject(LIMITED);
      } finally {
        await full.close();
        link.close();
      }
    });
  });

  describe('B13: Redis fails', () => {
    /** Reads work, and login and other writes are still limited. No request takes much longer than 100 ms for each counter. */
    async function expectFallback(api: RunningApi) {
      const auth = clientOf(api);
      const timed = async <T>(counters: number, request: () => Promise<T>): Promise<T> => {
        const started = performance.now();
        const reply = await request();
        expect(performance.now() - started).toBeLessThan(counters * 100 + 400); // 400 for the request itself
        return reply;
      };
      const [address, email, call] = [someAddress(), someEmail(), await callerOf(api, randomUUID())];
      for (let i = 0; i < 5; i++) expect((await timed(3, () => auth.from(address).login(email))).status).toBe(401);
      expect(await timed(2, () => auth.from(address).login(email))).toMatchObject(LIMITED);
      await redisDownFor(api, 301, () => call('GET'));
      for (let i = 0; i < 30; i++) expect((await timed(1, () => call('POST'))).status).toBe(200);
      expect(await timed(1, () => call('POST'))).toMatchObject(LIMITED);
      expect((await api.request('/health/ready')).body).toMatchObject({ status: 'ok', redis: 'degraded' });
    }
    /** More reads than the limit, in parallel because each may wait for the timeout. */
    async function redisDownFor(api: RunningApi, reads: number, read: () => Promise<Reply>) {
      const replies = await Promise.all(Array.from({ length: reads }, read));
      expect(replies.filter((reply) => reply.status !== 200)).toEqual([]);
      expect(api.logs('Redis is unavailable').length).toBeGreaterThan(0);
    }

    // Its client never becomes ready, so nothing is sent and no timeout is involved. The next test covers the timeout.
    test('it accepts connections but never completes the handshake, so it is down from the start', async () => {
      const sockets = new Set<Socket>();
      const silent: Server = createServer((socket) => void sockets.add(socket.on('error', () => undefined).resume())).listen(0, '127.0.0.1');
      await new Promise((resolve) => silent.on('listening', resolve));
      const { port } = silent.address() as { port: number };
      const api = await startApi(db.server.url('ledgercore_api', db.name), ACCESS, `redis://127.0.0.1:${port}`);
      try {
        await eventually('the API connects', () => sockets.size > 0);
        const [auth, address, email] = [clientOf(api), someAddress(), someEmail()];
        for (let i = 0; i < 5; i++) expect((await auth.from(address).login(email)).status).toBe(401);
        expect(await auth.from(address).login(email)).toMatchObject(LIMITED);
        expect((await (await callerOf(api, randomUUID()))('GET')).status).toBe(200);
      } finally {
        sockets.forEach((socket) => socket.destroy());
        silent.close();
        await api.close();
      }
    });

    // Commands are sent and never answered, so each one ends with the 100 ms timeout.
    test('it stops answering while connected, and is used again once it answers', async () => {
      const api = apis.Redis;
      await server.compose('pause', 'redis');
      try {
        await expectFallback(api);
      } finally {
        await server.compose('unpause', 'redis');
      }
      const [address, email] = [someAddress(), someEmail()];
      await eventually('Redis counts again', async () => {
        await clientOf(api).from(address).login(email);
        return (await redis.exists(`rate:login-address:${address}`)) === 1;
      });
    });

    test('it is stopped', async () => {
      await server.compose('stop', 'redis');
      await expectFallback(apis.Redis);
    });
  });

  test('B14: when memory is full, new subjects get 429, and existing counters stay', async () => {
    // Its own API: in a shared one, a counter of an earlier test can end and leave a free place.
    const api = await startApi(db.server.url('ledgercore_api', db.name), ACCESS, NO_REDIS);
    const now = performance.now();
    const clock = jest.spyOn(performance, 'now').mockReturnValue(now); // stands still, so no counter ends here either
    try {
      const auth = clientOf(api);
      const [address, email, early] = [someAddress(), someEmail(), await callerOf(api, randomUUID())];
      expect((await early('POST')).status).toBe(200);
      expect((await auth.from(address).login(email)).status).toBe(401);

      const limiter = api.app.get(RateLimiter, { strict: false });
      let added = 0;
      const fill = async () => {
        for (; added <= MEMORY_CAPACITY; added++) await limiter.take(LIMITS.otherByUser, `filler-${added}`);
      };
      await expect(fill()).rejects.toMatchObject({ status: 429 });
      expect(added).toBe(100_000 - 4); // the POST used one counter and the login three

      const late = await callerOf(api, randomUUID());
      expect(await late('POST')).toMatchObject(LIMITED);
      expect(await auth.login(someEmail())).toMatchObject(LIMITED);
      expect((await late('GET')).status).toBe(200);
      for (let i = 0; i < 29; i++) expect((await early('POST')).status).toBe(200);
      expect(await early('POST')).toMatchObject(LIMITED);
      expect((await auth.from(address).login(email)).status).toBe(401);
    } finally {
      clock.mockRestore();
      await api.close();
    }
  });
});
