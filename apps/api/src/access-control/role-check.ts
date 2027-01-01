import { Injectable } from '@nestjs/common';
import type { Prisma, UserRole, UserStatus } from '../../../../generated/prisma/client.ts';
import type { Caller } from '../auth/access-tokens.ts';
import { PrismaService } from '../database/prisma.service.ts';
import type { Tx } from '../database/transaction-runner.ts';
import { ForbiddenError, type ForbiddenReason } from './forbidden-error.ts';

declare const marker: unique symbol;
/** Proof that this user was an active admin inside this transaction. Only requireActiveAdmin creates it. */
export interface ActiveAdmin {
  readonly userId: string;
  readonly [marker]: true;
}

interface CurrentUser {
  role: UserRole;
  status: UserStatus;
  isolation: string;
}

/** Asks the database, because a token still says ADMIN for up to 15 minutes after the role is gone (ADR-022). */
@Injectable()
export class RoleCheck {
  constructor(private readonly prisma: PrismaService) {}

  /** Why this caller may not use an admin route, or undefined. */
  async refusalOf(caller: Caller): Promise<ForbiddenReason | undefined> {
    return refusal(caller, await read(this.prisma, caller.userId));
  }

  /**
   * Call this after the transaction has its locks: the admin may have been disabled while it waited. It takes no
   * lock itself. Its error rolls the transaction back; record the refusal after that, then pass the error on.
   */
  async requireActiveAdmin(tx: Tx, caller: Caller): Promise<ActiveAdmin> {
    const user = await read(tx, caller.userId);
    // At a stricter level this read would show the user as they were before the wait.
    if (user && user.isolation !== 'read committed') throw new Error('requireActiveAdmin needs READ COMMITTED');
    const reason = refusal(caller, user);
    if (reason) throw new ForbiddenError(reason);
    return { userId: caller.userId } as ActiveAdmin;
  }
}

async function read(database: Pick<Prisma.TransactionClient, '$queryRaw'>, userId: string): Promise<CurrentUser | undefined> {
  const [user] = await database.$queryRaw<CurrentUser[]>`
    SELECT role::text, status::text, current_setting('transaction_isolation') AS isolation
    FROM users WHERE id = ${userId}::uuid`;
  return user;
}

function refusal(caller: Caller, user: CurrentUser | undefined): ForbiddenReason | undefined {
  // A token from before admin:grant still says CUSTOMER. It may be stolen, so the new role does not apply to it.
  if (caller.role !== 'ADMIN') return 'WRONG_ROLE';
  if (user?.role !== 'ADMIN') return 'NOT_AN_ADMIN';
  return user.status === 'ACTIVE' ? undefined : 'USER_DISABLED';
}
