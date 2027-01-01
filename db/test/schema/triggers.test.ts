// B5 for triggers, B9, B10 and B12. Each bad write is tried in a normal session and in a replica session,
// where only ENABLE ALWAYS keeps a trigger running and foreign keys are not checked.
import { randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../support/database';
import {
  addLines, clearingAccount, createUser, createWorld, fund, insert, inTransaction, ledgerAccountOf, markReversed, mirror,
  openAccount, pair, post, reverse, transfer, type World,
} from '../support/ledger';
import { refusal } from '../support/server';

type Mode = 'origin' | 'replica';

describeWithDatabase('triggers', (db) => {
  let session: Client; // an administrator, who can choose the mode and then become the role
  let w: World;
  let ledger: Record<'a' | 'b' | 'empty' | 'clearing', string>;

  beforeAll(async () => {
    const api = await db.connect('ledgercore_api');
    session = await db.connect();
    w = await createWorld(api);
    ledger = {
      a: await ledgerAccountOf(api, w.a),
      b: await ledgerAccountOf(api, w.b),
      empty: await ledgerAccountOf(api, w.empty),
      clearing: await clearingAccount(api),
    };
  });

  async function become(role: string) {
    await session.query(`SET LOCAL ROLE ${role}`);
  }
  const setStatus = (account: string, status: string) =>
    session.query('UPDATE accounts SET status = $2 WHERE id = $1', [account, status]);
  const key = (extra: Record<string, unknown> = {}) =>
    insert(session, 'idempotency_keys', {
      user_id: w.user, operation: 'transfer.create', idempotency_key: randomUUID(), request_hash: randomBytes(32),
      expires_at: '2100-01-01', ...extra,
    });
  const answered = { response_status: 201, response_body: '{}' };
  const auditEvent = (extra: Record<string, unknown> = {}) => {
    const row = { actor_type: 'SYSTEM', action: 'probe', resource_type: 'probe', outcome: 'SUCCESS', ...extra };
    const columns = Object.keys(row);
    // No RETURNING: ledgercore_recon may insert here but not read.
    return session.query(
      `INSERT INTO audit_logs (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
  };
  const sql = (text: string, ...values: unknown[]) => session.query(text, values);

  interface BadWrite {
    trigger: string;
    what: string;
    role?: 'ledgercore_api' | 'ledgercore_owner';
    code: '23001' | '23514' | '42501' | 'LC001';
    message: string;
    bad: () => Promise<unknown>;
  }
  const mismatch = 'does not match its business record';
  const badWrites: BadWrite[] = [
    // Ledger and audit history
    ...(['ledger_entries', 'ledger_transactions', 'ledger_accounts', 'audit_logs'] as const).flatMap((table) =>
      ['UPDATE', 'DELETE'].map((operation): BadWrite => ({
        trigger: `${table}_immutable`, what: `${operation} as the owner`, role: 'ledgercore_owner', code: '23001',
        message: `${operation} on ${table} is forbidden`,
        bad: async () => {
          await auditEvent();
          await sql(operation === 'UPDATE' ? `UPDATE ${table} SET id = id` : `DELETE FROM ${table}`);
        },
      })),
    ),
    ...['ledger_entries', 'ledger_transactions', 'audit_logs', 'transfers', 'funding_operations', 'idempotency_keys', 'account_balances'].map(
      (table): BadWrite => ({
        // CASCADE, because a foreign key to the table would otherwise refuse first.
        trigger: `${table}_no_truncate`, what: 'B12: TRUNCATE as the owner', role: 'ledgercore_owner', code: '23001',
        message: `TRUNCATE on ${table} is forbidden`, bad: () => sql(`TRUNCATE ${table} CASCADE`),
      }),
    ),
    {
      trigger: 'audit_logs_actor_guard', what: 'specification check 31: the Go role records an event as a USER',
      role: 'ledgercore_owner', code: '42501', message: 'reconciliation service may only record SERVICE events',
      bad: async () => {
        await sql('GRANT INSERT ON audit_logs TO ledgercore_recon'); // arrives in phase 14; rolled back here
        await sql('RESET ROLE');
        await become('ledgercore_recon');
        await auditEvent({ actor_type: 'SERVICE' }); // allowed
        await auditEvent({ actor_type: 'USER', actor_id: w.user });
      },
    },

    // Postings
    { trigger: 'ledger_transactions_verify', what: 'a header with no lines', code: '23514', message: 'expected 2 entries, found 0', bad: () => post(session, 'TRANSFER', [], { entryCount: 2 }) },
    { trigger: 'ledger_entries_verify', what: 'a balanced pair added to a committed posting', code: '23514', message: 'expected 2 entries, found 4', bad: () => addLines(session, w.transfer.posting, pair(ledger.clearing, ledger.empty, 500n), 'NGN', 3) },
    { trigger: 'ledger_entries_apply_balance', what: 'an overdraft', code: '23514', message: 'account_balances_non_negative_check', bad: () => transfer(session, w.empty, w.a, w.user, 1n) },
    { trigger: 'ledger_entries_apply_balance', what: 'a transfer from a frozen account', code: 'LC001', message: 'is FROZEN', bad: async () => {
      await setStatus(w.a, 'FROZEN');
      await transfer(session, w.a, w.b, w.user, 500n);
    } },
    { trigger: 'ledger_entries_apply_balance', what: 'a deposit to a closed account', code: 'LC001', message: 'is CLOSED', bad: async () => {
      await setStatus(w.empty, 'CLOSED');
      await fund(session, 'DEPOSIT', w.empty, w.user, 500n);
    } },
    { trigger: 'ledger_entries_apply_balance', what: 'a reversal that reaches a closed account', code: 'LC001', message: 'is CLOSED', bad: async () => {
      await fund(session, 'DEPOSIT', w.empty, w.user, 500n);
      const withdrawal = await fund(session, 'WITHDRAWAL', w.empty, w.user, 500n);
      await setStatus(w.empty, 'CLOSED');
      await reverse(session, 'funding_operations', withdrawal);
    } },

    // A posting and its business record
    { trigger: 'transfers_verify', what: 'a transfer record added to a committed deposit', code: '23514', message: mismatch, bad: () => insertTransferFor(w.deposit.posting) },
    { trigger: 'funding_operations_verify', what: 'a funding record added to a committed transfer', code: '23514', message: mismatch, bad: () => insertFundingFor(w.transfer.posting) },
    { trigger: 'ledger_transactions_verify', what: 'a deposit recorded as a withdrawal', code: '23514', message: mismatch, bad: () => fund(session, 'DEPOSIT', w.a, w.user, 500n, { type: 'WITHDRAWAL' }) },
    { trigger: 'ledger_transactions_verify', what: 'a deposit record for another account', code: '23514', message: mismatch, bad: () => fund(session, 'DEPOSIT', w.a, w.user, 500n, { account_id: w.b }) },
    { trigger: 'ledger_transactions_verify', what: 'a deposit record with another amount', code: '23514', message: mismatch, bad: () => fund(session, 'DEPOSIT', w.a, w.user, 500n, { amount_minor: 400n }) },
    { trigger: 'ledger_transactions_verify', what: 'a transfer record with its accounts swapped', code: '23514', message: mismatch, bad: () => transfer(session, w.a, w.b, w.user, 500n, { source_account_id: w.b, destination_account_id: w.a }) },
    { trigger: 'ledger_transactions_verify', what: 'a balanced transfer with a third account', code: '23514', message: mismatch, bad: async () => {
      const posting = await post(session, 'TRANSFER', [
        ...pair(ledger.a, ledger.b, 500n, 300n),
        { ledgerAccount: ledger.empty, direction: 'CREDIT', amount: 200n },
      ]);
      await insertTransferFor(posting, 500n);
    } },

    // Reversals
    { trigger: 'transfers_reversal_verify', what: 'REVERSED without a reversal posting', code: '23514', message: 'transfers', bad: () => markReversed(session, 'transfers', w.transfer.record) },
    { trigger: 'funding_operations_reversal_verify', what: 'REVERSED without a reversal posting', code: '23514', message: 'funding_operations', bad: () => markReversed(session, 'funding_operations', w.deposit.record) },
    { trigger: 'ledger_transactions_verify', what: 'a reversal whose original is not marked REVERSED', code: '23514', message: mismatch, bad: async () =>
      post(session, 'REVERSAL', await mirror(session, w.transfer.posting), { reverses: w.transfer.posting }) },
    { trigger: 'ledger_transactions_verify', what: 'a reversal of a different amount', code: '23514', message: mismatch, bad: async () => {
      await markReversed(session, 'transfers', w.transfer.record);
      await post(session, 'REVERSAL', pair(ledger.b, ledger.a, 999_999n), { reverses: w.transfer.posting });
    } },
    { trigger: 'ledger_transactions_verify', what: 'a reversal in the same direction', code: '23514', message: mismatch, bad: async () => {
      await markReversed(session, 'transfers', w.transfer.record);
      await post(session, 'REVERSAL', pair(ledger.a, ledger.b, 1_000_000n), { reverses: w.transfer.posting });
    } },
    { trigger: 'ledger_transactions_verify', what: 'a reversal of a reversal', code: '23514', message: mismatch, bad: async () => {
      const first = await reverse(session, 'transfers', w.transfer);
      await post(session, 'REVERSAL', await mirror(session, first), { reverses: first });
    } },

    // Status changes
    ...(['transfers', 'funding_operations'] as const).flatMap((table): BadWrite[] => [
      { trigger: `${table}_guard`, what: 'an edited amount', role: 'ledgercore_owner', code: '23001', message: 'only COMPLETED -> REVERSED', bad: () => sql(`UPDATE ${table} SET amount_minor = amount_minor + 1, status = 'REVERSED', reversed_at = now()`) },
      { trigger: `${table}_guard`, what: 'an update that changes nothing', code: '23001', message: 'only COMPLETED -> REVERSED', bad: () => sql(`UPDATE ${table} SET status = 'COMPLETED'`) },
      { trigger: `${table}_guard`, what: 'REVERSED back to COMPLETED', code: '23001', message: 'only COMPLETED -> REVERSED', bad: async () => {
        const operation =
          table === 'transfers' ? await transfer(session, w.a, w.b, w.user, 500n) : await fund(session, 'DEPOSIT', w.a, w.user, 500n);
        await reverse(session, table, operation);
        await sql(`UPDATE ${table} SET status = 'COMPLETED', reversed_at = NULL WHERE status = 'REVERSED'`);
      } },
      { trigger: `${table}_guard`, what: 'DELETE as the owner', role: 'ledgercore_owner', code: '23001', message: `${table} rows cannot be deleted`, bad: () => sql(`DELETE FROM ${table}`) },
    ]),
    { trigger: 'accounts_guard', what: 'closing an account that holds money', code: '23514', message: 'non-zero balance', bad: () => setStatus(w.a, 'CLOSED') },
    { trigger: 'accounts_guard', what: 'reopening a closed account', code: '23001', message: 'cannot be reopened', bad: async () => {
      await setStatus(w.empty, 'CLOSED');
      await setStatus(w.empty, 'ACTIVE');
    } },
    ...['id = gen_random_uuid()', 'user_id = gen_random_uuid()', "account_number = '0000000000'", "currency = 'USD'"].map(
      (change): BadWrite => ({
        trigger: 'accounts_guard', what: `SET ${change}`, role: 'ledgercore_owner', code: '23001', message: 'identity columns are immutable',
        bad: () => sql(`UPDATE accounts SET ${change} WHERE id = $1`, w.empty),
      }),
    ),
    ...["code = 'EUR'", 'minor_unit = 3'].map((change): BadWrite => ({
      trigger: 'supported_currencies_guard', what: `SET ${change}`, role: 'ledgercore_owner', code: '23001', message: 'code and minor_unit are immutable',
      bad: () => sql(`UPDATE supported_currencies SET ${change} WHERE code = 'NGN'`),
    })),

    // Idempotency
    { trigger: 'idempotency_keys_complete', what: 'a key committed without a result', code: '23514', message: 'committed without a result', bad: () => key() },
    { trigger: 'idempotency_keys_guard', what: 'a changed result', code: '23001', message: 'result is immutable', bad: async () =>
      sql('UPDATE idempotency_keys SET response_status = 500 WHERE id = $1', await key(answered)) },
    { trigger: 'idempotency_keys_guard', what: 'a changed request hash', role: 'ledgercore_owner', code: '23001', message: 'result is immutable', bad: async () =>
      sql('UPDATE idempotency_keys SET request_hash = $2 WHERE id = $1', await key(), randomBytes(32)) },
    { trigger: 'idempotency_keys_guard', what: 'deleting an unexpired key', role: 'ledgercore_owner', code: '23001', message: 'unexpired idempotency keys', bad: async () =>
      sql('DELETE FROM idempotency_keys WHERE id = $1', await key(answered)) },
  ];

  const insertTransferFor = (posting: string, amount = 10_000_000n) =>
    insert(session, 'transfers', {
      reference: randomUUID(), source_account_id: w.a, destination_account_id: w.b, currency: 'NGN',
      amount_minor: amount, ledger_transaction_id: posting, initiated_by_user_id: w.user,
    });
  const insertFundingFor = (posting: string) =>
    insert(session, 'funding_operations', {
      type: 'DEPOSIT', account_id: w.b, currency: 'NGN', amount_minor: 1_000_000n, provider: 'test-bank',
      external_reference: randomUUID(), ledger_transaction_id: posting, initiated_by_user_id: w.user,
    });

  /** Reports whether the refusal came from a statement or from COMMIT, where deferred triggers run. */
  async function attempt(mode: Mode, { bad, role = 'ledgercore_api' }: Pick<BadWrite, 'bad' | 'role'>) {
    await session.query('BEGIN');
    await session.query(`SET LOCAL session_replication_role = ${mode}`);
    await become(role);
    try {
      await bad();
    } catch (error) {
      await session.query('ROLLBACK');
      return { at: 'statement', error: error as Awaited<ReturnType<typeof refusal>> };
    }
    return { at: 'commit', error: await refusal(session.query('COMMIT')) };
  }
  const isDeferred = (trigger: string) => /_(verify|complete)$/.test(trigger);

  async function expectRefused(mode: Mode, write: BadWrite) {
    const { at, error } = await attempt(mode, write);
    expect(error).toMatchObject({ code: write.code });
    expect(`${error.message} ${error.constraint}`).toContain(write.message);
    expect(at).toBe(isDeferred(write.trigger) ? 'commit' : 'statement');
  }

  test.each(badWrites)('B5: $trigger refuses $what', (write) => expectRefused('origin', write));
  test.each(badWrites)('B9: in a replica session, $trigger refuses $what', (write) => expectRefused('replica', write));

  /** Runs correct work in the given mode and commits it. */
  async function allowed<T>(mode: Mode, role: 'ledgercore_api' | 'ledgercore_owner', work: () => Promise<T>) {
    return inTransaction(session, async () => {
      await session.query(`SET LOCAL session_replication_role = ${mode}`);
      await become(role);
      return work();
    });
  }

  test.each(['origin', 'replica'] as const)('B5, B9: accounts_provision and supported_currencies_clearing create rows (%s)', async (mode) => {
    const account = await allowed(mode, 'ledgercore_api', async () => openAccount(session, await createUser(session)));
    const code = mode === 'origin' ? 'EUR' : 'CAD';
    await allowed(mode, 'ledgercore_owner', () =>
      sql('INSERT INTO supported_currencies (code, name, minor_unit) VALUES ($1, $2, 2)', code, code),
    );
    const { rows } = await session.query(
      `SELECT l.code, l.kind, l.type, l.normal_balance, l.currency, b.balance_minor, b.version
       FROM ledger_accounts l LEFT JOIN account_balances b USING (account_id)
       WHERE l.account_id = $1 OR l.code = $2 ORDER BY l.code`,
      [account, `CLEARING:${code}`],
    );
    expect(rows).toEqual([
      { code: `CLEARING:${code}`, kind: 'SETTLEMENT_CLEARING', type: 'ASSET', normal_balance: 'DEBIT', currency: code, balance_minor: null, version: null },
      { code: `CUSTOMER:${account}`, kind: 'CUSTOMER', type: 'LIABILITY', normal_balance: 'CREDIT', currency: 'NGN', balance_minor: '0', version: '0' },
    ]);
  });

  test.each(['origin', 'replica'] as const)('B5, B9: what the rules allow still works (%s)', async (mode) => {
    // A reversal reaches frozen accounts (ADR-015), and an empty account can be closed.
    await allowed(mode, 'ledgercore_api', async () => {
      const moved = await transfer(session, w.a, w.b, w.user, 500n);
      await setStatus(w.b, 'FROZEN');
      await reverse(session, 'transfers', moved);
      await setStatus(w.b, 'ACTIVE');
      await setStatus(await openAccount(session, await createUser(session)), 'CLOSED');
      const claimed = await key();
      await sql(`UPDATE idempotency_keys SET response_status = 201, response_body = '{}' WHERE id = $1`, claimed);
    });
    // An expired key can be deleted. Its creation time must be in the past, which only the owner can set.
    await allowed(mode, 'ledgercore_owner', async () => {
      const expired = await key({ ...answered, created_at: '2000-01-01', expires_at: '2000-01-08' });
      expect((await sql('DELETE FROM idempotency_keys WHERE id = $1', expired)).rowCount).toBe(1);
    });
  });

  test('B12: TRUNCATE ... CASCADE from an unprotected table is refused too', async () => {
    const owner = await db.connect('ledgercore_owner');
    for (const table of ['users', 'accounts', 'ledger_accounts', 'supported_currencies']) {
      expect(await refusal(owner.query(`TRUNCATE ${table} CASCADE`))).toMatchObject({ code: '23001' });
    }
  });

  test('B10: every trigger is ENABLE ALWAYS and has a case above', async () => {
    const { rows } = await session.query<{ name: string; enabled: string }>(
      `SELECT tgname AS name, tgenabled AS enabled FROM pg_trigger JOIN pg_class ON pg_class.oid = tgrelid
       WHERE NOT tgisinternal AND relnamespace = 'public'::regnamespace ORDER BY tgname`,
    );
    expect(rows.filter((row) => row.enabled !== 'A')).toEqual([]);
    const tested = new Set(['accounts_provision', 'supported_currencies_clearing', ...badWrites.map((write) => write.trigger)]);
    expect(rows.map((row) => row.name).sort()).toEqual([...tested].sort());
  });
});
