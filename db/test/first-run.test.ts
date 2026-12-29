import { roleState, TestServer } from './support/server';

const server = new TestServer();
beforeAll(() => server.start());
afterAll(() => server.destroy());

test('T16: a missing first password is named and nothing is created', async () => {
  const admin = await server.connect();
  const before = await roleState(admin);
  const unset = { LEDGERCORE_OWNER_PASSWORD: undefined, LEDGERCORE_API_PASSWORD: '' };

  const neither = await server.cli(['provision'], unset);
  expect(neither.code).toBe(3);
  expect(neither.stderr).toContain('LEDGERCORE_OWNER_PASSWORD is not set');
  expect(neither.stderr).toContain('LEDGERCORE_API_PASSWORD is not set');

  const onlyOwner = await server.cli(['provision'], { LEDGERCORE_API_PASSWORD: undefined });
  expect(onlyOwner.code).toBe(3);
  expect(onlyOwner.stderr).not.toContain('LEDGERCORE_OWNER_PASSWORD');
  expect(onlyOwner.stderr).toContain('LEDGERCORE_API_PASSWORD is not set');

  expect(before.roles).toEqual([]);
  expect(await roleState(admin)).toEqual(before);
});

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

test('T16: first passwords are not needed unless a login role is missing', async () => {
  const admin = await server.connect();
  const unset = { LEDGERCORE_OWNER_PASSWORD: undefined, LEDGERCORE_API_PASSWORD: undefined };
  await server.cliOk(['provision'], unset);

  // ledgercore_recon has no login, so creating it needs no password either.
  await admin.query('DROP ROLE ledgercore_recon');
  const recreated = await server.cliOk(['provision'], unset);
  expect(recreated.stdout).toContain('created ledgercore_recon');

  await admin.query('DROP ROLE ledgercore_api');
  const refused = await server.cli(['provision'], unset);
  expect(refused.code).toBe(3);
  expect(refused.stderr).toContain('LEDGERCORE_API_PASSWORD is not set');
  expect(refused.stderr).not.toContain('LEDGERCORE_OWNER_PASSWORD');
  expect((await roleState(admin)).roles).toHaveLength(2);

  await server.cliOk(['provision'], { LEDGERCORE_OWNER_PASSWORD: undefined });
  await server.connect('ledgercore_api');
});
