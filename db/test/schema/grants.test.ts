// B6: the runtime roles have exactly the privileges in section 4 of docs/lld/db-baseline.md and api-skeleton.md, and using any other is refused.
import type { Client } from 'pg';
import { describeWithDatabase } from '../support/database';
import { refusal } from '../support/server';

type Role = 'ledgercore_api' | 'ledgercore_recon';
interface Grants {
  /** Every column, or only these. */
  select?: true | string[];
  insert?: string[];
  update?: string[];
}

// Written out from the LLD, not derived from the migration.
const API: Record<string, Grants> = {
  users: { select: true, insert: ['email', 'password_hash', 'updated_at'], update: ['email', 'password_hash', 'updated_at'] },
  refresh_tokens: {
    select: true,
    insert: ['user_id', 'family_id', 'token_hash', 'expires_at', 'ip_address', 'user_agent'],
    update: ['used_at', 'revoked_at', 'replaced_by_id'],
  },
  accounts: { select: true, insert: ['user_id', 'account_number', 'currency', 'updated_at'], update: ['status', 'updated_at'] },
  account_balances: { select: true, update: ['updated_at'] },
  ledger_transactions: { select: true, insert: ['type', 'currency', 'entry_count', 'reverses_transaction_id', 'description'] },
  ledger_entries: {
    select: true,
    insert: ['ledger_transaction_id', 'ledger_account_id', 'entry_no', 'direction', 'amount_minor', 'currency'],
  },
  audit_logs: {
    select: true,
    insert: ['actor_type', 'actor_id', 'action', 'resource_type', 'resource_id', 'outcome', 'metadata', 'ip_address', 'request_id'],
  },
  transfers: {
    select: true,
    insert: [
      'reference', 'source_account_id', 'destination_account_id', 'currency', 'amount_minor', 'ledger_transaction_id',
      'initiated_by_user_id', 'narration',
    ],
    update: ['status', 'reversed_at'],
  },
  funding_operations: {
    select: true,
    insert: [
      'type', 'account_id', 'currency', 'amount_minor', 'provider', 'external_reference', 'ledger_transaction_id',
      'initiated_by_user_id',
    ],
    update: ['status', 'reversed_at'],
  },
  idempotency_keys: {
    select: true,
    insert: [
      'user_id', 'operation', 'idempotency_key', 'request_hash', 'response_status', 'response_body', 'resource_id', 'expires_at',
    ],
    update: ['response_status', 'response_body', 'resource_id'],
  },
  supported_currencies: { select: true },
  ledger_accounts: { select: true },
  // S15: not `logs`, which holds error text (docs/lld/api-skeleton.md, section 4).
  _prisma_migrations: { select: ['migration_name', 'finished_at', 'rolled_back_at'] },
};
const RECON: Record<string, Grants> = Object.fromEntries(
  [
    'supported_currencies', 'accounts', 'account_balances', 'ledger_accounts', 'ledger_transactions', 'ledger_entries',
    'transfers', 'funding_operations',
  ].map((table) => [table, { select: true }]),
);
const GRANTS: Record<Role, Record<string, Grants>> = { ledgercore_api: API, ledgercore_recon: RECON };
const TABLES = [
  'users', 'refresh_tokens', 'supported_currencies', 'accounts', 'account_balances', 'ledger_accounts',
  'ledger_transactions', 'ledger_entries', 'transfers', 'funding_operations', 'idempotency_keys', 'audit_logs',
  'reconciliation_batches', 'reconciliation_items', '_prisma_migrations',
];

