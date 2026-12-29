import { run, TestServer } from './support/server';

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

test('up then down leaves only the PostgreSQL volume, and Redis writes nothing to disk', async () => {
  const docker = async (...args: string[]) => {
    const result = await run('docker', args, server.env);
    if (result.code !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr}`);
    return result.stdout.split('\n').filter(Boolean);
  };
  await server.compose('up', '-d', '--wait');
  const redis = ['exec', '-T', 'redis', 'redis-cli', 'config', 'get'];
  expect((await server.compose(...redis, 'save')).trim()).toBe('save');
  expect((await server.compose(...redis, 'appendonly')).trim().split('\n')).toEqual(['appendonly', 'no']);

  // Anonymous volumes carry no project label, so list them from the containers before removing those.
  const containers = (await server.compose('ps', '-q')).trim().split('\n');
  expect(containers).toHaveLength(2);
  const format = '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}';
  const mounted = await docker('inspect', '--format', format, ...containers);
  await server.stop();
  const existing = await docker('volume', 'ls', '--quiet');
  const left = mounted.filter((name) => existing.includes(name));
  const named = `${server.project}_pgdata`;
  // If this test is about to fail, do not leave the evidence on the machine.
  for (const name of left.filter((name) => name !== named)) await docker('volume', 'rm', name);
  expect(left).toEqual([named]);
});
