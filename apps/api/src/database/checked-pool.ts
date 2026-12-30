import { Pool, type PoolClient } from 'pg';
import type { Logger } from '../logging/logger.ts';
import { describeError } from '../logging/describe-error.ts';
import { type ConnectionCheck, ConnectionMisconfiguredError } from './connection-check.ts';
import { DatabaseUnavailableError } from './database-error.ts';

export const POOL_SIZE = 10;
export const CONNECTION_TIMEOUT_MS = 2_000;

type Callback = (error: Error | undefined, client: PoolClient | undefined, done: (release?: unknown) => void) => void;

/** A pool that refuses a connection that fails the check, before any query uses it. */
export class CheckedPool extends Pool {
  constructor(connectionString: string, check: ConnectionCheck, logger: Logger) {
    super({
      connectionString,
      max: POOL_SIZE,
      connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
      verify: (client, callback) => {
        check.verify(client).then(
          () => callback(),
          (error: Error) => {
            if (error instanceof ConnectionMisconfiguredError) {
              logger.error({ error: describeError(error) }, 'database connection refused');
            }
            callback(error);
          },
        );
      },
    });
    // The pool removes its own listener while a connection is in use. Without one, losing a connection at
    // that moment would end the process.
    this.on('connect', (client) => {
      client.on('error', (error) => logger.warn({ error: describeError(error) }, 'database connection lost'));
    });
    this.on('error', () => undefined); // an idle connection was lost: logged above
  }

  /** Marks every failure to get a connection, so it is recognised without reading messages. */
  override connect(): Promise<PoolClient>;
  override connect(callback: Callback): void;
  override connect(callback?: Callback): Promise<PoolClient> | void {
    if (!callback) {
      return super.connect().catch((error: unknown) => {
        throw new DatabaseUnavailableError(error);
      });
    }
    super.connect((error, client, done) => callback(error && new DatabaseUnavailableError(error), client, done));
  }
}
