// B5, constraints. Each case copies a valid row, changes only what is listed, and must be refused by
// exactly the named constraint. The last tests fail if a constraint has no case.
import { randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../support/database';
import { createWorld, insert, inTransaction, ledgerAccountOf, reverse, transfer, type World } from '../support/ledger';
import { refusal } from '../support/server';

const PAST = '2000-01-01T00:00:00Z';
const SHORT_HASH = '\\x00';
const hash = () => `\\x${randomBytes(32).toString('hex')}`;

type Row = Record<string, unknown>;
interface Case {
  constraint: string;
  table: string;
  /** Which valid row to copy, when the table has more than one kind. */
  from?: string;
  change: () => Row;
  /** A narrower rule that would refuse first. It is dropped inside the test's transaction. */
  without?: string;
}

describeWithDatabase('constraints', (db) => {
  let owner: Client;
  let w: World;
  const rows: Record<string, string> = {}; // "table" or "table/kind" to primary key

  beforeAll(async () => {
    const api = await db.connect('ledgercore_api');
    owner = await db.connect('ledgercore_owner');
    w = await createWorld(api);
    const reversed = await inTransaction(api, () => transfer(api, w.a, w.b, w.user, 500n));
    const reversal = await inTransaction(api, () => reverse(api, 'transfers', reversed));

    const token = (extra: Row) =>
      insert(owner, 'refresh_tokens', {
        user_id: w.user, family_id: randomUUID(), token_hash: randomBytes(32), expires_at: '2100-01-01', ...extra,
      });
    const batch = await insert(owner, 'reconciliation_batches', {
      provider: 'test-bank', file_name: 'a.csv', file_sha256: randomBytes(32),
      period_start: '2026-01-01', period_end: '2026-02-01', created_by_user_id: w.user,
    });
    const item = (extra: Row) =>
      insert(owner, 'reconciliation_items', {
        batch_id: batch, row_no: 1, external_reference: 'x', type: 'DEPOSIT', currency: 'NGN', amount_minor: 1n, ...extra,
      });
    const next = await token({});
    Object.assign(rows, {
      users: w.user,
      refresh_tokens: next,
      'refresh_tokens/rotated': await token({ used_at: 'now', replaced_by_id: next }),
      supported_currencies: 'NGN',
      accounts: w.a,
      account_balances: w.a,
      ledger_accounts: await ledgerAccountOf(owner, w.a),
      'ledger_accounts/clearing': (
        await owner.query<{ id: string }>(`SELECT id FROM ledger_accounts WHERE code = 'CLEARING:NGN'`)
      ).rows[0].id,
      ledger_transactions: w.deposit.posting,
      'ledger_transactions/reversal': reversal,
      ledger_entries: (
        await owner.query<{ id: string }>(
          'SELECT id FROM ledger_entries WHERE ledger_transaction_id = $1 AND entry_no = 1', [w.deposit.posting],
        )
      ).rows[0].id,
      transfers: w.transfer.record,
      funding_operations: w.deposit.record,
      idempotency_keys: await insert(owner, 'idempotency_keys', {
        user_id: w.user, operation: 'transfer.create', idempotency_key: randomUUID(), request_hash: randomBytes(32),
        response_status: 201, response_body: '{}', expires_at: '2100-01-01',
      }),
      audit_logs: await insert(owner, 'audit_logs', {
        actor_type: 'USER', actor_id: w.user, action: 'probe', resource_type: 'probe', outcome: 'SUCCESS',
      }),
      reconciliation_batches: batch,
      reconciliation_items: await item({}),
      'reconciliation_items/matched': await item({
        row_no: 2, match_status: 'MATCHED', matched_ledger_transaction_id: w.deposit.posting,
      }),
      'reconciliation_items/missing': await item({
        row_no: null, match_status: 'MISSING_EXTERNAL', matched_ledger_transaction_id: w.usdDeposit.posting,
      }),
    });
  });

  const primaryKey: Record<string, string> = { supported_currencies: 'code', account_balances: 'account_id' };

  /** Inserts a copy of a valid row with some columns replaced. */
  const copy = (table: string, from: string, change: Row) =>
    owner.query(
      `INSERT INTO ${table} SELECT (jsonb_populate_record(r, $1::jsonb)).*
       FROM ${table} r WHERE r.${primaryKey[table] ?? 'id'} = $2`,
      [JSON.stringify(change), rows[from]],
    );

  async function refusedCopy({ table, from = table, change, without }: Case) {
    await owner.query('BEGIN');
    try {
      if (without) await owner.query(`ALTER TABLE ${table} DROP CONSTRAINT ${without} CASCADE`);
      return await refusal(copy(table, from, change()));
    } finally {
      await owner.query('ROLLBACK');
    }
  }

  const check = (constraint: string, table: string, change: Row, from?: string): Case => ({
    constraint: `${constraint}_check`, table, change: () => change, from,
  });
  const checks: Case[] = [
    check('users_email_lowercase', 'users', { email: 'Ada@example.test' }),
    check('users_password_argon2id', 'users', { password_hash: 'plaintext' }),
    check('refresh_tokens_expiry', 'refresh_tokens', { expires_at: PAST }),
    check('refresh_tokens_hash_len', 'refresh_tokens', { token_hash: SHORT_HASH }),
    check('supported_currencies_code', 'supported_currencies', { code: 'ngn' }),
    check('supported_currencies_minor_unit', 'supported_currencies', { minor_unit: 5 }),
    check('supported_currencies_minor_unit', 'supported_currencies', { minor_unit: -1 }),
    check('accounts_account_number', 'accounts', { account_number: '12345' }),
    check('accounts_account_number', 'accounts', { account_number: '12345abcde' }),
    check('account_balances_non_negative', 'account_balances', { balance_minor: -1 }),
    check('account_balances_version', 'account_balances', { version: -1 }),
    check('ledger_accounts_kind', 'ledger_accounts', { account_id: null }),
    check('ledger_accounts_kind', 'ledger_accounts', { type: 'EQUITY' }),
    check('ledger_accounts_kind', 'ledger_accounts', { type: 'EXPENSE' }, 'ledger_accounts/clearing'),
    check('ledger_accounts_normal_balance', 'ledger_accounts', { normal_balance: 'DEBIT' }),
    check('ledger_accounts_normal_balance', 'ledger_accounts', { normal_balance: 'CREDIT' }, 'ledger_accounts/clearing'),
    check('ledger_transactions_entry_count', 'ledger_transactions', { entry_count: 1 }),
    check('ledger_transactions_reversal', 'ledger_transactions', { type: 'REVERSAL' }),
    check('ledger_transactions_reversal', 'ledger_transactions', { type: 'TRANSFER' }, 'ledger_transactions/reversal'),
    check('ledger_entries_amount_positive', 'ledger_entries', { amount_minor: 0 }),
    check('ledger_entries_entry_no', 'ledger_entries', { entry_no: 0 }),
    check('transfers_amount_positive', 'transfers', { amount_minor: 0 }),
    { constraint: 'transfers_distinct_accounts_check', table: 'transfers', change: () => ({ destination_account_id: w.a }) },
    check('transfers_reversed_at', 'transfers', { status: 'REVERSED' }),
    check('transfers_reversed_at', 'transfers', { reversed_at: PAST }),
    check('funding_operations_amount_positive', 'funding_operations', { amount_minor: 0 }),
    check('funding_operations_reversed_at', 'funding_operations', { status: 'REVERSED' }),
    check('funding_operations_reversed_at', 'funding_operations', { reversed_at: PAST }),
    check('idempotency_keys_expiry', 'idempotency_keys', { expires_at: PAST }),
    check('idempotency_keys_hash_len', 'idempotency_keys', { request_hash: SHORT_HASH }),
    check('idempotency_keys_key_length', 'idempotency_keys', { idempotency_key: 'x'.repeat(15) }),
    check('idempotency_keys_response', 'idempotency_keys', { response_body: null }),
    check('idempotency_keys_response', 'idempotency_keys', { response_status: null }),
    check('audit_logs_metadata_object', 'audit_logs', { metadata: [] }),
    check('audit_logs_user_actor', 'audit_logs', { actor_id: null }),
    check('reconciliation_batches_completed', 'reconciliation_batches', { status: 'COMPLETED' }),
    check('reconciliation_batches_completed', 'reconciliation_batches', { completed_at: PAST }),
    check('reconciliation_batches_hash_len', 'reconciliation_batches', { file_sha256: SHORT_HASH }),
    check('reconciliation_batches_period', 'reconciliation_batches', { period_end: '2026-01-01T00:00:00Z' }),
    check('reconciliation_batches_rows', 'reconciliation_batches', { total_rows: -1, processed_rows: -1 }),
    check('reconciliation_batches_rows', 'reconciliation_batches', { processed_rows: -1 }),
    check('reconciliation_batches_rows', 'reconciliation_batches', { processed_rows: 1 }),
    ...['external_reference', 'type', 'currency', 'amount_minor'].map((column) =>
      check('reconciliation_items_data', 'reconciliation_items', { [column]: null }),
    ),
    check('reconciliation_items_data', 'reconciliation_items', { amount_minor: 0 }),
    check('reconciliation_items_match_link', 'reconciliation_items', { match_status: 'MATCHED' }),
    check('reconciliation_items_row', 'reconciliation_items', { row_no: null }),
    check('reconciliation_items_row', 'reconciliation_items', { row_no: 9 }, 'reconciliation_items/missing'),
  ];

  const id = randomUUID;
  const unique: Case[] = [
    { constraint: 'users_pkey', table: 'users', change: () => ({ email: 'new@example.test' }) },
    { constraint: 'users_email_key', table: 'users', change: () => ({ id: id() }) },
    { constraint: 'refresh_tokens_pkey', table: 'refresh_tokens', change: () => ({ family_id: id(), token_hash: hash() }) },
    { constraint: 'refresh_tokens_token_hash_key', table: 'refresh_tokens', change: () => ({ id: id(), family_id: id() }) },
    { constraint: 'refresh_tokens_replaced_by_id_key', table: 'refresh_tokens', from: 'refresh_tokens/rotated', change: () => ({ id: id(), token_hash: hash() }) },
    { constraint: 'refresh_tokens_one_live_per_family_uidx', table: 'refresh_tokens', change: () => ({ id: id(), token_hash: hash() }) },
    { constraint: 'supported_currencies_pkey', table: 'supported_currencies', change: () => ({}) },
    { constraint: 'accounts_pkey', table: 'accounts', change: () => ({ account_number: '0000000000' }) },
    { constraint: 'accounts_account_number_key', table: 'accounts', change: () => ({ id: id() }) },
    { constraint: 'accounts_id_currency_key', table: 'accounts', change: () => ({ account_number: '0000000000' }), without: 'accounts_pkey' },
    { constraint: 'accounts_one_open_per_currency', table: 'accounts', change: () => ({ id: id(), account_number: '0000000000' }) },
    { constraint: 'account_balances_pkey', table: 'account_balances', change: () => ({}) },
    { constraint: 'account_balances_account_id_currency_key', table: 'account_balances', change: () => ({}), without: 'account_balances_pkey' },
    { constraint: 'ledger_accounts_pkey', table: 'ledger_accounts', change: () => ({ code: 'new', account_id: id() }) },
    { constraint: 'ledger_accounts_code_key', table: 'ledger_accounts', change: () => ({ id: id(), account_id: id() }) },
    { constraint: 'ledger_accounts_account_id_key', table: 'ledger_accounts', change: () => ({ id: id(), code: 'new' }) },
    { constraint: 'ledger_accounts_account_id_currency_key', table: 'ledger_accounts', change: () => ({ id: id(), code: 'new' }), without: 'ledger_accounts_account_id_key' },
    { constraint: 'ledger_accounts_id_currency_key', table: 'ledger_accounts', change: () => ({ code: 'new', account_id: id() }), without: 'ledger_accounts_pkey' },
    { constraint: 'ledger_accounts_one_clearing_per_currency_uidx', table: 'ledger_accounts', from: 'ledger_accounts/clearing', change: () => ({ id: id(), code: 'new' }) },
    { constraint: 'ledger_transactions_pkey', table: 'ledger_transactions', change: () => ({}) },
    { constraint: 'ledger_transactions_id_currency_key', table: 'ledger_transactions', change: () => ({}), without: 'ledger_transactions_pkey' },
    { constraint: 'ledger_transactions_reverses_transaction_id_key', table: 'ledger_transactions', from: 'ledger_transactions/reversal', change: () => ({ id: id() }) },
    { constraint: 'ledger_transactions_reverses_transaction_id_currency_key', table: 'ledger_transactions', from: 'ledger_transactions/reversal', change: () => ({ id: id() }), without: 'ledger_transactions_reverses_transaction_id_key' },
    { constraint: 'ledger_entries_pkey', table: 'ledger_entries', change: () => ({ ledger_transaction_id: id() }) },
    { constraint: 'ledger_entries_ledger_transaction_id_entry_no_key', table: 'ledger_entries', change: () => ({ id: id(), ledger_account_id: id() }) },
    { constraint: 'ledger_entries_ledger_transaction_id_ledger_account_id_key', table: 'ledger_entries', change: () => ({ id: id(), entry_no: 9 }) },
    { constraint: 'transfers_pkey', table: 'transfers', change: () => ({ reference: 'new', ledger_transaction_id: id() }) },
    { constraint: 'transfers_reference_key', table: 'transfers', change: () => ({ id: id(), ledger_transaction_id: id() }) },
    { constraint: 'transfers_ledger_transaction_id_key', table: 'transfers', change: () => ({ id: id(), reference: 'new' }) },
    { constraint: 'transfers_ledger_transaction_id_currency_key', table: 'transfers', change: () => ({ id: id(), reference: 'new' }), without: 'transfers_ledger_transaction_id_key' },
    { constraint: 'funding_operations_pkey', table: 'funding_operations', change: () => ({ external_reference: 'new', ledger_transaction_id: id() }) },
    { constraint: 'funding_operations_provider_external_reference_key', table: 'funding_operations', change: () => ({ id: id(), ledger_transaction_id: id() }) },
    { constraint: 'funding_operations_ledger_transaction_id_key', table: 'funding_operations', change: () => ({ id: id(), external_reference: 'new' }) },
    { constraint: 'funding_operations_ledger_transaction_id_currency_key', table: 'funding_operations', change: () => ({ id: id(), external_reference: 'new' }), without: 'funding_operations_ledger_transaction_id_key' },
    { constraint: 'idempotency_keys_pkey', table: 'idempotency_keys', change: () => ({ idempotency_key: id() }) },
    { constraint: 'idempotency_keys_user_id_operation_idempotency_key_key', table: 'idempotency_keys', change: () => ({ id: id() }) },
    { constraint: 'audit_logs_pkey', table: 'audit_logs', change: () => ({}) },
    { constraint: 'reconciliation_batches_pkey', table: 'reconciliation_batches', change: () => ({ file_sha256: hash() }) },
    { constraint: 'reconciliation_batches_provider_file_uidx', table: 'reconciliation_batches', change: () => ({ id: id() }) },
    { constraint: 'reconciliation_items_pkey', table: 'reconciliation_items', change: () => ({ row_no: 9 }) },
    { constraint: 'reconciliation_items_batch_id_row_no_key', table: 'reconciliation_items', change: () => ({ id: id() }) },
    { constraint: 'reconciliation_items_missing_external_uidx', table: 'reconciliation_items', from: 'reconciliation_items/missing', change: () => ({ id: id() }) },
    { constraint: 'reconciliation_items_one_match_per_tx_uidx', table: 'reconciliation_items', from: 'reconciliation_items/matched', change: () => ({ id: id(), row_no: 9 }) },
  ];

  // Where the key includes the currency, the parent exists but in another currency.
  const foreign: Case[] = [
    { constraint: 'refresh_tokens_user_id_fkey', table: 'refresh_tokens', change: () => ({ id: id(), family_id: id(), token_hash: hash(), user_id: id() }) },
    { constraint: 'refresh_tokens_replaced_by_id_fkey', table: 'refresh_tokens', change: () => ({ id: id(), family_id: id(), token_hash: hash(), replaced_by_id: id() }) },
    { constraint: 'accounts_user_id_fkey', table: 'accounts', change: () => ({ id: id(), account_number: '0000000000', user_id: id() }) },
    { constraint: 'accounts_currency_fkey', table: 'accounts', change: () => ({ id: id(), account_number: '0000000000', currency: 'XXX' }) },
    { constraint: 'account_balances_account_id_currency_fkey', table: 'account_balances', change: () => ({ currency: 'USD' }), without: 'account_balances_pkey' },
    { constraint: 'ledger_accounts_currency_fkey', table: 'ledger_accounts', from: 'ledger_accounts/clearing', change: () => ({ id: id(), code: 'new', currency: 'XXX' }) },
    { constraint: 'ledger_accounts_account_id_currency_fkey', table: 'ledger_accounts', change: () => ({ id: id(), code: 'new', currency: 'USD' }), without: 'ledger_accounts_account_id_key' },
    { constraint: 'ledger_transactions_currency_fkey', table: 'ledger_transactions', change: () => ({ id: id(), currency: 'XXX' }) },
    { constraint: 'ledger_transactions_reverses_transaction_id_currency_fkey', table: 'ledger_transactions', from: 'ledger_transactions/reversal', change: () => ({ id: id(), reverses_transaction_id: w.usdDeposit.posting }) },
    { constraint: 'ledger_entries_ledger_transaction_id_currency_fkey', table: 'ledger_entries', change: () => ({ id: id(), entry_no: 9, ledger_transaction_id: w.usdDeposit.posting }) },
    { constraint: 'ledger_entries_ledger_account_id_currency_fkey', table: 'ledger_entries', change: () => ({ id: id(), entry_no: 9, ledger_account_id: usdLedgerAccount }) },
    { constraint: 'transfers_source_account_id_currency_fkey', table: 'transfers', change: () => ({ ...newTransfer(), source_account_id: w.usd }) },
    { constraint: 'transfers_destination_account_id_currency_fkey', table: 'transfers', change: () => ({ ...newTransfer(), destination_account_id: w.usd }) },
    { constraint: 'transfers_ledger_transaction_id_currency_fkey', table: 'transfers', change: () => ({ ...newTransfer(), ledger_transaction_id: w.usdDeposit.posting }) },
    { constraint: 'transfers_initiated_by_user_id_fkey', table: 'transfers', change: () => ({ ...newTransfer(), initiated_by_user_id: id() }) },
    { constraint: 'funding_operations_account_id_currency_fkey', table: 'funding_operations', change: () => ({ ...newFunding(), account_id: w.usd }) },
    // The USD posting already has a record, so the unique rule must go first to reach the foreign key.
    { constraint: 'funding_operations_ledger_transaction_id_currency_fkey', table: 'funding_operations', change: () => ({ ...newFunding(), ledger_transaction_id: w.usdDeposit.posting }), without: 'funding_operations_ledger_transaction_id_key' },
    { constraint: 'funding_operations_initiated_by_user_id_fkey', table: 'funding_operations', change: () => ({ ...newFunding(), initiated_by_user_id: id() }) },
    { constraint: 'idempotency_keys_user_id_fkey', table: 'idempotency_keys', change: () => ({ id: id(), user_id: id() }) },
    { constraint: 'reconciliation_batches_created_by_user_id_fkey', table: 'reconciliation_batches', change: () => ({ id: id(), file_sha256: hash(), created_by_user_id: id() }) },
    { constraint: 'reconciliation_items_batch_id_fkey', table: 'reconciliation_items', change: () => ({ id: id(), batch_id: id() }) },
    { constraint: 'reconciliation_items_matched_ledger_transaction_id_fkey', table: 'reconciliation_items', change: () => ({ id: id(), row_no: 9, matched_ledger_transaction_id: id() }) },
  ];
  // The transfer posting is free of a funding record, and the deposit posting of a transfer record.
  const newTransfer = () => ({ id: id(), reference: 'new', ledger_transaction_id: w.deposit.posting });
  const newFunding = () => ({ id: id(), external_reference: 'new', ledger_transaction_id: w.transfer.posting });
  let usdLedgerAccount: string;
  beforeAll(async () => {
    usdLedgerAccount = await ledgerAccountOf(owner, w.usd);
  });

  test.each(checks)('B5: $constraint refuses with 23514', async (c) => {
    expect(await refusedCopy(c)).toMatchObject({ code: '23514', constraint: c.constraint });
  });
  test.each(unique)('B5: $constraint refuses with 23505', async (c) => {
    expect(await refusedCopy(c)).toMatchObject({ code: '23505', constraint: c.constraint });
  });
  test.each(foreign)('B5: $constraint refuses with 23503', async (c) => {
    expect(await refusedCopy(c)).toMatchObject({ code: '23503', constraint: c.constraint });
  });

  test('B5: every check, unique rule and foreign key in the database has a case', async () => {
    const { rows } = await owner.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint
       WHERE connamespace = 'public'::regnamespace AND contype <> 'n' AND contype <> 't'
       UNION
       SELECT indexrelid::regclass::text FROM pg_index JOIN pg_class ON pg_class.oid = indrelid
       WHERE relnamespace = 'public'::regnamespace AND indisunique`,
    );
    const inDatabase = rows.map((row) => row.name).filter((name) => name !== '_prisma_migrations_pkey');
    const tested = new Set([...checks, ...unique, ...foreign].map((c) => c.constraint));
    expect([...tested].sort()).toEqual(inDatabase.sort());
  });

  // The nullable columns in tables 8 to 21 of the specification. Every other column must refuse NULL.
  const nullable: Record<string, string[]> = {
    users: [],
    refresh_tokens: ['replaced_by_id', 'used_at', 'revoked_at', 'ip_address', 'user_agent'],
    supported_currencies: [],
    accounts: [],
    account_balances: [],
    ledger_accounts: ['account_id'],
    ledger_transactions: ['reverses_transaction_id', 'description'],
    ledger_entries: [],
    transfers: ['narration', 'reversed_at'],
    funding_operations: ['reversed_at'],
    idempotency_keys: ['response_status', 'response_body', 'resource_id'],
    audit_logs: ['actor_id', 'resource_id', 'ip_address', 'request_id'],
    reconciliation_batches: ['summary', 'error_message', 'lease_expires_at', 'completed_at'],
    reconciliation_items: [
      'row_no', 'external_reference', 'type', 'currency', 'amount_minor', 'occurred_at', 'raw',
      'matched_ledger_transaction_id', 'detail',
    ],
  };
  test.each(Object.keys(nullable))('B5: %s refuses NULL in every required column (23502)', async (table) => {
    const { rows } = await owner.query<{ name: string }>(
      'SELECT attname AS name FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped',
      [table],
    );
    const required = rows.map((row) => row.name).filter((column) => !nullable[table].includes(column));
    expect(required.length).toBe(rows.length - nullable[table].length); // no misspelt name above
    for (const column of required) {
      const error = await refusedCopy({ constraint: '', table, change: () => ({ [column]: null }) });
      expect(error).toMatchObject({ code: '23502', table, column });
    }
  });

  test('B5: a parent row cannot be deleted or renumbered while something refers to it (23001)', async () => {
    const attempts = [
      ['DELETE FROM users WHERE id = $1', w.user],
      ['UPDATE users SET id = gen_random_uuid() WHERE id = $1', w.user],
      ['DELETE FROM accounts WHERE id = $1', w.a],
      ['DELETE FROM supported_currencies WHERE code = $1', 'NGN'],
      ['DELETE FROM reconciliation_batches WHERE id = $1', rows.reconciliation_batches],
      ['DELETE FROM refresh_tokens WHERE id = $1', rows.refresh_tokens],
    ];
    for (const [sql, parent] of attempts) {
      expect(await refusal(owner.query(sql, [parent]))).toMatchObject({ code: '23001' });
    }
    // The rest have parents that are immutable anyway, so read the rule instead.
    const { rows: others } = await owner.query(
      `SELECT conname FROM pg_constraint
       WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND (confdeltype <> 'r' OR confupdtype <> 'r')`,
    );
    expect(others).toEqual([]);
  });
});
