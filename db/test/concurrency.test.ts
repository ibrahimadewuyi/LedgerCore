import { roleState, TestServer } from './support/server';

const server = new TestServer();
beforeAll(() => server.start());
afterAll(() => server.destroy());

test('T8: two overlapping Provision runs on a server with no roles both succeed', async () => {
  const admin = await server.connect();
  expect((await roleState(admin)).roles).toEqual([]);

  // Hold the key from db/provision/sql/begin.sql until both runs wait inside their transactions.
  // This makes the overlap certain instead of depending on timing.
  const blocker = await server.connect();
  await blocker.query('SELECT pg_advisory_lock(5011001)');
  const runs = Promise.all([server.cli(['provision']), server.cli(['provision'])]);
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const { rows } = await admin.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
      );
      if (rows[0].waiting === 2) break;
      if (Date.now() > deadline) {
        throw new Error(`only ${rows[0].waiting} of 2 runs waited: ${JSON.stringify(await runs)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await blocker.query('SELECT pg_advisory_unlock(5011001)');
  }

  const results = await runs;
  expect(results.map((result) => [result.code, result.stderr])).toEqual([
    [0, ''],
    [0, ''],
  ]);
  // One run created the roles; the other waited, then saw them.
  const creators = results.filter((result) => result.stdout.includes('created ledgercore_api'));
  expect(creators).toHaveLength(1);
  expect((await roleState(admin)).roles).toHaveLength(3);
});
