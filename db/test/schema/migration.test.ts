import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { describeWithDatabase } from '../support/database';
import { ROOT } from '../support/server';

const MIGRATIONS = join(ROOT, 'db/migrations');
const migrations = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

// A migration that cannot run in a transaction must say why, on a line that starts like this.
const EXCEPTION = /^-- no-transaction: \S/m;

/** BEGIN first, COMMIT last, and no other transaction statement between them. */
function isOneTransaction(sql: string): boolean {
  const lines = sql.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('--'));
  const boundaries = lines.filter((line) =>
    /^(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK|ABORT)( WORK| TRANSACTION)?;\s*$/i.test(line),
  );
  return lines[0] === 'BEGIN;' && lines.at(-1) === 'COMMIT;' && boundaries.length === 2;
}

describeWithDatabase('migration', (db) => {
  let admin: Client;
  beforeAll(async () => {
    admin = await db.connect();
  });

  test('B1: the migration creates 14 tables, 5 currencies and 5 clearing accounts, all owned by ledgercore_owner', async () => {
    const { rows: tables } = await admin.query<{ name: string; owner: string }>(
      `SELECT tablename AS name, tableowner AS owner FROM pg_tables
       WHERE schemaname = 'public' AND tablename <> '_prisma_migrations' ORDER BY 1`,
    );
    expect(tables.map((table) => table.name)).toEqual([
      'account_balances', 'accounts', 'audit_logs', 'funding_operations', 'idempotency_keys', 'ledger_accounts',
      'ledger_entries', 'ledger_transactions', 'reconciliation_batches', 'reconciliation_items', 'refresh_tokens',
      'supported_currencies', 'transfers', 'users',
    ]);
    const { rows: owners } = await admin.query(
      `SELECT DISTINCT owner FROM (
         SELECT relowner::regrole::text AS owner FROM pg_class WHERE relnamespace = 'public'::regnamespace
         UNION ALL SELECT proowner::regrole::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace
         UNION ALL SELECT typowner::regrole::text FROM pg_type WHERE typnamespace = 'public'::regnamespace) o`,
    );
    expect(owners).toEqual([{ owner: 'ledgercore_owner' }]);

    const { rows: currencies } = await admin.query(
      `SELECT c.code, c.minor_unit, c.is_active, l.code AS clearing
       FROM supported_currencies c LEFT JOIN ledger_accounts l ON l.currency = c.code ORDER BY c.code`,
    );
    const currency = (code: string, minor_unit: number) => ({ code, minor_unit, is_active: true, clearing: `CLEARING:${code}` });
    expect(currencies).toEqual([currency('GBP', 2), currency('JPY', 0), currency('KWD', 3), currency('NGN', 2), currency('USD', 2)]);
  });

  test('B2: the schema is identical to db/schema.snapshot.sql', async () => {
    // To accept an intended change: npm run db:snapshot, then review the difference.
    expect(await db.server.dumpSchema(db.name)).toBe(readFileSync(join(ROOT, 'db/schema.snapshot.sql'), 'utf8'));
  });

  test('B3: the Prisma model differs from the database only in the known enum defaults', async () => {
    const diff = await db.server.prisma(
      ['migrate', 'diff', '--from-config-datasource', '--to-schema=db/schema.prisma', '--exit-code'],
      db.name,
    );
    // Prisma 7.10.1 reports an enum default as changed when the model leaves it to the database.
    const known = (table: string, ...columns: [string, string][]) =>
      [`[*] Changed the \`${table}\` table`,
       ...columns.map(([column, value]) =>
         `  [*] Altered column \`${column}\` (default changed from \`Some(Value(Enum("${value}")))\` to \`None\`)`)];
    expect(diff.stdout.split('\n').filter((line) => line !== '')).toEqual([
      ...known('accounts', ['status', 'ACTIVE']),
      ...known('funding_operations', ['status', 'COMPLETED']),
      ...known('reconciliation_batches', ['status', 'RECEIVED']),
      ...known('reconciliation_items', ['match_status', 'PENDING']),
      ...known('transfers', ['status', 'COMPLETED']),
      ...known('users', ['role', 'CUSTOMER'], ['status', 'ACTIVE']),
    ]);
    expect(diff.code).toBe(2); // 2 means "different", 1 means the command failed
  });

  test.each(migrations)('B13: %s is one transaction, or says why not', (name) => {
    const sql = readFileSync(join(MIGRATIONS, name, 'migration.sql'), 'utf8');
    expect(EXCEPTION.test(sql) || isOneTransaction(sql)).toBe(true);
  });

  test('B13: a migration that fails leaves nothing behind, and works once it is fixed', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'ledgercore-migrations-'));
    const database = `${db.name}_empty`;
    const migrate = (...args: string[]) =>
      db.server.prisma(['migrate', ...args, `--config=${join(folder, 'prisma.config.ts')}`], database);
    try {
      await admin.query(`CREATE DATABASE ${database} OWNER ledgercore_owner`);
      cpSync(MIGRATIONS, join(folder, 'migrations'), { recursive: true });
      writeFileSync(
        join(folder, 'prisma.config.ts'),
        `export default {
           schema: ${JSON.stringify(join(ROOT, 'db/schema.prisma'))},
           migrations: { path: ${JSON.stringify(join(folder, 'migrations'))} },
           datasource: { url: process.env.MIGRATION_DATABASE_URL },
         };`,
      );
      const file = join(folder, 'migrations', migrations[0], 'migration.sql');
      const good = readFileSync(file, 'utf8');
      writeFileSync(file, good.replace(/COMMIT;\n$/, 'SELECT 1 / 0;\nCOMMIT;\n'));

      const failed = await migrate('deploy');
      expect(failed.code).toBe(1);
      // Prisma hides the division by zero: it reuses the aborted transaction to record the failure.
      expect(failed.stderr).toContain('current transaction is aborted');
      const owner = await db.server.connect('ledgercore_owner', undefined, database);
      const objects = `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
                       UNION ALL SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace
                       UNION ALL SELECT typname FROM pg_type WHERE typnamespace = 'public'::regnamespace AND typtype = 'e'`;
      expect((await owner.query(objects)).rows).toEqual([{ relname: '_prisma_migrations' }]);

      writeFileSync(file, good);
      expect((await migrate('deploy')).code).toBe(1); // refused until the failure is resolved
      expect((await migrate('resolve', '--rolled-back', migrations[0])).code).toBe(0);
      expect((await migrate('deploy')).code).toBe(0);
      expect((await owner.query('SELECT count(*)::int AS n FROM supported_currencies')).rows).toEqual([{ n: 5 }]);
      await owner.end();
    } finally {
      rmSync(folder, { recursive: true });
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    }
  });
});
