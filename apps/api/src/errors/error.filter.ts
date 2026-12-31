import { STATUS_CODES, type ServerResponse } from 'node:http';
import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Inject } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { describeError } from '../logging/describe-error.ts';
import type { Logger } from '../logging/logger.ts';
import { LOGGER } from '../tokens.ts';
import { ApiError } from './api-error.ts';
import { DatabaseErrorMapper, type ErrorResponse } from './database-error-mapper.ts';

/** Turns every error into { code, message, requestId }. The reason for a 5xx goes only to the log. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  constructor(
    private readonly host: HttpAdapterHost,
    private readonly mapper: DatabaseErrorMapper,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  catch(error: unknown, context: ArgumentsHost): void {
    const response = context.switchToHttp().getResponse<ServerResponse>();
    const { status, code, message } = httpResponse(error) ?? this.mapper.toResponse(error);
    if (status >= 500) this.logger.error({ status, code, error: describeError(error) }, 'request failed');
    if (response.headersSent) {
      response.destroy(); // too late for an error body; do not pass a partial one off as complete
      return;
    }
    if (error instanceof ApiError && error.retryAfterSeconds !== undefined) {
      response.setHeader('Retry-After', String(error.retryAfterSeconds));
    }
    this.host.httpAdapter.reply(response, { code, message, requestId: response.getHeader('X-Request-Id') }, status);
  }
}

/** Errors that already have an HTTP status, such as an unknown route or a malformed body, keep it. */
function httpResponse(error: unknown): ErrorResponse | undefined {
  if (error instanceof ApiError) return { status: error.status, code: error.code, message: error.message };
  const status = error instanceof HttpException ? error.getStatus() : bodyParserStatus(error);
  if (status === undefined) return undefined;
  // Not the exception's own message, which can repeat what the caller sent.
  return { status, code: HttpStatus[status] ?? 'HTTP_ERROR', message: `${STATUS_CODES[status] ?? 'Error'}.` };
}

/** NestJS passes some body parser errors on unchanged, such as a body that is too large. */
function bodyParserStatus(error: unknown): number | undefined {
  const { statusCode } = (error ?? {}) as { statusCode?: unknown };
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 ? statusCode : undefined;
}
