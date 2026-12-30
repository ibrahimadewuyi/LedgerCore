// Reads the errors that Prisma 7.10.1 and pg produce. Observed on PostgreSQL 18.7: an error inside a
// statement is a PrismaClientKnownRequestError that holds the driver's error in `meta`; an error at COMMIT
// is the driver's error itself; a lost connection can also be a plain Error from pg.

/** No connection could be obtained: unreachable, refused by PostgreSQL or by our check, or no free one. */
export class DatabaseUnavailableError extends Error {
  override name = 'DatabaseUnavailableError';
  constructor(cause: unknown) {
    super('could not get a database connection', { cause });
  }
}

/** The connection was lost during COMMIT, so the transaction may or may not be committed. */
export class CommitOutcomeUnknownError extends Error {
  override name = 'CommitOutcomeUnknownError';
  constructor(cause: unknown) {
    super('the connection was lost during COMMIT, so the outcome is unknown', { cause });
  }
}

interface DriverCause {
  kind?: string;
  originalCode?: string;
  originalMessage?: string;
}

function driverCause(error: unknown): DriverCause | undefined {
  if (!(error instanceof Error)) return undefined;
  const { meta } = error as { meta?: { driverAdapterError?: { cause?: DriverCause } } };
  if (meta?.driverAdapterError) return meta.driverAdapterError.cause;
  return error.name === 'DriverAdapterError' ? (error.cause as DriverCause) : undefined;
}

/** An error from Prisma or pg. Its text can hold a row's values, so it is never logged or returned. */
export function isDatabaseError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name.startsWith('Prisma') || error.name === 'DriverAdapterError' || 'severity' in error;
}

export function sqlstateOf(error: unknown): string | undefined {
  if (error instanceof Error && 'severity' in error) return (error as { code?: string }).code;
  return driverCause(error)?.originalCode;
}

/**
 * The constraint PostgreSQL quotes in its message. Prisma drops the separate field, so an error raised by a
 * trigger has none.
 */
export function constraintOf(error: unknown): string | undefined {
  const message = driverCause(error)?.originalMessage ?? (isDatabaseError(error) ? (error as Error).message : '');
  return /constraint "([A-Za-z0-9_]+)"/.exec(message)?.[1];
}

const LOST_KINDS = ['ConnectionClosed', 'DatabaseNotReachable', 'SocketTimeout'];
const LOST_SOCKET = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'];
const LOST_MESSAGE = /^(Connection terminated|Client has encountered a connection error)/;

export function isConnectionError(error: unknown): boolean {
  if (error instanceof DatabaseUnavailableError) return true;
  // Class 08 is a connection exception; 57P01 to 57P03 mean the server is stopping or starting.
  const sqlstate = sqlstateOf(error);
  if (sqlstate !== undefined) return /^(08...|57P0[123])$/.test(sqlstate);
  const kind = driverCause(error)?.kind;
  if (kind !== undefined) return LOST_KINDS.includes(kind);
  if (!(error instanceof Error)) return false;
  return LOST_MESSAGE.test(error.message) || LOST_SOCKET.includes(String((error as { code?: unknown }).code));
}
