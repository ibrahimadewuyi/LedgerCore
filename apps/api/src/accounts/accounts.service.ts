import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../../generated/prisma/client.ts';
import { AccountAccess } from '../access-control/account-access.ts';
import { ForbiddenError, type ForbiddenReason } from '../access-control/forbidden-error.ts';
import { AuditService } from '../audit/audit.service.ts';
import type { Caller } from '../auth/access-tokens.ts';
import { PrismaService } from '../database/prisma.service.ts';
import { type Tx, TransactionRunner } from '../database/transaction-runner.ts';
import { CurrencyNotSupportedError } from './account-errors.ts';
import { AccountNumbers } from './account-numbers.ts';
import { type AccountView, readAccounts } from './account-view.ts';

const NUMBER_ATTEMPTS = 5;

/** What a customer does with their own accounts. */
@Injectable()
export class AccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionRunner,
    private readonly access: AccountAccess,
    private readonly audit: AuditService,
    private readonly numbers: AccountNumbers,
  ) {}

  /** Returns the open account in this currency if there is one, so a request can be repeated (ADR-028). */
  async open(caller: Caller, currency: string): Promise<{ created: boolean; account: AccountView }> {
    const { userId } = caller;
    const event = { actorType: 'USER', actorId: userId, action: 'account.open', resourceType: 'account' } as const;
    try {
      // READ COMMITTED: each read after the lock must see what its previous holder committed.
      return await this.transactions.run(async (tx) => {
        // admin:grant takes the same lock, so an admin never gets an account (ADR-027).
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
        const reason = await openingRefusal(tx, userId);
        if (reason) throw new ForbiddenError(reason);

        const [existing] = await readAccounts(
          tx, Prisma.sql`a.user_id = ${userId}::uuid AND a.currency = ${currency} AND a.status <> 'CLOSED'`,
        );
        if (existing) return { created: false, account: existing };

        const supported = await tx.supportedCurrency.findUnique({ where: { code: currency }, select: { isActive: true } });
        if (!supported?.isActive) throw new CurrencyNotSupportedError();
        const id = await this.insert(tx, userId, currency);
        await this.audit.recordSuccess(tx, { ...event, resourceId: id });
        const [account] = await readAccounts(tx, Prisma.sql`a.id = ${id}::uuid`);
        return { created: true, account };
      }, { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      if (error instanceof ForbiddenError) {
        await this.audit.recordRefusal({ ...event, outcome: 'DENIED', metadata: { reason: error.reason } });
      }
      throw error;
    }
  }

  /** There is no id to check, so the caller's own id is the filter. */
  list(caller: Caller): Promise<AccountView[]> {
    return readAccounts(this.prisma, Prisma.sql`a.user_id = ${caller.userId}::uuid`);
  }

  async get(caller: Caller, id: string): Promise<AccountView> {
    const owned = await this.access.requireOwned(caller, id);
    const [account] = await readAccounts(this.prisma, Prisma.sql`a.id = ${owned.id}::uuid`);
    return account;
  }

  /** Triggers add the balance and the ledger account. */
  private async insert(tx: Tx, userId: string, currency: string): Promise<string> {
    for (let attempt = 1; attempt <= NUMBER_ATTEMPTS; attempt++) {
      // Without the column, this would also hide a second open account in this currency.
      const [account] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO accounts (user_id, account_number, currency)
        VALUES (${userId}::uuid, ${this.numbers.next()}, ${currency})
        ON CONFLICT (account_number) DO NOTHING RETURNING id`;
      if (account) return account.id;
    }
    throw new Error(`${NUMBER_ATTEMPTS} account numbers in a row were taken`);
  }
}

/** Asks the database, because the token may be older than a change of role or status. */
async function openingRefusal(tx: Tx, userId: string): Promise<ForbiddenReason | undefined> {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { role: true, status: true } });
  if (user?.role !== 'CUSTOMER') return 'NOT_A_CUSTOMER';
  return user.status === 'ACTIVE' ? undefined : 'USER_DISABLED';
}
