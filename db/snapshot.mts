// Rewrites db/schema.snapshot.sql from a new, provisioned and migrated PostgreSQL server.
// Run it by hand after changing a migration, then review the difference.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, TestServer } from './test/support/server.ts';

const server = new TestServer();
try {
  await server.start();
  await server.cliOk(['provision']);
  await server.migrate();
  writeFileSync(join(ROOT, 'db/schema.snapshot.sql'), await server.dumpSchema());
  console.log('wrote db/schema.snapshot.sql');
} finally {
  await server.destroy();
}
