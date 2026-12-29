import type { Client } from 'pg';
import { expectApplyCorrects, expectRefusal } from './support/expectations';
import { roleState, TestServer } from './support/server';

const server = new TestServer();
let admin: Client;

beforeAll(async () => {
  await server.start();
  await server.cliOk(['provision']);
  admin = await server.connect();
  await admin.query('CREATE ROLE outsider');
});
afterAll(() => server.destroy());

test('T13: a setting stored for the API role disables triggers; Provision names it, Apply removes it', async () => {
  const owner = await server.connect('ledgercore_owner');
  await owner.query(`
    CREATE TABLE guarded (step text, checked boolean DEFAULT false);
    GRANT INSERT ON guarded TO ledgercore_api;
    CREATE FUNCTION mark_checked() RETURNS trigger LANGUAGE plpgsql
      AS 'BEGIN NEW.checked := true; RETURN NEW; END';
    CREATE TRIGGER guard BEFORE INSERT ON guarded FOR EACH ROW EXECUTE FUNCTION mark_checked()`);
  // Stored settings take effect at login, so each step needs a new connection.
  const triggerFires = async (step: string) => {
    const api = await server.connect('ledgercore_api');
    await api.query('INSERT INTO guarded (step) VALUES ($1)', [step]);
    const { rows } = await owner.query('SELECT checked FROM guarded WHERE step = $1', [step]);
    return (rows as { checked: boolean }[])[0].checked;
  };
  expect(await triggerFires('before')).toBe(true);

  await admin.query(`ALTER ROLE ledgercore_api SET session_replication_role = 'replica'`);
  expect(await triggerFires('with the setting')).toBe(false);
  await expectRefusal(server, admin, ['ledgercore_api: stored setting session_replication_role=replica']);
  await expectApplyCorrects(server, admin);
  expect(await triggerFires('after Apply')).toBe(true);
});

test('T13: settings per role in a database and per database are named and removed', async () => {
  await admin.query('ALTER ROLE ledgercore_recon IN DATABASE postgres SET row_security = off');
  // Also proves that a stored read-only default cannot stop Apply.
  await admin.query('ALTER DATABASE ledgercore SET default_transaction_read_only = on');
  // Control: settings that do not reach our roles are left alone.
  await admin.query(`ALTER DATABASE postgres SET work_mem = '5MB'`);
  await admin.query(`ALTER ROLE outsider SET work_mem = '5MB'`);
  await expectRefusal(server, admin, [
    'ledgercore_recon in database postgres: stored setting row_security=off',
    'database ledgercore: stored setting default_transaction_read_only=on',
  ]);
  await expectApplyCorrects(server, admin);
  expect((await roleState(admin)).settings).toHaveLength(2);
});

test('T13: Apply refuses a setting for all roles and changes nothing', async () => {
  await admin.query(`ALTER ROLE ALL SET work_mem = '6MB'`);
  await admin.query(`ALTER ROLE ledgercore_api SET work_mem = '7MB'`);
  await expectRefusal(server, admin, [
    'all roles: stored setting work_mem=6MB',
    'ledgercore_api: stored setting work_mem=7MB',
  ]);
  const before = await roleState(admin);
  const refused = await server.cli(['apply']);
  expect(refused.code).toBe(3);
  expect(refused.stderr).toContain('an administrator must remove them');
  expect(refused.stderr).toContain('all roles: stored setting work_mem=6MB');
  expect(await roleState(admin)).toEqual(before);

  await admin.query('ALTER ROLE ALL RESET work_mem');
  await expectApplyCorrects(server, admin);
});

test('T14: Provision refuses a changed database owner; Apply corrects it', async () => {
  await admin.query('ALTER DATABASE ledgercore OWNER TO ledgercore_api');
  await expectRefusal(server, admin, ['database ledgercore: owner is ledgercore_api, expected ledgercore_owner']);
  await expectApplyCorrects(server, admin);
  expect((await roleState(admin)).database[0].owner).toBe('ledgercore_owner');
});

test('T15: Provision refuses a missing function baseline; Apply restores it', async () => {
  const { defaults } = await roleState(admin);
  // This makes the defaults equal to the built-in ones, so PostgreSQL deletes the catalog row.
  await admin.query(
    'ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner GRANT EXECUTE ON FUNCTIONS TO PUBLIC',
  );
  expect((await roleState(admin)).defaults).toEqual([]);
  await expectRefusal(server, admin, [
    'ledgercore_owner: default privileges grant EXECUTE ON FUNCTIONS to PUBLIC',
  ]);
  await expectApplyCorrects(server, admin);
  expect((await roleState(admin)).defaults).toEqual(defaults);
});

test('T15: Provision refuses every default grant, global or per schema; Apply removes them', async () => {
  const { defaults } = await roleState(admin);
  await admin.query(`
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner GRANT SELECT ON TABLES TO ledgercore_api;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner GRANT USAGE ON SEQUENCES TO outsider;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner GRANT EXECUTE ON FUNCTIONS TO outsider, PUBLIC;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner GRANT USAGE ON TYPES TO outsider;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner GRANT CREATE ON SCHEMAS TO outsider;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner GRANT SELECT ON LARGE OBJECTS TO outsider;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner IN SCHEMA public
      GRANT INSERT ON TABLES TO ledgercore_api WITH GRANT OPTION;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_owner IN SCHEMA public
      GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_api GRANT SELECT ON TABLES TO PUBLIC;
    ALTER DEFAULT PRIVILEGES FOR ROLE ledgercore_recon REVOKE USAGE ON TYPES FROM PUBLIC;
    -- Control: another role's own default privileges are not ours to judge.
    ALTER DEFAULT PRIVILEGES FOR ROLE outsider GRANT SELECT ON TABLES TO PUBLIC`);
  await expectRefusal(server, admin, [
    'ledgercore_owner: default privileges grant SELECT ON TABLES to ledgercore_api',
    'ledgercore_owner: default privileges grant USAGE ON SEQUENCES to outsider',
    'ledgercore_owner: default privileges grant EXECUTE ON FUNCTIONS to outsider',
    'ledgercore_owner: default privileges grant EXECUTE ON FUNCTIONS to PUBLIC',
    'ledgercore_owner: default privileges grant USAGE ON TYPES to outsider',
    'ledgercore_owner: default privileges grant CREATE ON SCHEMAS to outsider',
    'ledgercore_owner: default privileges grant SELECT ON LARGE OBJECTS to outsider',
    'ledgercore_owner: default privileges IN SCHEMA public grant INSERT ON TABLES to ledgercore_api',
    'ledgercore_owner: default privileges IN SCHEMA public grant EXECUTE ON FUNCTIONS to PUBLIC',
    'ledgercore_api: default privileges grant SELECT ON TABLES to PUBLIC',
    'ledgercore_recon: default privileges withhold USAGE ON TYPES from PUBLIC',
  ]);
  await expectApplyCorrects(server, admin);
  await admin.query('ALTER DEFAULT PRIVILEGES FOR ROLE outsider REVOKE SELECT ON TABLES FROM PUBLIC');
  expect((await roleState(admin)).defaults).toEqual(defaults);
});
