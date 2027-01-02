import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { AdminOnly } from '../access-control/route-audience.ts';
import { CurrentCaller } from '../auth/access-token.guard.ts';
import type { Caller } from '../auth/access-tokens.ts';
import { parseAccountId, parseReason } from './account-requests.ts';
import { AccountStatusService, type ChangedAccount } from './account-status.service.ts';

@Controller('admin/accounts')
export class AdminAccountsController {
  constructor(private readonly statuses: AccountStatusService) {}

  @AdminOnly()
  @Post(':id/freeze')
  @HttpCode(200)
  freeze(@CurrentCaller() caller: Caller, @Param('id') id: string, @Body() body: unknown): Promise<ChangedAccount> {
    return this.statuses.freeze(caller, parseAccountId(id), parseReason(body));
  }

  @AdminOnly()
  @Post(':id/unfreeze')
  @HttpCode(200)
  unfreeze(@CurrentCaller() caller: Caller, @Param('id') id: string, @Body() body: unknown): Promise<ChangedAccount> {
    return this.statuses.unfreeze(caller, parseAccountId(id), parseReason(body));
  }

  @AdminOnly()
  @Post(':id/close')
  @HttpCode(200)
  close(@CurrentCaller() caller: Caller, @Param('id') id: string, @Body() body: unknown): Promise<ChangedAccount> {
    return this.statuses.close(caller, parseAccountId(id), parseReason(body));
  }
}
