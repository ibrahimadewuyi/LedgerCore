import { Injectable } from '@nestjs/common';
import type { AccountStatus } from '../../../../generated/prisma/client.ts';
import { AccountNotFoundError } from '../access-control/account-access.ts';
import { AdminWrites } from '../access-control/admin-writes.ts';
import type { ActiveAdmin } from '../access-control/role-check.ts';
import type { Caller } from '../auth/access-tokens.ts';
import type { Tx } from '../database/transaction-runner.ts';
import { AccountClosedError, AccountFrozenError, AccountHasMoneyError } from './account-errors.ts';

interface LockedAccount {
  id: string;
  accountNumber: string;
  status: AccountStatus;
}

/** What an admin sees. Not the balance: looking at a customer's money must be audited (phase 11). */
export interface ChangedAccount extends LockedAccount {
  changed: boolean;
}

/** What an admin does to any account. Repeating a change is not an error (ADR-030). */
@Injectable()
export class AccountStatusService {
  constructor(private readonly adminWrites: AdminWrites) {}

  freeze(caller: Caller, id: string, adminReason: string): Promise<ChangedAccount> {
    return this.change(caller, id, adminReason, 'account.freeze', 'FROZEN', refuseClosed);
  }

  unfreeze(caller: Caller, id: string, adminReason: string): Promise<ChangedAccount> {
    return this.change(caller, id, adminReason, 'account.unfreeze', 'ACTIVE', refuseClosed);
  }

  close(caller: Caller, id: string, adminReason: string): Promise<ChangedAccount> {
    return this.change(caller, id, adminReason, 'account.close', 'CLOSED', async (account, tx) => {
      if (account.status === 'FROZEN') throw new AccountFrozenError();
      // In its own statement: joined to the one that waited for the lock, it would be the balance from before the wait.
      const { balanceMinor } = await tx.accountBalance.findUniqueOrThrow({ where: { accountId: id }, select: { balanceMinor: true } });
      if (balanceMinor !== 0n) throw new AccountHasMoneyError();
    });
  }

  /** `refuse` is called only if the status would change. */
  private change(
    caller: Caller, id: string, adminReason: string, action: string, status: AccountStatus,
    refuse: (account: LockedAccount, tx: Tx) => void | Promise<void>,
  ): Promise<ChangedAccount> {
    return this.adminWrites.run(caller, { action, resourceType: 'account', resourceId: id, adminReason }, {
      lock: (tx) => lockAccount(tx, id),
      write: async (tx, admin, account) => {
        if (!account) throw new AccountNotFoundError();
        const changed = account.status !== status;
        if (changed) {
          await refuse(account, tx);
          await setStatus(tx, admin, id, status);
        }
        return { changed, result: { ...account, status, changed } };
      },
    });
  }
}

function refuseClosed({ status }: LockedAccount): void {
  if (status === 'CLOSED') throw new AccountClosedError();
}

/** Postings must take this lock too, from phase 6 (ADR-029). After a wait, PostgreSQL returns the row as it is now. */
async function lockAccount(tx: Tx, id: string): Promise<LockedAccount | undefined> {
  const [account] = await tx.$queryRaw<LockedAccount[]>`
    SELECT id, account_number AS "accountNumber", status::text FROM accounts WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
  return account;
}

async function setStatus(tx: Tx, _admin: ActiveAdmin, id: string, status: AccountStatus): Promise<void> {
  await tx.account.update({ where: { id }, data: { status }, select: { id: true } });
}
