// A test-only feature with one route for each audience. It uses the parts as later phases will.
import { Controller, Delete, Get, HttpCode, Injectable, Param, Post } from '@nestjs/common';
import { AccountAccess } from '../../src/access-control/account-access.ts';
import { AdminWrites } from '../../src/access-control/admin-writes.ts';
import type { ActiveAdmin } from '../../src/access-control/role-check.ts';
import { AdminOnly, CustomerOnly } from '../../src/access-control/route-audience.ts';
import { CurrentCaller } from '../../src/auth/access-token.guard.ts';
import type { Caller } from '../../src/auth/access-tokens.ts';
import type { Tx } from '../../src/database/transaction-runner.ts';

@Injectable()
export class FreezeService {
  /** Runs first in the transaction. */
  atStart: (tx: Tx) => Promise<unknown> = () => Promise.resolve();

  constructor(private readonly adminWrites: AdminWrites) {}

  freeze(caller: Caller, id: string): Promise<void> {
    const event = { action: 'account.freeze', resourceType: 'account', resourceId: id, adminReason: 'a test' };
    return this.adminWrites.run(caller, event, {
      lock: async (tx) => {
        await this.atStart(tx);
        await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
      },
      write: async (tx, admin) => {
        await this.write(tx, admin, id);
        return { changed: true, result: undefined };
      },
    });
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
