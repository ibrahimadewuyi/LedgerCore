// S12 and S13 stop real servers, so this file starts its own.
import { createServer } from 'node:net';
import { TestServer } from '../../../db/test/support/server.ts';
import { eventually, type RunningApi, startApi } from './support/api.ts';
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
});
