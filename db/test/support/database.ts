// A private copy of the migrated database for one test file.
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { type RunningServer, TestServer } from './server';

/** How db/test/schema/setup.ts tells the test processes about the shared server. */
export const RUNNING_SERVER = 'SCHEMA_TEST_SERVER';

export function runningServer(): TestServer {
  const state = process.env[RUNNING_SERVER];
  if (!state) throw new Error('the shared PostgreSQL server was not started');
  return new TestServer(JSON.parse(state) as RunningServer);
}

export class TestDatabase {
  readonly name = `test_${randomBytes(6).toString('hex')}`;
  readonly server = runningServer();

  /** Copies `ledgercore`. Nothing may connect to that database during the tests, or this would fail. */
  create(): Promise<void> {
    return this.maintain(`CREATE DATABASE ${this.name} TEMPLATE ledgercore OWNER ledgercore_owner`);
  }

  async drop(): Promise<void> {
    await this.server.disconnect();
    await this.maintain(`DROP DATABASE ${this.name} WITH (FORCE)`);
  }

  private async maintain(statement: string): Promise<void> {
    const admin = await this.server.connect(undefined, undefined, 'postgres');
    await admin.query(statement);
    await this.server.disconnect();
  }

  /** Connects as the administrator, or with the real credentials of a role. */
  connect(role?: 'ledgercore_owner' | 'ledgercore_api'): Promise<Client> {
    return this.server.connect(role, undefined, this.name);
  }

  /** ledgercore_recon cannot log in before phase 14, so an administrator session becomes that role. */
  async connectAsRecon(): Promise<Client> {
    const client = await this.connect();
    await client.query('SET SESSION AUTHORIZATION ledgercore_recon');
    return client;
  }
}

/** Every customer account whose balance row disagrees with its entries, and every unequal currency. */
export async function booksThatDisagree(admin: Client): Promise<unknown[]> {
  const { rows } = await admin.query<Record<string, unknown>>(`
    SELECT 'balance' AS problem, coalesce(l.account_id, b.account_id)::text AS subject
    FROM (SELECT a.account_id,
                 coalesce(sum(CASE WHEN e.direction = a.normal_balance THEN e.amount_minor
                                   ELSE -e.amount_minor END), 0) AS balance,
                 count(e.id) AS entries
          FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.ledger_account_id = a.id
          WHERE a.kind = 'CUSTOMER' GROUP BY a.account_id) l
    FULL JOIN account_balances b ON b.account_id = l.account_id
    WHERE (l.balance, l.entries) IS DISTINCT FROM (b.balance_minor::numeric, b.version)
    UNION ALL
    SELECT 'debits and credits', currency::text FROM ledger_entries GROUP BY currency
    HAVING sum(CASE direction WHEN 'DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0`);
  return rows;
}

/** Runs a file's tests against its own database, then checks the books (B14). */
export function describeWithDatabase(name: string, body: (db: TestDatabase) => void): void {
  describe(name, () => {
    const db = new TestDatabase();
    beforeAll(() => db.create());
    afterAll(() => db.drop());
    body(db);
    test('B14: balances equal entries, and debits equal credits', async () => {
      expect(await booksThatDisagree(await db.connect())).toEqual([]);
    });
  });
}
