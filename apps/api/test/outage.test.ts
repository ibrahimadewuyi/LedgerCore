// S12 and S13 stop real servers and S17 changes a role's password, so this file starts its own.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { sqlstate, TestServer } from '../../../db/test/support/server.ts';
import { eventually, NO_REDIS, type RunningApi, spawnApi, startApi } from './support/api.ts';
import { PROBE } from './support/probe.ts';

/** Two different free ports. Docker would choose new ones at each start, and the API could not follow. */
async function freePorts(): Promise<number[]> {
  const servers = [createServer(), createServer()].map((server) => server.listen(0, '127.0.0.1'));
  await Promise.all(servers.map((server) => new Promise((resolve) => server.on('listening', resolve))));
  const ports = servers.map((server) => (server.address() as { port: number }).port);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}

describe('outages', () => {
  const server = new TestServer();
  let api: RunningApi;

  beforeAll(async () => {
    const [postgresPort, redisPort] = await freePorts();
    Object.assign(server.env, { POSTGRES_HOST_PORT: String(postgresPort), REDIS_HOST_PORT: String(redisPort) });
    await server.start();
    await server.compose('up', '-d', '--wait', 'redis');
    await server.cliOk(['provision']);
    await server.migrate();
    const databaseUrl = server.url('ledgercore_api');
    await server.compose('stop', 'postgres');
    // S12 begins here: PostgreSQL is down when the API starts.
    api = await startApi(databaseUrl, PROBE, `redis://:${server.env.REDIS_PASSWORD}@127.0.0.1:${redisPort}`);
  });
  afterAll(async () => {
    await api?.close();
    await server.destroy();
  });

  const start = (service: string) => server.compose('up', '-d', '--wait', service);
  const ready = async () => (await api.request('/health/ready')).body;
  const expectReady = (what: string, expected: Record<string, string>) =>
    eventually(what, async () => JSON.stringify(await ready()) === JSON.stringify(expected));
  const expectLive = async () => expect((await api.request('/health/live')).status).toBe(200);
  const UP = { status: 'ok', database: 'ok', redis: 'ok' };
  const DATABASE_DOWN = { status: 'unavailable', database: 'unavailable', redis: 'ok' };

  test('S12: the API starts without PostgreSQL, and ready follows it without a restart', async () => {
    await expectReady('ready fails at the start', DATABASE_DOWN);
    await expectLive();
    await start('postgres');
    await expectReady('ready passes', UP);
    expect((await api.request('/probe/read')).status).toBe(200);

    await server.compose('stop', 'postgres');
    await expectReady('ready fails again', DATABASE_DOWN);
    await expectLive();
    expect(await api.request('/probe/read')).toMatchObject({ status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });

    await start('postgres');
    await expectReady('ready recovers', UP);
    expect((await api.request('/probe/read')).status).toBe(200);
  });

  test('S13: without Redis, ready passes and reports degraded', async () => {
    await server.compose('stop', 'redis');
    await expectReady('Redis is reported', { ...UP, redis: 'degraded' });
    expect((await api.request('/health/ready')).status).toBe(200);
    await expectLive();
    await start('redis');
    await expectReady('Redis recovers', UP);
  });

  test('S17: with a wrong password the API starts unready, and recovers once the password is right', async () => {
    const password = server.passwords.ledgercore_api;
    const wrong = randomBytes(16).toString('hex');
    // Control: PostgreSQL demands a password here. With a trust rule, any password would work.
    expect(await sqlstate(server.connect('ledgercore_api', wrong))).toBe('28P01');

    const [port] = await freePorts();
    const databaseUrl = server.url('ledgercore_api').replace(password, wrong);
    const process = spawnApi({
      LEDGERCORE_ENV: 'ci', API_HOST: '127.0.0.1', API_PORT: String(port), API_DATABASE_URL: databaseUrl, REDIS_URL: NO_REDIS,
    });
    const get = (path: string) => fetch(`http://127.0.0.1:${port}/health/${path}`);
    const admin = await server.connect();
    try {
      expect(await process.logged('the API is listening')).toHaveLength(1);
      expect(process.child.exitCode).toBeNull();
      expect((await get('live')).status).toBe(200);
      const refused = await get('ready');
      expect([refused.status, await refused.json()]).toEqual([
        503, { status: 'unavailable', database: 'unavailable', redis: 'degraded' },
      ]);
      for (const msg of ['started without a database connection', 'not ready: the database check failed']) {
        expect(JSON.stringify(await process.logged(msg))).toContain('"sqlstate":"28P01"');
      }

      await admin.query(`ALTER ROLE ledgercore_api PASSWORD '${wrong}'`);
      await eventually('ready recovers', async () => (await get('ready')).status === 200);
      expect(process.child.exitCode).toBeNull(); // the same process
      // A normal stop, so the shutdown's own lines are checked too.
      process.child.kill('SIGTERM');
      expect(await process.ended()).toBe(0);
      expect(process.output()).not.toContain(wrong);
    } finally {
      await admin.query(`ALTER ROLE ledgercore_api PASSWORD '${password}'`);
      process.child.kill('SIGKILL');
      await process.ended();
    }
  });
});
