import { constraintOf, isDatabaseError, sqlstateOf } from '../database/database-error.ts';

export interface ErrorDescription {
  type: string;
  message?: string;
  code?: string;
  sqlstate?: string;
  constraint?: string;
  stack?: string[];
  cause?: ErrorDescription;
}

/** The stack without its first lines, which repeat the message. */
export function stackFrames(stack: string | undefined): string[] {
  return (stack ?? '').split('\n').filter((line) => /^\s+at /.test(line)).map((line) => line.trim());
}

/**
 * The only way an error reaches the log. It copies named fields and never the error itself: a database
 * error carries `detail`, and Prisma repeats a query's arguments in its message.
 */
export function describeError(error: unknown): ErrorDescription {
  if (!(error instanceof Error)) return { type: typeof error };
  const { code } = error as { code?: unknown };
  return {
    type: error.name,
    ...(!isDatabaseError(error) && { message: error.message }),
    ...(typeof code === 'string' && { code }),
    ...optional('sqlstate', sqlstateOf(error)),
    ...optional('constraint', constraintOf(error)),
    stack: stackFrames(error.stack),
    // A driver's cause is a plain object that holds `detail`, so only a real error is followed.
    ...(error.cause instanceof Error && { cause: describeError(error.cause) }),
  };
}

const optional = (name: string, value: string | undefined) => (value === undefined ? {} : { [name]: value });
