import type { ServerResponse } from 'node:http';
import { Body, Controller, Get, Param, Post, Res } from '@nestjs/common';
import { CustomerOnly } from '../access-control/route-audience.ts';
import { CurrentCaller } from '../auth/access-token.guard.ts';
import type { Caller } from '../auth/access-tokens.ts';
import { parseAccountId, parseCurrency } from './account-requests.ts';
import type { AccountView } from './account-view.ts';
import { AccountsService } from './accounts.service.ts';

@Controller('accounts')
export class AccountsController {
  constructor(private readonly accounts: AccountsService) {}

  @CustomerOnly()
  @Post()
  async open(
    @CurrentCaller() caller: Caller, @Body() body: unknown, @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<AccountView> {
    const { created, account } = await this.accounts.open(caller, parseCurrency(body));
    response.statusCode = created ? 201 : 200;
    return account;
  }

  @CustomerOnly()
  @Get()
  list(@CurrentCaller() caller: Caller): Promise<AccountView[]> {
    return this.accounts.list(caller);
  }

  @CustomerOnly()
  @Get(':id')
  get(@CurrentCaller() caller: Caller, @Param('id') id: string): Promise<AccountView> {
    return this.accounts.get(caller, parseAccountId(id));
  }
}
