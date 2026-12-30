// S11, S14 and S15: what makes a running API ready, on a private copy of the database.
import { readdirSync } from 'node:fs';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { jest } from '@jest/globals';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { ROOT, sqlstate } from '../../../db/test/support/server.ts';
import { ConnectionCheck } from '../src/database/connection-check.ts';
import { REQUIRED_MIGRATION } from '../src/health/required-migration.ts';
import { eventually, type RunningApi, startApi } from './support/api.ts';
import { PROBE, ProbeService } from './support/probe.ts';

test('the API requires the newest migration in db/migrations', () => {
  const folders = readdirSync(join(ROOT, 'db/migrations'), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  expect(REQUIRED_MIGRATION).toBe(folders.map((entry) => entry.name).sort().at(-1));
});

describeWithDatabase('readiness', (db) => {
  let admin: Client;
  let api: RunningApi;
  beforeAll(async () => {
    admin = await db.connect();
    api = await startApi(db.server.url('ledgercore_api', db.name), PROBE);
  });
  afterAll(() => api.close());

  /** The answer of a new check. The previous one is reused for a second. */
  const ready = async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_050));
    return api.request('/health/ready');
  };
  const OK = { status: 200, body: { status: 'ok', database: 'ok', redis: 'degraded' } };
  const UNAVAILABLE = { status: 503, body: { status: 'unavailable', database: 'unavailable', redis: 'degraded' } };

  test('S11: a bad setting added while running stops new connections, not good ones, until it is removed', async () => {
    const probe = api.app.get(ProbeService);
    expect((await api.request('/probe/read')).status).toBe(200); // leaves one good connection in the pool
    await admin.query(`ALTER DATABASE ${db.name} SET session_replication_role = 'replica'`);
    try {
      expect(await ready()).toMatchObject(UNAVAILABLE);
      expect((await api.request('/health/live')).status).toBe(200);

      // The good connection still works, and while it is busy a request needs a new one.
      await probe.transactions.run(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        expect(await api.request('/probe/read')).toMatchObject({ status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });
        await tx.$queryRaw`SELECT 1`;
      });
      expect((await api.request('/probe/read')).status).toBe(200);
      expect(api.logs('database connection refused')).toEqual([
        expect.objectContaining({
          level: 'error',
          error: expect.objectContaining({ message: 'session_replication_role is replica, expected origin' }) as unknown,
        }),
      ]);
    } finally {
      await admin.query(`ALTER DATABASE ${db.name} RESET ALL`);
    }
    expect(await ready()).toMatchObject(OK);
  });

  describe('S14: the migration', () => {
    const set = (assignment: string) =>
      admin.query(`UPDATE _prisma_migrations SET ${assignment} WHERE migration_name = $1`, [REQUIRED_MIGRATION]);
    const add = (name: string, finished: string, rolledBack: string) =>
      admin.query(
        `INSERT INTO _prisma_migrations (id, checksum, migration_name, finished_at, rolled_back_at)
         VALUES (gen_random_uuid()::text, 'x', $1, ${finished}, ${rolledBack})`, [name],
      );
    let saved: string;
    beforeAll(async () => {
      saved = (await admin.query<{ finished_at: string }>(
        'SELECT finished_at::text FROM _prisma_migrations WHERE migration_name = $1', [REQUIRED_MIGRATION],
      )).rows[0].finished_at;
    });
    afterEach(async () => {
      await admin.query('DELETE FROM _prisma_migrations WHERE checksum = $1', ['x']);
      await set(`migration_name = migration_name, rolled_back_at = NULL, finished_at = '${saved}'`);
    });

    test.each([
      ['unfinished', 'finished_at = NULL'],
      ['rolled back', 'rolled_back_at = now()'],
      ['rolled back after a failure', 'finished_at = NULL, rolled_back_at = now()'],
    ])('%s: ready fails', async (_, assignment) => {
      await set(assignment);
      expect(await ready()).toMatchObject(UNAVAILABLE);
    });

    test('missing: ready fails, and simultaneous calls share one check', async () => {
      await admin.query(`UPDATE _prisma_migrations SET migration_name = 'hidden' WHERE migration_name = $1`, [REQUIRED_MIGRATION]);
      try {
        expect(await ready()).toMatchObject(UNAVAILABLE);
        await new Promise((resolve) => setTimeout(resolve, 1_050));
        const failures = () => api.logs('not ready: the database check failed').length;
        const before = failures();
        const replies = await Promise.all(Array.from({ length: 20 }, () => api.request('/health/ready')));
        expect(replies.map((reply) => reply.status)).toEqual(replies.map(() => 503));
        expect(failures()).toBe(before + 1);
        expect(replies[0].text).not.toContain('migration'); // the reason is only in the log
        expect(api.logs('not ready: the database check failed').at(-1)).toMatchObject({
          level: 'error', error: { message: `migration ${REQUIRED_MIGRATION} is not applied` },
        });
      } finally {
        await admin.query(`UPDATE _prisma_migrations SET migration_name = $1 WHERE migration_name = 'hidden'`, [REQUIRED_MIGRATION]);
      }
      expect(await ready()).toMatchObject(OK);
    });

    test('applied again after a rolled back attempt: ready passes', async () => {
      await add(REQUIRED_MIGRATION, 'NULL', 'now()');
      expect(await ready()).toMatchObject(OK);
    });

    test('a newer migration is applied: ready passes', async () => {
      await add('29990101000000_newer', 'now()', 'NULL');
      expect(await ready()).toMatchObject(OK);
    });
  });

  test('S15: the API cannot read the migration logs', async () => {
    const client = await db.connect('ledgercore_api');
    expect(await sqlstate(client.query('SELECT logs FROM _prisma_migrations'))).toBe('42501');
    expect(await sqlstate(client.query('SELECT * FROM _prisma_migrations'))).toBe('42501');
  });

  describe('a lost connection does not stop the API', () => {
    const POOLED = '%"public"."users"%'; // the last query of a connection that served /probe/read
    const terminate = (query: string) =>
      admin.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = current_database() AND usename = 'ledgercore_api' AND query LIKE $1`, [query],
      );
    const reconnects = () =>
      eventually('the pool reconnects', async () => (await api.request('/probe/read')).status === 200, 5_000);

    test('while it is idle in the pool', async () => {
      expect((await api.request('/probe/read')).status).toBe(200);
      expect((await terminate(POOLED)).rowCount).toBeGreaterThan(0);
      await reconnects();
    });

    test('while it is being checked, when neither the pool nor Prisma listens for its errors', async () => {
      await terminate(POOLED); // so the next request needs a new connection
      const verify = jest.spyOn(api.app.get(ConnectionCheck), 'verify').mockImplementationOnce(async (connection) => {
        const query = connection.query('SELECT 1');
        // The network fails: unlike a terminated session, PostgreSQL sends no error first.
        (connection as unknown as { connection: { stream: Socket } }).connection.stream.destroy();
        await query;
      });
      try {
        await eventually('the check ran', async () => {
          await api.request('/probe/read');
          return verify.mock.calls.length > 0;
        }, 5_000);
      } finally {
        verify.mockRestore();
      }
      await reconnects();
    });
  });
});
