import { TestServer } from './support/server';

const server = new TestServer();
beforeAll(() => server.start());
afterAll(() => server.destroy());

test('T12: data survives when the PostgreSQL container is recreated', async () => {
  const containerId = async () => (await server.compose('ps', '-q', 'postgres')).trim();
  const before = await containerId();
  const admin = await server.connect();
  await admin.query('CREATE TABLE survivor AS SELECT 42 AS n');

  // Remove and create, not restart: only the named volume carries over.
  await server.stop();
  await expect(server.connect()).rejects.toThrow('no assigned port');
  await server.start();

  expect(await containerId()).not.toBe(before);
  const { rows } = await (await server.connect()).query('SELECT n FROM survivor');
  expect(rows).toEqual([{ n: 42 }]);
});
