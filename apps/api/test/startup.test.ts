// S10, S16 and S18 with the compiled API as its own process, and a clean shutdown.
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { connect, createServer, type Server } from 'node:net';
import { networkInterfaces } from 'node:os';
import { jest } from '@jest/globals';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { ReadinessService } from '../src/health/readiness.service.ts';
import { eventually, NO_REDIS, spawnApi, startApi } from './support/api.ts';
import { PROBE, ProbeService } from './support/probe.ts';

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** This machine's addresses other than 127.0.0.1. Link-local ones also need an interface name, so not those. */
const otherAddresses = () =>
  Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .map(({ address }) => address)
    .filter((address) => address !== '127.0.0.1' && !address.startsWith('fe80:'));

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 1_000 });
    const answer = (accepted: boolean) => () => {
      socket.destroy();
      resolve(accepted);
    };
    socket.on('connect', answer(true)).on('timeout', answer(false)).on('error', answer(false));
  });
}

async function accepting(port: number): Promise<string[]> {
  const addresses = otherAddresses();
  const answers = await Promise.all(addresses.map((address) => accepts(address, port)));
  return addresses.filter((_, i) => answers[i]);
}

describeWithDatabase('starting and stopping the API', (db) => {
  let admin: Client;
  beforeAll(async () => {
    admin = await db.connect();
  });

  // A process that should have exited, but did not, would otherwise keep Jest running for ever.
  const processes: ChildProcess[] = [];
  afterEach(() => processes.splice(0).forEach((child) => child.kill('SIGKILL')));

  const start = async (change: Record<string, string | undefined> = {}) => {
    const port = await freePort();
    const api = spawnApi({
      LEDGERCORE_ENV: 'ci', API_HOST: '127.0.0.1', API_PORT: String(port), API_DATABASE_URL: db.server.url('ledgercore_api', db.name),
      REDIS_URL: NO_REDIS, ...change,
    });
    processes.push(api.child);
    return { ...api, ready: () => fetch(`http://127.0.0.1:${port}/health/ready`) };
  };

  test('it connects as ledgercore_api, becomes ready, and exits with 0 on SIGTERM', async () => {
    const api = await start();
    await eventually('the API is listening', () => api.output().includes('the API is listening'));
    const response = await api.ready();
    expect([response.status, await response.json()]).toEqual([200, { status: 'ok', database: 'ok', redis: 'degraded' }]);
    api.child.kill('SIGTERM');
    expect(await api.exited).toBe(0);
    expect(api.logs().filter((line) => line.level === 'fatal')).toEqual([]);
  });

  test('S18: with API_HOST=127.0.0.1 it listens on that address only', async () => {
    // Control: a server without a host, as the API would be if it ignored API_HOST, is reachable on another
    // address of this machine. Otherwise the check below could not fail.
    const everywhere: Server = createServer((socket) => socket.destroy()).listen(0);
    await new Promise((resolve) => everywhere.on('listening', resolve));
    const { port } = everywhere.address() as { port: number };
    const reachable = await accepting(port);
    await new Promise((resolve) => everywhere.close(resolve));
    expect(reachable).not.toEqual([]);

    const api = await start({ API_HOST: '127.0.0.1', API_PORT: String(port) });
    await eventually('the API is listening', () => api.output().includes('the API is listening'));
    expect(await accepts('127.0.0.1', port)).toBe(true);
    expect(await accepting(port)).toEqual([]);
    expect(api.logs().find((line) => line.msg === 'the API is listening')).toMatchObject({ host: '127.0.0.1', port });
  });

  async function expectExit(change: Record<string, string | undefined>, problem: string) {
    const api = await start(change);
    await eventually('the API exits', () => api.child.exitCode !== null);
    expect(await api.exited).toBe(1);
    expect(api.logs().filter((line) => line.level === 'fatal')).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ message: problem }) as unknown }),
    ]);
    expect(api.output()).not.toContain('the API is listening');
    return api.output();
  }

  test('S10: as ledgercore_owner it exits and names the role', async () => {
    const output = await expectExit(
      { API_DATABASE_URL: db.server.url('ledgercore_owner', db.name) },
      'session_user is ledgercore_owner, expected ledgercore_api; current_user is ledgercore_owner, expected ledgercore_api',
    );
    expect(output).not.toContain(db.server.passwords.ledgercore_owner);
  });

  // Stored for this test's database only, because other test files share the server.
  const inThisDatabase = `ALTER ROLE ledgercore_api IN DATABASE ${db.name}`;

  test('S10: with a stored session_replication_role it exits and names the setting', async () => {
    await admin.query(`${inThisDatabase} SET session_replication_role = 'replica'`);
    try {
      await expectExit({}, 'session_replication_role is replica, expected origin');
    } finally {
      await admin.query(`${inThisDatabase} RESET ALL`);
    }
  });

  test('S10: with another stored role it exits and names the role', async () => {
    const other = `other_${randomBytes(4).toString('hex')}`;
    await admin.query(`CREATE ROLE ${other}; GRANT ${other} TO ledgercore_api; ${inThisDatabase} SET role = '${other}'`);
    try {
      await expectExit({}, `current_user is ${other}, expected ledgercore_api`);
    } finally {
      await admin.query(`${inThisDatabase} RESET ALL; DROP ROLE ${other}`);
    }
  });

  test.each([
    ['API_HOST', undefined, 'API_HOST is not set'],
    ['API_HOST', 'secret-value:3000', 'API_HOST is invalid: expected an IP address or a host name'],
    ['API_PORT', undefined, 'API_PORT is not set'],
    ['API_DATABASE_URL', 'secret-value', 'API_DATABASE_URL is invalid: expected a postgresql:// URL'],
  ])('S16: with %s=%s it exits with the name and no value', async (name, value, problem) => {
    expect(await expectExit({ [name]: value }, problem)).not.toContain('secret-value');
  });

  test('on shutdown, ready fails first, a running request finishes, then connections close', async () => {
    const api = await startApi(db.server.url('ledgercore_api', db.name), PROBE);
    const probe = api.app.get(ProbeService);
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    // The request waits, then uses the database after the shutdown has begun.
    jest.spyOn(probe, 'countUsers').mockImplementation(async () => {
      started();
      await held;
      return probe.prisma.user.count();
    });
    const readiness = api.app.get(ReadinessService, { strict: false });
    expect((await readiness.check()).status).toBe('ok');

    const request = api.request('/probe/read');
    await running;
    let closed = false;
    const closing = api.app.close().then(() => (closed = true));
    try {
      await eventually('ready fails', async () => (await readiness.check()).status === 'unavailable', 1_000);
      await expect(fetch(`${api.url}/health/live`)).rejects.toThrow(); // no new connections
      expect(closed).toBe(false);
    } finally {
      finish(); // also after a failure, so the shutdown can end
    }
    expect(await request).toMatchObject({ status: 200, body: { users: 0 } });
    await closing;
    await eventually('no connection is left', async () => {
      const { rows } = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = 'ledgercore_api'`,
      );
      return rows[0].n === 0;
    });
  });
});