describeWithDatabase('grants', (db) => {
  let admin: Client;
  const as = {} as Record<Role, Client>;
  const columns: Record<string, { name: string; type: string }[]> = {};

  beforeAll(async () => {
    admin = await db.connect();
    as.ledgercore_api = await db.connect('ledgercore_api');
    as.ledgercore_recon = await db.connectAsRecon();
    const { rows } = await admin.query<{ table: string; name: string; type: string }>(
      `SELECT relname AS table, attname AS name, format_type(atttypid, atttypmod) AS type
       FROM pg_attribute JOIN pg_class ON pg_class.oid = attrelid
       WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'v', 'm', 'p', 'f', 'S')
         AND attnum > 0 AND NOT attisdropped ORDER BY relname, attnum`,
    );
    for (const { table, ...column } of rows) (columns[table] ??= []).push(column);
  });

  test('B6: the list of tables here is complete', () => {
    expect(Object.keys(columns).sort()).toEqual([...TABLES].sort());
  });

  const cases = (Object.keys(GRANTS) as Role[]).flatMap((role) => TABLES.map((table) => [role, table] as const));

  test.each(cases)('B6: %s uses each privilege on each column of %s', async (role, table) => {
    const client = as[role];
    const grants = GRANTS[role][table] ?? {};
    // No statement here can write a row, so an allowed one simply succeeds.
    const outcome = async (sql: string) => {
      try {
        await client.query(sql);
        return 'allowed';
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    const actual: Record<string, string[]> = {};
    const expected: Record<string, string[]> = {};
    const verdict = (granted: boolean | undefined) => (granted ? 'allowed' : '42501');
    for (const { name, type } of columns[table]) {
      actual[name] = [
        await outcome(`SELECT ${name} FROM ${table} LIMIT 0`),
        await outcome(`INSERT INTO ${table} (${name}) SELECT NULL::${type} WHERE false`),
        await outcome(`UPDATE ${table} SET ${name} = NULL WHERE false`),
      ];
      expected[name] = [
        verdict(grants.select === true || grants.select?.includes(name)), verdict(grants.insert?.includes(name)), verdict(grants.update?.includes(name)),
      ];
    }
    expect(actual).toEqual(expected);

    for (const sql of [
      `DELETE FROM ${table} WHERE false`,
      `TRUNCATE ${table}`,
      `CREATE TRIGGER probe BEFORE INSERT ON ${table} EXECUTE FUNCTION reject_mutation()`,
      `REINDEX TABLE ${table}`, // needs MAINTAIN
      `ALTER TABLE ${table} DISABLE TRIGGER ALL`,
      `DROP TABLE ${table}`,
    ]) {
      expect([sql, await outcome(sql)]).toEqual([sql, '42501']);
    }
    // REFERENCES needs a table to create, which these roles cannot make, so ask the catalogue. It also
    // sees privileges that arrive through PUBLIC or a membership.
    const { rows } = await admin.query(
      `SELECT p AS privilege FROM unnest(ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) p
       WHERE has_table_privilege($1, $2, p) OR (p = 'REFERENCES' AND has_any_column_privilege($1, $2, p))`,
      [role, table],
    );
    expect(rows).toEqual([]);
  });

  test.each(Object.keys(GRANTS) as Role[])('B6: %s cannot execute a function or create an object in the schema', async (role) => {
    const { rows } = await admin.query<{ call: string }>(
      `SELECT format('%I(%s)', proname, CASE WHEN pronargs > 0 THEN 'gen_random_uuid()' END) AS call
       FROM pg_proc WHERE pronamespace = 'public'::regnamespace`,
    );
    expect(rows).toHaveLength(14);
    const statements = [
      ...rows.map((row) => `SELECT public.${row.call}`),
      'CREATE TABLE public.intruder ()',
      `CREATE FUNCTION public.intruder() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
      'CREATE SCHEMA intruder',
      'ALTER FUNCTION public.apply_entry_to_balance() RESET ALL',
      'SET session_replication_role = replica',
    ];
    for (const sql of statements) {
      expect([sql, (await refusal(as[role].query(sql))).code]).toEqual([sql, '42501']);
    }
  });

  test('every SECURITY DEFINER function has the fixed search_path, with pg_temp last', async () => {
    const { rows } = await admin.query<{ name: string; definer: boolean; settings: string[] | null }>(
      `SELECT proname AS name, prosecdef AS definer, proconfig AS settings
       FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef`,
    );
    expect(rows).toHaveLength(9);
    for (const row of rows) expect(row.settings).toEqual(['search_path=pg_catalog, pg_temp']);
  });
});
