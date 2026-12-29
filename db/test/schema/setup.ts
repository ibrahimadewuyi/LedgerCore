import { RUNNING_SERVER } from '../support/database';
import { TestServer } from '../support/server';

/** Starts the shared server and migrates its `ledgercore` database, which every test file copies. */
export default async function setup() {
  const server = new TestServer();
  try {
    await server.start();
    await server.cliOk(['provision']);
    await server.migrate();
  } catch (error) {
    await server.destroy(); // Jest skips the teardown when the setup fails
    throw error;
  }
  process.env[RUNNING_SERVER] = JSON.stringify(server.running());
}
