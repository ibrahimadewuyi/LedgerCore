import { ApiError } from '../errors/api-error.ts';

export type ForbiddenReason = 'WRONG_ROLE' | 'NOT_AN_ADMIN' | 'NOT_A_CUSTOMER' | 'USER_DISABLED' | 'ROUTE_NOT_MARKED';

/** The reason is for the audit row. The caller sees only the 403. */
export class ForbiddenError extends ApiError {
  constructor(readonly reason: ForbiddenReason) {
    super(403, 'FORBIDDEN', 'You may not do this.');
  }
}
