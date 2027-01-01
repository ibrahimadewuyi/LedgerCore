// B18, and the order of the steps of an admin write. The steps are test code; everything else is real.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { createUser, openAccount } from '../../../db/test/support/ledger.ts';
import { type AdminSteps, AdminWrites } from '../src/access-control/admin-writes.ts';
import type { Caller } from '../src/auth/access-tokens.ts';
import type { Tx } from '../src/database/transaction-runner.ts';
import { ApiError } from '../src/errors/api-error.ts';
import { type RunningApi, startApi } from './support/api.ts';

describeWithDatabase('AdminWrites', (db) => {
  let admin: Client;
  let api: RunningApi;
  let chidi: Caller;
  let account: string;
  beforeAll(async () => {
    admin = await db.connect();
    // A stricter default, so these tests also fail if the transaction does not ask for READ COMMITTED.
    await admin.query(`ALTER DATABASE ${db.name} SET default_transaction_isolation = 'repeatable read'`);
    api = await startApi(db.server.url('ledgercore_api', db.name));
  });
  beforeEach(async () => {
    chidi = { userId: await createUser(admin), role: 'ADMIN' };
    await admin.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [chidi.userId]);
    account = await openAccount(admin, await createUser(admin));
  });
  afterAll(() => api.close());

  const run = <Locked, Result>(steps: AdminSteps<Locked, Result>) =>
    api.app.get(AdminWrites, { strict: false })
      .run(chidi, { action: 'probe.write', resourceType: 'probe', resourceId: account, adminReason: 'why' }, steps);
  const rows = async () =>
    (await admin.query<Record<string, unknown>>(
      'SELECT actor_type, resource_type, resource_id, outcome, metadata FROM audit_logs WHERE actor_id = $1', [chidi.userId],
    )).rows;
  const row = (outcome: string, metadata: object) => [{ actor_type: 'USER', resource_type: 'probe', resource_id: account, outcome, metadata }];
  const statusOf = async () => (await admin.query<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [account])).rows[0].status;
  const freeze = (tx: Tx) => tx.account.update({ where: { id: account }, data: { status: 'FROZEN' }, select: { id: true } });
  const disable = () => admin.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [chidi.userId]);

  test.each([true, false])('write receives what lock returned, and its result and changed: %s are passed on', async (changed) => {
    const result = await run({
      lock: () => Promise.resolve('locked'),
      write: (_tx, { userId }, locked) => Promise.resolve({ changed, result: { userId, locked } }),
    });
    expect(result).toEqual({ userId: chidi.userId, locked: 'locked' });
    expect(await rows()).toEqual(row('SUCCESS', { adminReason: 'why', changed }));
  });

  test('the admin is checked after lock and before write', async () => {
    const steps: string[] = [];
    const attempt = run({
      lock: async (tx) => {
        await tx.$queryRaw`SELECT 1`; // the transaction has begun before the admin is disabled
        await disable();
        steps.push('lock');
      },
      write: () => {
        steps.push('write');
        return Promise.resolve({ changed: true, result: 'written' });
      },
    });
    await expect(attempt).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(steps).toEqual(['lock']);
    expect(await rows()).toEqual(row('DENIED', { adminReason: 'why', reason: 'USER_DISABLED' }));
  });

  test.each<[string, string | undefined, (tx: Tx) => Promise<unknown>]>([
    ['a business refusal', 'NOT_TODAY', () => Promise.reject(new ApiError(422, 'NOT_TODAY', 'x'))],
    ['a database refusal that the mapper knows', 'ACCOUNT_NOT_ACTIVE', postToFrozen],
    ['B18: an ordinary error', undefined, () => Promise.reject(new Error('a bug'))],
    ['B18: a database error that is no refusal', undefined, (tx) => tx.$queryRaw`SELECT 1 / 0`],
    ['B18: an error of ours with a 5xx status', undefined, () => Promise.reject(new ApiError(503, 'BUSY', 'x'))],
  ])('%s inside write rolls it back; the audit row has the reason %s', async (_, reason, fail) => {
    await expect(run({
      lock: () => Promise.resolve(),
      write: async (tx) => {
        await freeze(tx);
        await fail(tx);
        return { changed: true, result: undefined };
      },
    })).rejects.toThrow();
    expect(await statusOf()).toBe('ACTIVE');
    expect(await rows()).toEqual(reason === undefined ? [] : row('DENIED', { adminReason: 'why', reason }));
  });

  /** A real posting, which the trigger refuses because the account was frozen just before. */
  async function postToFrozen(tx: Tx): Promise<void> {
    const { id } = await tx.ledgerTransaction.create({ data: { type: 'DEPOSIT', currency: 'NGN', entryCount: 2 } });
    const { id: ledgerAccountId } = await tx.ledgerAccount.findFirstOrThrow({ where: { accountId: account } });
    await tx.ledgerEntry.create({
      data: { ledgerTransactionId: id, ledgerAccountId, entryNo: 1, direction: 'CREDIT', amountMinor: 500n, currency: 'NGN' },
    });
  }

  test('a failed SUCCESS row also rolls the write back', async () => {
    await admin.query(`ALTER TABLE audit_logs ADD CONSTRAINT refuse CHECK (outcome <> 'SUCCESS') NOT VALID`);
    try {
      await expect(run({
        lock: () => Promise.resolve(),
        write: async (tx) => ({ changed: true, result: await freeze(tx) }),
      })).rejects.toThrow();
    } finally {
      await admin.query('ALTER TABLE audit_logs DROP CONSTRAINT refuse');
    }
    expect([await statusOf(), await rows()]).toEqual(['ACTIVE', []]);
  });

  test('a write inside another transaction is refused', async () => {
    const nested = run({ lock: () => run({ lock: () => Promise.resolve(), write: () => Promise.reject(new Error()) }), write: () => Promise.reject(new Error()) });
    await expect(nested).rejects.toThrow('was called inside an open transaction');
    expect(await rows()).toEqual([]);
  });

  test('a missing user is not an active admin', async () => {
    chidi = { userId: randomUUID(), role: 'ADMIN' };
    await expect(run({ lock: () => Promise.resolve(), write: () => Promise.reject(new Error('reached')) })).rejects.toMatchObject({ status: 403 });
    expect(await rows()).toEqual(row('DENIED', { adminReason: 'why', reason: 'NOT_AN_ADMIN' }));
  });
});
