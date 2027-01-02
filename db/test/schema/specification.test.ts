// B4: checks 1 to 30 of Table 46 in the specification, on PostgreSQL 18.7. Check 31 is in triggers.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../support/database';
import {
  addLines, balanceOf, clearingAccount, createUser, createWorld, fund, insert, inTransaction, ledgerAccountOf,
  markReversed, mirror, openAccount, pair, post, reverse, transfer, type World,
} from '../support/ledger';
import { refusal } from '../support/server';

describeWithDatabase('specification checks', (db) => {
  let api: Client;
  let admin: Client;
  let owner: Client;
  let recon: Client;
  let w: World;
  let ledger: Record<'a' | 'b' | 'empty' | 'usd' | 'clearing', string>;

  beforeAll(async () => {
    [api, admin] = [await db.connect('ledgercore_api'), await db.connect()];
    [owner, recon] = [await db.connect('ledgercore_owner'), await db.connectAsRecon()];
    w = await createWorld(api);
    ledger = {
      a: await ledgerAccountOf(api, w.a),
      b: await ledgerAccountOf(api, w.b),
      empty: await ledgerAccountOf(api, w.empty),
      usd: await ledgerAccountOf(api, w.usd),
      clearing: await clearingAccount(api),
    };
  });

  test('B4 check 1: deposit, transfer, withdrawal and reversal', async () => {
    const user = await createUser(api);
    const [a, b] = [await openAccount(api, user), await openAccount(api, await createUser(api))];
    await inTransaction(api, () => fund(api, 'DEPOSIT', a, user, 10_000_000n));
    const moved = await inTransaction(api, () => transfer(api, a, b, user, 1_000_000n));
    await inTransaction(api, () => fund(api, 'WITHDRAWAL', a, user, 1_000_000n));
    expect([await balanceOf(api, a), await balanceOf(api, b)]).toEqual([8_000_000n, 1_000_000n]);

    await inTransaction(api, () => reverse(api, 'transfers', moved));
    expect([await balanceOf(api, a), await balanceOf(api, b)]).toEqual([9_000_000n, 0n]);
  });

  /** Runs in one transaction. `why` is a constraint name, or text from a trigger's or privilege error. */
  type Check = [number: number, what: string, code: string, why: string, client: () => Client, bad: () => Promise<unknown>];
  const asApi = () => api;
  const asAdmin = () => admin;
  const asOwner = () => owner;
  const asRecon = () => recon;

  const checks: Check[] = [
    [2, 'unbalanced posting', '23514', 'is unbalanced: debits 500 credits 400', asApi, () =>
      post(api, 'TRANSFER', pair(ledger.a, ledger.b, 500n, 400n))],
    [3, 'posting with no entries', '23514', 'expected 2 entries, found 0', asApi, () =>
      post(api, 'TRANSFER', [], { entryCount: 2 })],
    [4, 'zero-amount entry', '23514', 'ledger_entries_amount_positive_check', asApi, () =>
      post(api, 'TRANSFER', pair(ledger.a, ledger.b, 0n))],
    [5, 'negative-amount entry', '23514', 'ledger_entries_amount_positive_check', asApi, () =>
      post(api, 'TRANSFER', pair(ledger.a, ledger.b, -500n))],
    [6, 'USD ledger account inside an NGN posting', '23503', 'ledger_entries_ledger_account_id_currency_fkey', asApi, () =>
      post(api, 'TRANSFER', pair(ledger.a, ledger.usd, 500n))],
    [7, 'transfer from an NGN account to a USD account', '23503', 'transfers_destination_account_id_currency_fkey', asApi, () =>
      transfer(api, w.a, w.b, w.user, 500n, { destination_account_id: w.usd })],
    [8, 'self-transfer', '23514', 'transfers_distinct_accounts_check', asApi, () =>
      transfer(api, w.a, w.b, w.user, 500n, { destination_account_id: w.a })],
    [9, 'overdraft posted directly', '23514', 'account_balances_non_negative_check', asApi, () =>
      transfer(api, w.empty, w.a, w.user, 1n)],
    [10, 'balanced transfer posting with no transfer row', '23514', 'does not match its business record (TRANSFER)', asApi, () =>
      post(api, 'TRANSFER', pair(ledger.a, ledger.b, 500n))],
    [11, 'entries that disagree with the transfer amount', '23514', 'does not match its business record (TRANSFER)', asApi, () =>
      transfer(api, w.a, w.b, w.user, 500n, { amount_minor: 400n })],
    [12, 'funding record claiming a transfer posting', '23514', 'does not match its business record (TRANSFER)', asApi, async () => {
      const { posting } = await transfer(api, w.a, w.b, w.user, 500n);
      await fund(api, 'DEPOSIT', w.b, w.user, 500n, { ledger_transaction_id: posting });
    }],
    [13, 'balanced entries appended to a committed posting', '23514', 'expected 2 entries, found 4', asApi, () =>
      addLines(api, w.transfer.posting, pair(ledger.clearing, ledger.empty, 500n), 'NGN', 3)],
    [14, 'API updates a ledger entry', '42501', 'permission denied for table ledger_entries', asApi, () =>
      api.query('UPDATE ledger_entries SET amount_minor = 1')],
    [15, 'API deletes a ledger entry', '42501', 'permission denied for table ledger_entries', asApi, () =>
      api.query('DELETE FROM ledger_entries')],
    [16, 'superuser updates a ledger entry', '23001', 'UPDATE on ledger_entries is forbidden', asAdmin, () =>
      admin.query('UPDATE ledger_entries SET amount_minor = 1')],
    [17, 'superuser truncates the ledger', '23001', 'TRUNCATE on ledger_entries is forbidden', asAdmin, () =>
      admin.query('TRUNCATE ledger_entries')],
    [18, 'API writes a balance directly', '42501', 'permission denied for table account_balances', asApi, () =>
      api.query('UPDATE account_balances SET balance_minor = 1')],
    [19, 'second reversal of the same posting', '23505', 'ledger_transactions_reverses_transaction_id_key', asApi, async () => {
      const original = await transfer(api, w.a, w.b, w.user, 500n);
      await reverse(api, 'transfers', original);
      await post(api, 'REVERSAL', await mirror(api, original.posting), { reverses: original.posting });
    }],
    [20, 'transfer marked REVERSED with no reversal posting', '23514', 'marked REVERSED without a reversal posting', asApi, () =>
      markReversed(api, 'transfers', w.transfer.record)],
    [21, 'duplicate transfer reference', '23505', 'transfers_reference_key', asApi, async () => {
      await transfer(api, w.a, w.b, w.user, 500n, { reference: 'TRF-duplicate' });
      await transfer(api, w.a, w.b, w.user, 500n, { reference: 'TRF-duplicate' });
    }],
    [22, 'same external deposit credited twice', '23505', 'funding_operations_provider_external_reference_key', asApi, async () => {
      await fund(api, 'DEPOSIT', w.a, w.user, 500n, { external_reference: 'EXT-1' });
      await fund(api, 'DEPOSIT', w.a, w.user, 500n, { external_reference: 'EXT-1' });
    }],
    [23, 'closing an account that holds money', '23514', 'account with non-zero balance cannot be closed', asApi, () =>
      api.query(`UPDATE accounts SET status = 'CLOSED' WHERE id = $1`, [w.a])],
    [24, 'posting to a frozen account', 'LC001', 'is FROZEN', asApi, async () => {
      await api.query(`UPDATE accounts SET status = 'FROZEN' WHERE id = $1`, [w.b]);
      await transfer(api, w.a, w.b, w.user, 500n);
    }],
    [25, 'idempotency key committed without a result', '23514', 'committed without a result', asApi, () => claimKey(api)],
    // Until phase 13 grants DELETE to the API, only the owner can reach this trigger.
    [26, 'deleting an unexpired idempotency key', '23001', 'unexpired idempotency keys cannot be deleted', asOwner, async () => {
      const id = await claimKey(owner);
      await owner.query('DELETE FROM idempotency_keys WHERE id = $1', [id]);
    }],
    [27, 'superuser deletes audit records', '23001', 'DELETE on audit_logs is forbidden', asAdmin, async () => {
      await insert(admin, 'audit_logs', { actor_type: 'SYSTEM', action: 'probe', resource_type: 'probe', outcome: 'SUCCESS' });
      await admin.query('DELETE FROM audit_logs');
    }],
    [28, 'Go role inserts a ledger entry', '42501', 'permission denied for table ledger_entries', asRecon, () =>
      addLines(recon, w.transfer.posting, pair(ledger.a, ledger.b, 500n))],
    [29, 'Go role updates a balance', '42501', 'permission denied for table account_balances', asRecon, () =>
      recon.query('UPDATE account_balances SET balance_minor = 1')],
    [30, 'Go role reads password hashes', '42501', 'permission denied for table users', asRecon, () =>
      recon.query('SELECT password_hash FROM users')],
  ];

  function claimKey(client: Client) {
    return insert(client, 'idempotency_keys', {
      user_id: w.user,
      operation: 'transfer.create',
      idempotency_key: randomUUID(),
      request_hash: randomBytes(32),
      expires_at: new Date(Date.now() + 86_400_000),
    });
  }

  test.each(checks)('B4 check %i: %s is refused with %s', async (_number, _what, code, why, client, bad) => {
    const error = await refusal(inTransaction(client(), bad));
    expect(error).toMatchObject({ code });
    expect(error.constraint ?? error.message).toContain(why);
  });

  test('B4: every check from 1 to 30 is here', () => {
    expect(checks.map(([number]) => number)).toEqual(Array.from({ length: 29 }, (_, i) => i + 2));
  });
});
