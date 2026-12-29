import type { Client } from 'pg';
import { roleState, type TestServer } from './server';

/** Provision must fail, print exactly the expected differences and leave everything as it was. */
export async function expectRefusal(server: TestServer, admin: Client, lines: string[]) {
  const before = await roleState(admin);
  const result = await server.cli(['provision']);
  expect(result.code).toBe(3); // psql stopped on an SQL error, not a connection failure
  for (const line of lines) expect(result.stderr).toContain(line);
  expect(result.stderr.match(/^ {2}- /gm)).toHaveLength(lines.length);
  expect(await roleState(admin)).toEqual(before);
}

/** Apply must restore the definition without touching any password. */
export async function expectApplyCorrects(server: TestServer, admin: Client) {
  const hashes = `SELECT rolname, rolpassword FROM pg_authid WHERE rolname LIKE 'ledgercore%' ORDER BY 1`;
  const before = (await admin.query(hashes)).rows;
  await server.cliOk(['apply']);
  expect((await admin.query(hashes)).rows).toEqual(before);
  await server.cliOk(['provision']);
  await server.connect('ledgercore_api');
}
