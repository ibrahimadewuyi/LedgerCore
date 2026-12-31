import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.ts';
import type { Caller } from '../auth/access-tokens.ts';
import { PrismaService } from '../database/prisma.service.ts';
import { TransactionRunner } from '../database/transaction-runner.ts';
import { ApiError, ValidationError } from '../errors/api-error.ts';

declare const marker: unique symbol;
/**
 * Proof that the caller owns this account. Only requireOwned creates it. It has only what never changes: the
 * status could be out of date by the time the money moves.
 */
export interface OwnedAccount {
  readonly id: string;
  readonly ownerId: string;
  readonly currency: string;
  readonly [marker]: true;
}

/** The same for someone else's account and for one that does not exist (ADR-024). */
export class AccountNotFoundError extends ApiError {
  constructor() {
    super(404, 'ACCOUNT_NOT_FOUND', 'There is no such account.');
  }
}

const ACCOUNT_ID = z.uuid();

@Injectable()
export class AccountAccess {
  constructor(
    private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly transactions: TransactionRunner,
  ) {}

  /**
   * Call this before the transaction. An account never changes owner, so the answer stays true. Inside one it always
   * throws: it would take a second connection while holding the first.
   */
  async requireOwned(caller: Caller, id: string): Promise<OwnedAccount> {
    this.transactions.assertNoneOpen('AccountAccess.requireOwned');
    if (!ACCOUNT_ID.safeParse(id).success) throw new ValidationError('The account id is not valid.');
    const account = await this.prisma.account.findUnique({ where: { id }, select: { id: true, userId: true, currency: true } });
    if (account?.userId === caller.userId) {
      return { id: account.id, ownerId: account.userId, currency: account.currency } as OwnedAccount;
    }
    await this.audit.recordRefusal({
      actorType: 'USER',
      actorId: caller.userId,
      action: 'account.access',
      resourceType: 'account',
      resourceId: id.toLowerCase(),
      outcome: 'DENIED',
      metadata: { reason: account ? 'NOT_OWNER' : 'NOT_FOUND' },
    });
    throw new AccountNotFoundError();
  }
}
