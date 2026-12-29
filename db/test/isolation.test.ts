import type { Client } from 'pg';
import { roleState, sqlstate, TestServer } from './support/server';

const server = new TestServer();
let admin: Client;
let owner: Client;
let api: Client;

beforeAll(async () => {
  await server.start();
  await server.cliOk(['provision']);
  admin = await server.connect();
  owner = await server.connect('ledgercore_owner');
  api = await server.connect('ledgercore_api');
});
afterAll(() => server.destroy());

test('T1: ledgercore_api has no special rights and is not a member of the owner', async () => {
  const { rows } = await api.query(
    `SELECT current_user::text AS role, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls,
            pg_has_role(current_user, 'ledgercore_owner', 'MEMBER') AS owner_member,
            (SELECT count(*)::int FROM pg_auth_members WHERE member = r.oid) AS memberships
     FROM pg_roles r WHERE rolname = current_user`,
  );
  expect(rows).toEqual([
    {
      role: 'ledgercore_api',
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolbypassrls: false,
      owner_member: false,
      memberships: 0,
    },
  ]);
  // The rights are really absent, not just reported as absent.
  expect(await sqlstate(api.query('CREATE ROLE intruder'))).toBe('42501');
  expect(await sqlstate(api.query('CREATE DATABASE intruder'))).toBe('42501');
  expect(await sqlstate(api.query('SET ROLE ledgercore_owner'))).toBe('42501');
  expect(await sqlstate(api.query('CREATE TABLE public.intruder ()'))).toBe('42501');
});

test('T2: with only SELECT granted, ledgercore_api can read but not insert', async () => {
  await owner.query('CREATE TABLE probe (id int)');
  expect(await sqlstate(api.query('SELECT * FROM probe'))).toBe('42501');
  await owner.query('GRANT SELECT ON probe TO ledgercore_api');
  await owner.query('INSERT INTO probe VALUES (1)');

  expect((await api.query('SELECT id FROM probe')).rows).toEqual([{ id: 1 }]);
  expect(await sqlstate(api.query('INSERT INTO probe VALUES (2)'))).toBe('42501');
  expect((await owner.query('SELECT id FROM probe')).rows).toEqual([{ id: 1 }]);
});

test('T3: ledgercore_recon cannot log in', async () => {
  // As provisioned it has no password, so authentication fails.
  expect(await sqlstate(server.connect('ledgercore_recon', 'anything'))).toBe('28P01');
  // Even with a valid password, NOLOGIN refuses it.
  await admin.query(`ALTER ROLE ledgercore_recon PASSWORD 'probe'`);
  expect(await sqlstate(server.connect('ledgercore_recon', 'probe'))).toBe('28000');
  // Control: the same credentials work once LOGIN is given, so NOLOGIN was the reason.
  await admin.query('ALTER ROLE ledgercore_recon LOGIN');
  await server.connect('ledgercore_recon', 'probe');
  await admin.query('ALTER ROLE ledgercore_recon NOLOGIN PASSWORD NULL');
});

test('T4: a second Provision succeeds and changes nothing', async () => {
  const before = await roleState(admin);
  expect(before.roles).toHaveLength(3);
  expect(before.database).toEqual([expect.objectContaining({ owner: 'ledgercore_owner' })]);

  // Different first passwords must be ignored for roles that exist.
  const second = await server.cliOk(['provision'], {
    LEDGERCORE_OWNER_PASSWORD: 'different',
    LEDGERCORE_API_PASSWORD: 'different',
  });

  expect(second.stdout).not.toContain('created');
  expect(await roleState(admin)).toEqual(before);
});

test('T10: ledgercore_api cannot execute a function the owner creates, in any schema', async () => {
  await owner.query('CREATE SCHEMA later');
  await owner.query('GRANT USAGE ON SCHEMA later TO ledgercore_api');
  for (const name of ['public.probe_fn', 'later.probe_fn']) {
    await owner.query(`CREATE FUNCTION ${name}() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    expect(await sqlstate(api.query(`SELECT ${name}()`))).toBe('42501');
    // Control: an explicit grant is enough, so only the missing EXECUTE refused it.
    await owner.query(`GRANT EXECUTE ON FUNCTION ${name}() TO ledgercore_api`);
    expect((await api.query(`SELECT ${name}() AS n`)).rows).toEqual([{ n: 1 }]);
  }
});
