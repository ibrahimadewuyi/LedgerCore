import { Module } from '@nestjs/common';
import { AccessControlModule } from '../access-control/access-control.module.ts';
import { AuditModule } from '../audit/audit.module.ts';
import { DatabaseModule } from '../database/database.module.ts';
import { AccountNumbers } from './account-numbers.ts';
import { AccountStatusService } from './account-status.service.ts';
import { AccountsController } from './accounts.controller.ts';
import { AccountsService } from './accounts.service.ts';
import { AdminAccountsController } from './admin-accounts.controller.ts';

@Module({
  imports: [DatabaseModule, AuditModule, AccessControlModule],
  controllers: [AccountsController, AdminAccountsController],
  providers: [AccountsService, AccountStatusService, AccountNumbers],
})
export class AccountsModule {}
