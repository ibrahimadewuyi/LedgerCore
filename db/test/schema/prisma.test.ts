// B7 and B8: the generated Prisma client, connected as ledgercore_api.
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Client } from 'pg';
import { type Prisma, PrismaClient } from '../../../generated/prisma/client';
import { describeWithDatabase } from '../support/database';
import { PASSWORD_HASH } from '../support/ledger';
import { refusal } from '../support/server';

describeWithDatabase('Prisma as ledgercore_api', (db) => {
  let prisma: PrismaClient;
  let api: Client;

  beforeAll(async () => {
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: db.server.url('ledgercore_api', db.name) }),
    });
    api = await db.connect('ledgercore_api');
  });
  afterAll(() => prisma.$disconnect());

  const register = () => prisma.user.create({ data: { email: `${randomUUID()}@example.test`, passwordHash: PASSWORD_HASH } });
  const open = (userId: string) =>
    prisma.account.create({
      data: { userId, currency: 'NGN', accountNumber: String(BigInt(`0x${randomBytes(4).toString('hex')}`)).padStart(10, '0') },
    });
  type Tx = Prisma.TransactionClient;
  const lines = async (tx: Tx, posting: string, debit: Prisma.LedgerAccountWhereInput, credit: Prisma.LedgerAccountWhereInput, amountMinor: bigint) => {
    for (const [i, where] of [debit, credit].entries()) {
      await tx.ledgerEntry.create({
        data: {
          ledgerTransactionId: posting,
          ledgerAccountId: (await tx.ledgerAccount.findFirstOrThrow({ where })).id,
          entryNo: i + 1, direction: i === 0 ? 'DEBIT' : 'CREDIT', amountMinor, currency: 'NGN',
        },
      });
    }
  };
  const deposit = (accountId: string, initiatedByUserId: string, amountMinor: bigint) =>
    prisma.$transaction(async (tx) => {
      const { id } = await tx.ledgerTransaction.create({ data: { type: 'DEPOSIT', currency: 'NGN', entryCount: 2 } });
      await lines(tx, id, { code: 'CLEARING:NGN' }, { accountId }, amountMinor);
      return tx.fundingOperation.create({
        data: {
          type: 'DEPOSIT', accountId, currency: 'NGN', amountMinor, provider: 'test-bank',
          externalReference: randomUUID(), ledgerTransactionId: id, initiatedByUserId,
        },
      });
    });

  test('B7: register, open accounts, deposit and transfer; the database sets ids, times and statuses', async () => {
    const user = await register();
    expect(user).toMatchObject({ role: 'CUSTOMER', status: 'ACTIVE' });
    const [source, destination] = [await open(user.id), await open((await register()).id)];
    expect(source.status).toBe('ACTIVE');
    await deposit(source.id, user.id, 10_000_000n);

    const transfer = await prisma.$transaction(async (tx) => {
      const posting = await tx.ledgerTransaction.create({ data: { type: 'TRANSFER', currency: 'NGN', entryCount: 2 } });
      await lines(tx, posting.id, { accountId: source.id }, { accountId: destination.id }, 1_000_000n);
      const { id } = await tx.transfer.create({
        data: {
          reference: 'TRF-1', sourceAccountId: source.id, destinationAccountId: destination.id, currency: 'NGN',
          amountMinor: 1_000_000n, ledgerTransactionId: posting.id, initiatedByUserId: user.id,
        },
      });
      await tx.auditLog.create({
        data: { actorType: 'USER', actorId: user.id, action: 'transfer.create', resourceType: 'transfer', resourceId: id, outcome: 'SUCCESS' },
      });
      const key = await tx.idempotencyKey.create({
        data: {
          userId: user.id, operation: 'transfer.create', idempotencyKey: randomUUID(), requestHash: randomBytes(32),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      await tx.idempotencyKey.update({ where: { id: key.id }, data: { responseStatus: 201, responseBody: { id }, resourceId: id } });

      // now() is fixed for the transaction, so equal times to the microsecond can only come from the database.
      const [times] = await tx.$queryRaw<{ fromDatabase: boolean }[]>`
        SELECT t.created_at = now() AND p.posted_at = now() AND k.created_at = now() AND a.created_at = now()
               AND NOT EXISTS (SELECT FROM ledger_entries WHERE ledger_transaction_id = p.id AND created_at <> now())
               AS "fromDatabase"
        FROM transfers t JOIN ledger_transactions p ON p.id = t.ledger_transaction_id
        JOIN idempotency_keys k ON k.resource_id = t.id JOIN audit_logs a ON a.resource_id = t.id::text`;
      expect(times).toEqual({ fromDatabase: true });
      return tx.transfer.findUniqueOrThrow({ where: { id }, include: { ledgerTransaction: { include: { entries: true } } } });
    });

    expect(transfer.status).toBe('COMPLETED');
    expect(transfer.ledgerTransaction.entries).toHaveLength(2);
    const balance = async (accountId: string) =>
      (await prisma.accountBalance.findUniqueOrThrow({ where: { accountId } })).balanceMinor;
    expect([await balance(source.id), await balance(destination.id)]).toEqual([9_000_000n, 1_000_000n]);
  });

  test('B7: issue and rotate a refresh token, update a user, freeze an account and reverse a deposit', async () => {
    const user = await register();
    const account = await open(user.id);
    const familyId = randomUUID();
    const issue = () =>
      prisma.refreshToken.create({
        data: { userId: user.id, familyId, tokenHash: randomBytes(32), expiresAt: new Date(Date.now() + 86_400_000) },
      });
    const first = await issue();
    await prisma.refreshToken.update({ where: { id: first.id }, data: { usedAt: new Date() } });
    const second = await issue();
    await prisma.refreshToken.update({ where: { id: first.id }, data: { replacedById: second.id } });

    const renamed = await prisma.user.update({ where: { id: user.id }, data: { email: `${randomUUID()}@example.test` } });
    expect(renamed.updatedAt.getTime()).toBeGreaterThanOrEqual(user.updatedAt.getTime());

    const funding = await deposit(account.id, user.id, 500n);
    await prisma.account.update({ where: { id: account.id }, data: { status: 'FROZEN' } });
    await prisma.$transaction(async (tx) => {
      const { id } = await tx.ledgerTransaction.create({
        data: { type: 'REVERSAL', currency: 'NGN', entryCount: 2, reversesTransactionId: funding.ledgerTransactionId },
      });
      await lines(tx, id, { accountId: account.id }, { code: 'CLEARING:NGN' }, 500n);
      await tx.fundingOperation.update({ where: { id: funding.id }, data: { status: 'REVERSED', reversedAt: new Date() } });
    });
    expect((await prisma.accountBalance.findUniqueOrThrow({ where: { accountId: account.id } })).balanceMinor).toBe(0n);
  });

  test('B7: a row lock on a balance works, but not a change to its amount', async () => {
    const user = await register();
    const account = await open(user.id);
    await prisma.$transaction((tx) => tx.$queryRaw`SELECT 1 FROM account_balances WHERE account_id = ${account.id}::uuid FOR UPDATE`);
    expect(await prismaRefusal(prisma.accountBalance.update({ where: { accountId: account.id }, data: { balanceMinor: 1n } }))).toBe('42501');
  });

  /** The SQLSTATE that PostgreSQL gave Prisma. */
  async function prismaRefusal(attempt: Promise<unknown>): Promise<unknown> {
    const error = (await refusal(attempt)) as { meta?: { driverAdapterError?: { cause?: { originalCode?: string } } } };
    return error.meta?.driverAdapterError?.cause?.originalCode ?? error;
  }

  test('B8: Prisma cannot set a role, a starting status or a posting time', async () => {
    const user = await register();
    const account = await open(user.id);
    const person = () => ({ email: `${randomUUID()}@example.test`, passwordHash: PASSWORD_HASH });
    const wallet = { userId: user.id, accountNumber: '0000000001', currency: 'NGN' };
    const header = { type: 'DEPOSIT', currency: 'NGN', entryCount: 2 } as const;
    const event = { actorType: 'SYSTEM', action: 'probe', resourceType: 'probe', outcome: 'SUCCESS' } as const;
    const past = new Date('2020-01-01');
    const attempts: Record<string, () => Promise<unknown>> = {
      'user role': () => prisma.user.create({ data: { ...person(), role: 'ADMIN' } }),
      'user status': () => prisma.user.create({ data: { ...person(), status: 'ACTIVE' } }),
      'user time': () => prisma.user.create({ data: { ...person(), createdAt: past } }),
      'user id': () => prisma.user.create({ data: { ...person(), id: randomUUID() } }),
      'role of an existing user': () => prisma.user.update({ where: { id: user.id }, data: { role: 'ADMIN' } }),
      'status of an existing user': () => prisma.user.update({ where: { id: user.id }, data: { status: 'DISABLED' } }),
      'account status': () => prisma.account.create({ data: { ...wallet, status: 'FROZEN' } }),
      'owner of an account': () => prisma.account.update({ where: { id: account.id }, data: { userId: randomUUID() } }),
      'posting time': () => prisma.ledgerTransaction.create({ data: { ...header, postedAt: past } }),
      'audit time': () => prisma.auditLog.create({ data: { ...event, createdAt: past } }),
    };
    for (const [what, attempt] of Object.entries(attempts)) {
      expect([what, await prismaRefusal(attempt())]).toEqual([what, '42501']);
    }
  });

  test.each([
    ['ledger_entries', 'created_at'],
    ['transfers', 'status'],
    ['transfers', 'reversed_at'],
    ['transfers', 'created_at'],
    ['funding_operations', 'status'],
    ['funding_operations', 'created_at'],
    ['refresh_tokens', 'used_at'],
    ['idempotency_keys', 'created_at'],
  ])('B8: ledgercore_api cannot insert %s.%s', async (table, column) => {
    const error = await refusal(api.query(`INSERT INTO ${table} (${column}) VALUES (DEFAULT)`));
    expect(error).toMatchObject({ code: '42501', message: `permission denied for table ${table}` });
  });
});
