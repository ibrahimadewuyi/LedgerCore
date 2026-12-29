// B11. Both transactions are held open at a known point, so the order never depends on timing.
import type { Client } from 'pg';
import { describeWithDatabase } from '../support/database';
import { balanceOf, createUser, fund, openAccount } from '../support/ledger';
import { refusal } from '../support/server';

describeWithDatabase('deposit against closing the account', (db) => {
  let admin: Client;
  let depositor: Client;
  let closer: Client;
  let user: string;
  let account: string;

  beforeAll(async () => {
    admin = await db.connect();
    depositor = await db.connect('ledgercore_api');
    closer = await db.connect('ledgercore_api');
    user = await createUser(depositor);
  });
  beforeEach(async () => {
    account = await openAccount(depositor, user);
  });
  afterEach(async () => {
    await Promise.all([depositor.query('ROLLBACK'), closer.query('ROLLBACK')]);
  });

  const pidOf = async (client: Client) =>
    (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;

  /** Resolves when `waiting` is blocked by a lock that `holding` has. */
  async function untilBlocked(waiting: number, holding: number) {
    const deadline = Date.now() + 2_500; // the server gives up on a lock after 3 seconds
    for (;;) {
      const { rows } = await admin.query<{ blocked: boolean }>('SELECT $1 = ANY (pg_blocking_pids($2)) AS blocked', [
        holding, waiting,
      ]);
      if (rows[0].blocked) return;
      if (Date.now() > deadline) throw new Error('the second transaction did not wait for the first');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const deposit = () => fund(depositor, 'DEPOSIT', account, user, 1_000_000n);
  const close = () => closer.query(`UPDATE accounts SET status = 'CLOSED' WHERE id = $1`, [account]);
  const statusOf = async () =>
    (await admin.query<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [account])).rows[0].status;

  /** `first` finishes its work and stays open; `second` starts, waits for it, and is refused after it commits. */
  async function race(first: Client, firstWork: () => Promise<unknown>, second: Client, secondWork: () => Promise<unknown>) {
    const [firstPid, secondPid] = [await pidOf(first), await pidOf(second)];
    await first.query('BEGIN');
    await second.query('BEGIN');
    await firstWork();
    const refused = refusal(secondWork());
    refused.catch(() => undefined); // reported by the await below, not as an unhandled rejection
    await untilBlocked(secondPid, firstPid);
    await first.query('COMMIT');
    return refused;
  }

  test('B11: a close that starts during a deposit is refused', async () => {
    const error = await race(depositor, deposit, closer, close);
    expect(error).toMatchObject({ code: '23514', message: 'account with non-zero balance cannot be closed' });
    expect([await statusOf(), await balanceOf(admin, account)]).toEqual(['ACTIVE', 1_000_000n]);
  });

  test('B11: a deposit that starts during a close is refused', async () => {
    const error = await race(closer, close, depositor, deposit);
    expect(error).toMatchObject({ code: '23514', message: `account ${account} is CLOSED` });
    expect([await statusOf(), await balanceOf(admin, account)]).toEqual(['CLOSED', 0n]);
  });

  test('B11: no closed account holds money', async () => {
    const { rows } = await admin.query(
      `SELECT id FROM accounts JOIN account_balances ON account_id = id WHERE status = 'CLOSED' AND balance_minor <> 0`,
    );
    expect(rows).toEqual([]);
  });
});
