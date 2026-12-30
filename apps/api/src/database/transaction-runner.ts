import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../../generated/prisma/client.ts';
import { CONNECTION_TIMEOUT_MS } from './checked-pool.ts';
import { CommitOutcomeUnknownError, isConnectionError } from './database-error.ts';
import { PrismaService } from './prisma.service.ts';

declare const marker: unique symbol;
/**
 * A client inside an open transaction. Prisma accepts the ordinary client as a TransactionClient; the
 * marker, which only this file can give, makes the compiler refuse it.
 */
export type Tx = Prisma.TransactionClient & { readonly [marker]: true };

export interface TransactionOptions {
  /** Without it, the database's default applies. Only for a transaction that is wrong at any other level. */
  isolationLevel?: 'ReadCommitted';
}

/** The only place that opens a transaction. Phase 6 decides the default isolation level and adds retries here. */
@Injectable()
export class TransactionRunner {
  private readonly current = new AsyncLocalStorage<{ open: boolean }>();

  constructor(private readonly prisma: PrismaService) {}

  async run<T>(work: (tx: Tx) => Promise<T>, { isolationLevel }: TransactionOptions = {}): Promise<T> {
    this.assertNoneOpen('TransactionRunner.run');
    const transaction = { open: true };
    let committing = false;
    try {
      return await this.current.run(transaction, () =>
        this.prisma.$transaction(
          async (tx) => {
            const result = await work(tx as Tx);
            committing = true;
            return result;
          },
          // Longer than the pool's own limit. If Prisma gave up first, the connection error would be lost.
          { maxWait: CONNECTION_TIMEOUT_MS + 1_000, isolationLevel },
        ),
      );
    } catch (error) {
      if (committing && isConnectionError(error)) throw new CommitOutcomeUnknownError(error);
      throw error;
    } finally {
      transaction.open = false;
    }
  }

  /** A second connection inside a transaction could exhaust the pool while requests wait for each other. */
  assertNoneOpen(operation: string): void {
    if (this.current.getStore()?.open) throw new Error(`${operation} was called inside an open transaction`);
  }
}
