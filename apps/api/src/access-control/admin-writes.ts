import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.ts';
import type { Caller } from '../auth/access-tokens.ts';
import { type Tx, TransactionRunner } from '../database/transaction-runner.ts';
import { ApiError } from '../errors/api-error.ts';
import { DatabaseErrorMapper } from '../errors/database-error-mapper.ts';
import { ForbiddenError } from './forbidden-error.ts';
import { type ActiveAdmin, RoleCheck } from './role-check.ts';

export interface AdminEvent {
  action: string;
  resourceType: string;
  resourceId?: string;
  /** Why the admin does this. Audit rows cannot be deleted, so it must not contain personal data. */
  adminReason: string;
}

export interface AdminSteps<Locked, Result> {
  /** Takes every lock the write needs, and decides nothing: the admin is not checked yet. */
  lock: (tx: Tx) => Promise<Locked>;
  /** Refuses by throwing an ApiError. */
  write: (tx: Tx, admin: ActiveAdmin, locked: Locked) => Promise<{ changed: boolean; result: Result }>;
}

/** The only way to write for an admin: no service can check too early or forget an audit row (ADR-030). */
@Injectable()
export class AdminWrites {
  constructor(
    private readonly transactions: TransactionRunner,
    private readonly roles: RoleCheck,
    private readonly audit: AuditService,
    private readonly mapper: DatabaseErrorMapper,
  ) {}

  async run<Locked, Result>(caller: Caller, event: AdminEvent, { lock, write }: AdminSteps<Locked, Result>): Promise<Result> {
    const { action, resourceType, resourceId, adminReason } = event;
    const row = { actorType: 'USER', actorId: caller.userId, action, resourceType, resourceId } as const;
    try {
      return await this.transactions.run(async (tx) => {
        const locked = await lock(tx);
        const admin = await this.roles.requireActiveAdmin(tx, caller); // after the wait, or it could be out of date
        const { changed, result } = await write(tx, admin, locked);
        await this.audit.recordSuccess(tx, { ...row, metadata: { adminReason, changed } });
        return result;
      }, { isolationLevel: 'ReadCommitted' });
    } catch (error) {
      const reason = this.refusalOf(error);
      if (reason) await this.audit.recordRefusal({ ...row, outcome: 'DENIED', metadata: { adminReason, reason } });
      throw error;
    }
  }

  /** The code for why the write was refused, or undefined for any other error, which the error filter logs. */
  private refusalOf(error: unknown): string | undefined {
    if (error instanceof ForbiddenError) return error.reason; // says more than FORBIDDEN
    if (error instanceof ApiError) return error.status < 500 ? error.code : undefined;
    return this.mapper.refusalOf(error)?.code;
  }
}
