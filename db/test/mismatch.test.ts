import type { Client } from 'pg';
import { roleState, sqlstate, TestServer } from './support/server';

const server = new TestServer();
let admin: Client;

beforeAll(async () => {
  await server.start();
  await server.cliOk(['provision']);
  admin = await server.connect();
});
afterAll(() => server.destroy());

/** Provision must fail, print every expected line and leave the roles as they were. */
async function expectRefusal(lines: string[]) {
  const before = await roleState(admin);
  const result = await server.cli(['provision']);
  expect(result.code).toBe(3); // psql stopped on an SQL error, not a connection failure
  for (const line of lines) expect(result.stderr).toContain(line);
  expect(result.stderr.match(/^ {2}- /gm)).toHaveLength(lines.length);
  expect(await roleState(admin)).toEqual(before);
}

/** Apply must restore the definition without touching any password. */
async function expectApplyCorrects() {
  const hashes = `SELECT rolname, rolpassword FROM pg_authid WHERE rolname LIKE 'ledgercore%' ORDER BY 1`;
  const before = (await admin.query(hashes)).rows;
  await server.cliOk(['apply']);
  expect((await admin.query(hashes)).rows).toEqual(before);
  await server.cliOk(['provision']);
  await server.connect('ledgercore_api');
}

test('T5, T7: Provision refuses a superuser API role; Apply corrects it', async () => {
  await admin.query('ALTER ROLE ledgercore_api SUPERUSER');
  await expectRefusal(['ledgercore_api: SUPERUSER is true, expected false']);
  await expectApplyCorrects();
  const { rows } = await admin.query(`SELECT rolsuper FROM pg_roles WHERE rolname = 'ledgercore_api'`);
  expect(rows).toEqual([{ rolsuper: false }]);
});

test('T6, T7: Provision refuses an API role that is a member of the owner; Apply corrects it', async () => {
  await admin.query('GRANT ledgercore_owner TO ledgercore_api');
  await expectRefusal(['ledgercore_api is a member of ledgercore_owner']);
  await expectApplyCorrects();
  const api = await server.connect('ledgercore_api');
  expect(await sqlstate(api.query('SET ROLE ledgercore_owner'))).toBe('42501');
});

test('T5, T6, T7: every difference is listed at once, in both directions, and corrected', async () => {
  await admin.query(`
    ALTER ROLE ledgercore_owner CREATEDB;
    ALTER ROLE ledgercore_api CREATEROLE REPLICATION BYPASSRLS NOINHERIT CONNECTION LIMIT 5
      VALID UNTIL '2099-01-01 00:00:00+00';
    ALTER ROLE ledgercore_recon LOGIN;
    CREATE ROLE outsider;
    CREATE ROLE granter;
    GRANT ledgercore_owner TO granter WITH ADMIN OPTION;
    GRANT ledgercore_owner TO outsider GRANTED BY granter;
    GRANT pg_read_all_data TO ledgercore_recon`);
  await expectRefusal([
    'ledgercore_owner: CREATEDB is true, expected false',
    'ledgercore_api: CREATEROLE is true, expected false',
    'ledgercore_api: REPLICATION is true, expected false',
    'ledgercore_api: BYPASSRLS is true, expected false',
    'ledgercore_api: INHERIT is false, expected true',
    'ledgercore_api: CONNECTION LIMIT is 5, expected -1',
    'ledgercore_api: VALID UNTIL is 2099-01-01',
    'ledgercore_recon: LOGIN is true, expected false',
    'granter is a member of ledgercore_owner',
    'outsider is a member of ledgercore_owner (granted by granter)',
    'ledgercore_recon is a member of pg_read_all_data',
  ]);
  await expectApplyCorrects();
  expect((await roleState(admin)).memberships).toEqual([]);
});

test('only development gives the owner CREATEDB', async () => {
  const result = await server.cli(['provision'], { LEDGERCORE_ENV: 'development' });
  expect(result.code).toBe(3);
  expect(result.stderr).toContain('ledgercore_owner: CREATEDB is false, expected true');
  const production = await server.cli(['provision'], { LEDGERCORE_ENV: 'production' });
  expect(production.code).toBe(0);
});
