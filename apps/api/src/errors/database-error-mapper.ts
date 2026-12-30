import { Injectable } from '@nestjs/common';
import { constraintOf, isConnectionError, sqlstateOf } from '../database/database-error.ts';

export interface ErrorResponse {
  status: number;
  code: string;
  message: string;
}

const INSUFFICIENT_FUNDS = { status: 422, code: 'INSUFFICIENT_FUNDS', message: 'The account does not have enough money.' };
const ACCOUNT_NOT_ACTIVE = { status: 422, code: 'ACCOUNT_NOT_ACTIVE', message: 'The account is frozen or closed.' };
const SERVICE_UNAVAILABLE = { status: 503, code: 'SERVICE_UNAVAILABLE', message: 'The service is temporarily unavailable.' };
const INTERNAL_ERROR = { status: 500, code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' };

/** See ADR-019. Only the refusals listed here are the customer's; any other database error is our bug. */
@Injectable()
export class DatabaseErrorMapper {
  /** The response for a business refusal, or undefined. Only a refusal is recorded as DENIED. */
  refusalOf(error: unknown): ErrorResponse | undefined {
    const sqlstate = sqlstateOf(error);
    // 23514 alone could also be an unbalanced posting, which is a bug.
    if (sqlstate === '23514' && constraintOf(error) === 'account_balances_non_negative_check') return INSUFFICIENT_FUNDS;
    if (sqlstate === 'LC001') return ACCOUNT_NOT_ACTIVE;
    return undefined;
  }

  toResponse(error: unknown): ErrorResponse {
    return this.refusalOf(error) ?? (isConnectionError(error) ? SERVICE_UNAVAILABLE : INTERNAL_ERROR);
  }
}
