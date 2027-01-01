// A test-only feature that uses the skeleton as later features will. It is not a design for transfers.
import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Injectable, Post } from '@nestjs/common';
import { Public } from '../../src/access-control/route-audience.ts';
import { AuditService } from '../../src/audit/audit.service.ts';
import { PrismaService } from '../../src/database/prisma.service.ts';
import { type Tx, TransactionRunner } from '../../src/database/transaction-runner.ts';
import { DatabaseErrorMapper } from '../../src/errors/database-error-mapper.ts';

export interface TransferRequest {
  source: string;
  destination: string;
  user: string;
  amount: number;
  /** Differs from the amount to make an unbalanced posting, which only COMMIT refuses. */
  credit?: number;
}

@Injectable()
export class ProbeService {
  /** Runs inside the transaction, before the posting. */
  beforePosting: (tx: Tx) => Promise<unknown> = () => Promise.resolve();

  constructor(
    readonly transactions: TransactionRunner,
    readonly audit: AuditService,
    readonly prisma: PrismaService,
    private readonly mapper: DatabaseErrorMapper,
  ) {}

  async transfer(request: TransferRequest): Promise<{ id: string }> {
    const event = { actorType: 'USER', actorId: request.user, action: 'transfer.create', resourceType: 'transfer' } as const;
    try {
      return await this.transactions.run(async (tx) => {
        await this.beforePosting(tx);
        const id = await this.post(tx, request);
        await this.audit.recordSuccess(tx, { ...event, resourceId: id });
        return { id };
      });
    } catch (error) {
      const refusal = this.mapper.refusalOf(error);
      if (refusal) await this.audit.recordRefusal({ ...event, outcome: 'DENIED', metadata: { reason: refusal.code } });
      throw error;
    }
  }

  countUsers(): Promise<number> {
    return this.prisma.user.count();
  }

  private async post(tx: Tx, { source, destination, user, amount, credit = amount }: TransferRequest): Promise<string> {
    const posting = await tx.ledgerTransaction.create({ data: { type: 'TRANSFER', currency: 'NGN', entryCount: 2 } });
    const lines = [
      { accountId: source, direction: 'DEBIT', amountMinor: BigInt(amount) },
      { accountId: destination, direction: 'CREDIT', amountMinor: BigInt(credit) },
    ] as const;
    for (const [i, { accountId, direction, amountMinor }] of lines.entries()) {
      const { id } = await tx.ledgerAccount.findFirstOrThrow({ where: { accountId } });
      await tx.ledgerEntry.create({
        data: { ledgerTransactionId: posting.id, ledgerAccountId: id, entryNo: i + 1, direction, amountMinor, currency: 'NGN' },
      });
    }
    const transfer = await tx.transfer.create({
      data: {
        reference: `TRF-${randomUUID()}`, sourceAccountId: source, destinationAccountId: destination, currency: 'NGN',
        amountMinor: BigInt(amount), ledgerTransactionId: posting.id, initiatedByUserId: user,
      },
    });
    return transfer.id;
  }
}

@Controller('probe')
export class ProbeController {
  constructor(private readonly probe: ProbeService) {}

  @Public()
  @Post('transfers')
  transfer(@Body() request: TransferRequest) {
    return this.probe.transfer(request);
  }

  /** Passes the body on without validation, so a test can break any rule of the table. */
  @Public()
  @Post('users')
  async user(@Body() data: { email: string; passwordHash: string }) {
    return { id: (await this.probe.prisma.user.create({ data })).id };
  }

  @Public()
  @Get('read')
  async read() {
    return { users: await this.probe.countUsers() };
  }
}

export const PROBE = { controllers: [ProbeController], providers: [ProbeService] };
