import type { Client } from 'pg';
import { expectApplyCorrects, expectRefusal } from './support/expectations';
import { roleState, sqlstate, TestServer } from './support/server';

const server = new TestServer();
let admin: Client;

beforeAll(async () => {
  await server.start();
  await server.cliOk(['provision']);
  admin = await server.connect();
});
afterAll(() => server.destroy());

test('T5, T7: Provision refuses a superuser API role; Apply corrects it', async () => {
  await admin.query('ALTER ROLE ledgercore_api SUPERUSER');
  await expectRefusal(server, admin, ['ledgercore_api: SUPERUSER is true, expected false']);
  await expectApplyCorrects(server, admin);
  const { rows } = await admin.query(`SELECT rolsuper FROM pg_roles WHERE rolname = 'ledgercore_api'`);
  expect(rows).toEqual([{ rolsuper: false }]);
});

test('T6, T7: Provision refuses an API role that is a member of the owner; Apply corrects it', async () => {
  await admin.query('GRANT ledgercore_owner TO ledgercore_api');
  await expectRefusal(server, admin, ['ledgercore_api is a member of ledgercore_owner']);
  await expectApplyCorrects(server, admin);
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
  await expectRefusal(server, admin, [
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
  await expectApplyCorrects(server, admin);
  expect((await roleState(admin)).memberships).toEqual([]);
});

test.each(['development', 'ci', 'production'])('in %s the owner has no CREATEDB; Provision refuses it, Apply removes it', async (name) => {
  const environment = { LEDGERCORE_ENV: name };
  await server.cliOk(['provision'], environment);
  await admin.query('ALTER ROLE ledgercore_owner CREATEDB');
  const refused = await server.cli(['provision'], environment);
  expect(refused.code).toBe(3);
  expect(refused.stderr).toContain('ledgercore_owner: CREATEDB is true, expected false');

  await server.cliOk(['apply'], environment);
  await server.cliOk(['provision'], environment);
  const { rows } = await admin.query(`SELECT rolcreatedb FROM pg_roles WHERE rolname = 'ledgercore_owner'`);
  expect(rows).toEqual([{ rolcreatedb: false }]);
});
