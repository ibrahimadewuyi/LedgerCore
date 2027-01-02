// Correct postings in plain SQL, as the API will write them. Amounts are minor units.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Client } from 'pg';

export interface Line {
  ledgerAccount: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: bigint;
}

/** Commits, so deferred triggers run; on any refusal rolls back and passes the error on. */
export async function inTransaction<T>(client: Client, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** Inserts one row from a map of column to value and returns its id. Undefined values are left out. */
export async function insert(client: Client, table: string, row: Record<string, unknown>): Promise<string> {
  const entries = Object.entries(row).filter(([, value]) => value !== undefined);
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO ${table} (${entries.map(([column]) => column).join(', ')})
     VALUES (${entries.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    entries.map(([, value]) => value),
  );
  return rows[0].id;
}

export const PASSWORD_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA';

export function createUser(client: Client): Promise<string> {
  return insert(client, 'users', { email: `${randomUUID()}@example.test`, password_hash: PASSWORD_HASH });
}

export function openAccount(client: Client, user: string, currency = 'NGN'): Promise<string> {
  const account_number = String(randomInt(10 ** 10)).padStart(10, '0');
  return insert(client, 'accounts', { user_id: user, account_number, currency });
}

export async function ledgerAccountOf(client: Client, account: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    'SELECT id FROM ledger_accounts WHERE account_id = $1',
    [account],
  );
  return rows[0].id;
}

export async function clearingAccount(client: Client, currency = 'NGN'): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM ledger_accounts WHERE kind = 'SETTLEMENT_CLEARING' AND currency = $1`,
    [currency],
  );
  return rows[0].id;
}

export async function balanceOf(client: Client, account: string): Promise<bigint> {
  const { rows } = await client.query<{ balance_minor: string }>(
    'SELECT balance_minor FROM account_balances WHERE account_id = $1',
    [account],
  );
  return BigInt(rows[0].balance_minor);
}

/** A header and its lines, without a business record. */
export async function post(
  client: Client,
  type: string,
  lines: Line[],
  options: { currency?: string; reverses?: string; entryCount?: number } = {},
): Promise<string> {
  const currency = options.currency ?? 'NGN';
  const posting = await insert(client, 'ledger_transactions', {
    type,
    currency,
    entry_count: options.entryCount ?? lines.length,
    reverses_transaction_id: options.reverses,
  });
  await addLines(client, posting, lines, currency);
  return posting;
}

export async function addLines(client: Client, posting: string, lines: Line[], currency = 'NGN', firstNo = 1) {
  for (const [i, line] of lines.entries()) {
    await insert(client, 'ledger_entries', {
      ledger_transaction_id: posting,
      ledger_account_id: line.ledgerAccount,
      entry_no: firstNo + i,
      direction: line.direction,
      amount_minor: line.amount,
      currency,
    });
  }
}

export const pair = (debit: string, credit: string, amount: bigint, creditAmount = amount): Line[] => [
  { ledgerAccount: debit, direction: 'DEBIT', amount },
  { ledgerAccount: credit, direction: 'CREDIT', amount: creditAmount },
];

export interface Operation {
  posting: string;
  record: string;
}

/** A deposit or withdrawal inside the caller's transaction. Overrides replace columns of the record. */
export async function fund(
  client: Client,
  type: 'DEPOSIT' | 'WITHDRAWAL',
  account: string,
  user: string,
  amount: bigint,
  overrides: Record<string, unknown> = {},
  currency = 'NGN',
): Promise<Operation> {
  const customer = await ledgerAccountOf(client, account);
  const clearing = await clearingAccount(client, currency);
  const lines = type === 'DEPOSIT' ? pair(clearing, customer, amount) : pair(customer, clearing, amount);
  const posting = await post(client, type, lines, { currency });
  const record = await insert(client, 'funding_operations', {
    type,
    account_id: account,
    currency,
    amount_minor: amount,
    provider: 'test-bank',
    external_reference: randomUUID(),
    ledger_transaction_id: posting,
    initiated_by_user_id: user,
    ...overrides,
  });
  return { posting, record };
}

/** A transfer inside the caller's transaction. Overrides replace columns of the record. */
export async function transfer(
  client: Client,
  source: string,
  destination: string,
  user: string,
  amount: bigint,
  overrides: Record<string, unknown> = {},
): Promise<Operation> {
  const lines = pair(await ledgerAccountOf(client, source), await ledgerAccountOf(client, destination), amount);
  const posting = await post(client, 'TRANSFER', lines);
  const record = await insert(client, 'transfers', {
    reference: `TRF-${randomBytes(8).toString('hex')}`,
    source_account_id: source,
    destination_account_id: destination,
    currency: 'NGN',
    amount_minor: amount,
    ledger_transaction_id: posting,
    initiated_by_user_id: user,
    ...overrides,
  });
  return { posting, record };
}

export async function markReversed(client: Client, table: 'transfers' | 'funding_operations', record: string) {
  await client.query(`UPDATE ${table} SET status = 'REVERSED', reversed_at = now() WHERE id = $1`, [record]);
}

/** The original's lines with each direction swapped. */
export async function mirror(client: Client, posting: string): Promise<Line[]> {
  const { rows } = await client.query<{ id: string; direction: string; amount: string }>(
    `SELECT ledger_account_id AS id, direction, amount_minor AS amount FROM ledger_entries
     WHERE ledger_transaction_id = $1 ORDER BY entry_no`,
    [posting],
  );
  return rows.map((row) => ({
    ledgerAccount: row.id,
    direction: row.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
    amount: BigInt(row.amount),
  }));
}

/** A complete reversal inside the caller's transaction. */
export async function reverse(client: Client, table: 'transfers' | 'funding_operations', original: Operation) {
  await markReversed(client, table, original.record);
  return post(client, 'REVERSAL', await mirror(client, original.posting), { reverses: original.posting });
}

export interface World {
  user: string;
  /** Two funded NGN accounts and an empty one. */
  a: string;
  b: string;
  empty: string;
  /** A funded USD account. */
  usd: string;
  deposit: Operation;
  usdDeposit: Operation;
  transfer: Operation;
}

/**
 * Accounts with money and history, written as ledgercore_api. A holds 90,000.00 and B 60,000.00. `user` owns A and
 * the USD account and starts every operation; B and the empty account have owners of their own.
 */
export async function createWorld(api: Client): Promise<World> {
  const user = await createUser(api);
  const [a, b, empty] = [await openAccount(api, user), await openAccount(api, await createUser(api)), await openAccount(api, await createUser(api))];
  const usd = await openAccount(api, user, 'USD');
  const deposit = await inTransaction(api, () => fund(api, 'DEPOSIT', a, user, 10_000_000n));
  await inTransaction(api, () => fund(api, 'DEPOSIT', b, user, 5_000_000n));
  const usdDeposit = await inTransaction(api, () => fund(api, 'DEPOSIT', usd, user, 100_000n, {}, 'USD'));
  const moved = await inTransaction(api, () => transfer(api, a, b, user, 1_000_000n));
  return { user, a, b, empty, usd, deposit, usdDeposit, transfer: moved };
}
