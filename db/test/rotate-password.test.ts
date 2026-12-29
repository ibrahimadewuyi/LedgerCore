import type { Client } from 'pg';
import { run, sqlstate, TestServer } from './support/server';

const server = new TestServer();
let admin: Client;

beforeAll(async () => {
  await server.start();
  admin = await server.connect();
  // Log as much as PostgreSQL can, so a leak would be visible.
  for (const setting of [
    `log_statement = 'all'`,
    'log_min_duration_statement = 0',
    'log_transaction_sample_rate = 1',
    'debug_print_parse = on',
  ]) {
    await admin.query(`ALTER SYSTEM SET ${setting}`);
  }
  await admin.query('SELECT pg_reload_conf()');
});
afterAll(() => server.destroy());

async function serverLog(): Promise<string> {
  const id = (await server.compose('ps', '-q', 'postgres')).trim();
  const { stdout, stderr } = await run('docker', ['logs', id], server.env);
  return stdout + stderr;
}

test('T11: rotation replaces the password and never logs or prints it', async () => {
  const rotated = 'recognisable-ROTATED-value';
  const input = { LEDGERCORE_NEW_PASSWORD: rotated };
  const rotate = ['rotate-password', 'ledgercore_api'];

  // The statement itself fails here, because the role does not exist yet.
  const failed = await server.cli(rotate, input);
  expect(failed.code).toBe(3);
  expect(failed.stderr).toContain('role "ledgercore_api" does not exist');

  // A first password that is set must not leak because the other one is missing.
  const refused = await server.cli(['provision'], { LEDGERCORE_API_PASSWORD: undefined });
  expect(refused.code).toBe(3);

  await server.cliOk(['provision']);
  const hashes = `SELECT rolname, rolpassword FROM pg_authid WHERE rolname <> 'ledgercore_api' ORDER BY 1`;
  const others = (await admin.query(hashes)).rows;
  await server.connect('ledgercore_api');

  const succeeded = await server.cliOk(rotate, input);
  await server.connect('ledgercore_api', rotated);
  expect(await sqlstate(server.connect('ledgercore_api'))).toBe('28P01');
  expect((await admin.query(hashes)).rows).toEqual(others);

  // Controls: the log records ordinary statements and errors, before and after the rotation.
  await admin.query(`SELECT 'control-statement'`);
  expect(await sqlstate(admin.query(`SELECT 'control-error' FROM missing`))).toBe('42P01');
  const log = await serverLog();
  expect(log.includes('CREATE ROLE ledgercore_api')).toBe(true);
  expect(log.includes(`SELECT 'control-statement'`)).toBe(true);
  expect(/STATEMENT: .*control-error/.test(log)).toBe(true);

  const output = [failed, refused, succeeded].map((result) => result.stdout + result.stderr).join('');
  const secrets = [rotated, server.passwords.ledgercore_owner, server.passwords.ledgercore_api];
  // Compare booleans, so a failure does not print the secrets or the whole log.
  expect(secrets.map((secret) => log.includes(secret))).toEqual([false, false, false]);
  expect(secrets.map((secret) => output.includes(secret))).toEqual([false, false, false]);
});
