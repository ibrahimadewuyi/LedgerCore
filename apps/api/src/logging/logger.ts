import type { LoggerService } from '@nestjs/common';
import { type DestinationStream, type Logger, pino } from 'pino';
import { currentRequestId } from '../request-context.ts';
import { describeError, stackFrames } from './describe-error.ts';

export type { Logger };

/** JSON lines on standard output, or on another destination in tests. */
export function createLogger(destination?: DestinationStream): Logger {
  const options = {
    base: null,
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label: string) => ({ level: label }) },
    mixin: () => ({ requestId: currentRequestId() }),
  };
  return destination ? pino(options, destination) : pino(options);
}

/** Sends NestJS's own messages to the same log, with the same rule about errors. */
export class NestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...rest: unknown[]) {
    this.write('info', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]) {
    this.write('warn', message, rest);
  }
  error(message: unknown, ...rest: unknown[]) {
    this.write('error', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]) {
    this.write('fatal', message, rest);
  }

  /** NestJS passes an optional stack, then the name of the class that is logging. */
  private write(level: 'info' | 'warn' | 'error' | 'fatal', message: unknown, rest: unknown[]) {
    const texts = rest.filter((value) => typeof value === 'string');
    const stack = texts.flatMap(stackFrames);
    const context = texts.at(-1);
    const fields = {
      ...(context !== undefined && !context.includes('\n') && { context }),
      ...(stack.length > 0 && { stack }),
    };
    if (typeof message === 'string') this.logger[level](fields, message);
    else this.logger[level]({ ...fields, error: describeError(message) }, 'NestJS reported an error');
  }
}
