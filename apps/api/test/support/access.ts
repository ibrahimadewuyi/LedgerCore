// A test-only feature with one route for each audience. It uses the parts as later phases will.
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post } from '@nestjs/common';
import { AccountAccess } from '../../src/access-control/account-access.ts';
import { ForbiddenError } from '../../src/access-control/forbidden-error.ts';
import { type ActiveAdmin, RoleCheck } from '../../src/access-control/role-check.ts';
import { AdminOnly, CustomerOnly } from '../../src/access-control/route-audience.ts';
import { AuditService } from '../../src/audit/audit.service.ts';
import { CurrentCaller } from '../../src/auth/access-token.guard.ts';
import type { Caller } from '../../src/auth/access-tokens.ts';
import { type Tx, TransactionRunner } from '../../src/database/transaction-runner.ts';

@Injectable()
export class FreezeService {
  /** Runs first in the transaction. */
  atStart: (tx: Tx) => Promise<unknown> = () => Promise.resolve();

  constructor(
    private readonly transactions: TransactionRunner, private readonly audit: AuditService, private readonly roles: RoleCheck,
  ) {}

  async freeze(caller: Caller, id: string): Promise<void> {
    const event = { actorType: 'USER', actorId: caller.userId, action: 'account.freeze', resourceType: 'account', resourceId: id } as const;
    try {
      await this.transactions.run(async (tx) => {
        await this.atStart(tx);
        await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${id}::uuid FOR UPDATE`;
        const admin = await this.roles.requireActiveAdmin(tx, caller);
        await this.write(tx, admin, id);
        await this.audit.recordSuccess(tx, event);
      });
    } catch (error) {
      if (error instanceof ForbiddenError) await this.audit.recordRefusal({ ...event, outcome: 'DENIED', metadata: { reason: error.reason } });
      throw error;
    }
  }

  private async write(tx: Tx, _admin: ActiveAdmin, id: string): Promise<void> {
    await tx.account.update({ where: { id }, data: { status: 'FROZEN' }, select: { id: true } });
  }
}

@Controller('access')
export class AccessController {
  constructor(private readonly accounts: AccountAccess, private readonly service: FreezeService) {}

  @CustomerOnly()
  @Get('customer')
  read() {
    return { ok: true };
  }

  @CustomerOnly()
  @Post('customer')
  @HttpCode(200)
  write() {
    return { ok: true };
  }

  @CustomerOnly()
  @Delete('customer')
  remove() {
    return { ok: true };
  }

  @CustomerOnly()
  @Get('accounts/:id')
  account(@CurrentCaller() caller: Caller, @Param('id') id: string) {
    return this.accounts.requireOwned(caller, id);
  }

  @AdminOnly()
  @Get('admin')
  adminRead() {
    return { ok: true };
  }

  @AdminOnly()
  @Post('admin/accounts/:id/freeze')
  @HttpCode(200)
  async freeze(@CurrentCaller() caller: Caller, @Param('id') id: string) {
    await this.service.freeze(caller, id);
    return { ok: true };
  }
}

/** For startApi. */
export const ACCESS = { controllers: [AccessController], providers: [FreezeService] };
