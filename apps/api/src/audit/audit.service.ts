import { Inject, Injectable } from '@nestjs/common';
import type { ActorType, Prisma } from '../../../../generated/prisma/client.ts';
import { type Tx, TransactionRunner } from '../database/transaction-runner.ts';
import { describeError } from '../logging/describe-error.ts';
import type { Logger } from '../logging/logger.ts';
import { currentIpAddress, currentRequestId } from '../request-context.ts';
import { LOGGER } from '../tokens.ts';

/** The request id and the caller's IP address are added here. Never put a secret in `metadata`: the row cannot be changed later. */
export interface AuditEvent {
  actorType: ActorType;
  actorId?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  metadata?: Prisma.InputJsonObject;
}

export interface RefusalEvent extends AuditEvent {
  /** DENIED: refused by a rule. FAILURE: attempted, and failed. */
  outcome: 'DENIED' | 'FAILURE';
}

/** See ADR-018. Two methods, so that a SUCCESS cannot be written outside the transaction it describes. */
@Injectable()
export class AuditService {
  constructor(
    private readonly transactions: TransactionRunner,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /** Commits or rolls back together with the work it describes. */
  async recordSuccess(tx: Tx, event: AuditEvent): Promise<void> {
    await insert(tx, { ...event, outcome: 'SUCCESS' });
  }

  /**
   * Call this after the rollback. If the insert fails, the event goes to the log and the caller continues,
   * because the refusal itself is still correct.
   */
  async recordRefusal(event: RefusalEvent): Promise<void> {
    this.transactions.assertNoneOpen('AuditService.recordRefusal'); // outside try: this is a bug in the caller
    try {
      await this.transactions.run((tx) => insert(tx, event));
    } catch (error) {
      this.logger.error(
        { auditEvent: event, ipAddress: currentIpAddress(), error: describeError(error) }, 'refusal could not be written to audit_logs',
      );
    }
  }
}

async function insert(tx: Tx, event: AuditEvent & { outcome: 'SUCCESS' | 'DENIED' | 'FAILURE' }): Promise<void> {
  // Named one by one, so an unexpected property of the event cannot become a column.
  const { actorType, actorId, action, resourceType, resourceId, outcome, metadata } = event;
  await tx.auditLog.create({
    data: {
      actorType, actorId, action, resourceType, resourceId, outcome, metadata, ipAddress: currentIpAddress(), requestId: currentRequestId(),
    },
    select: { id: true },
  });
}
