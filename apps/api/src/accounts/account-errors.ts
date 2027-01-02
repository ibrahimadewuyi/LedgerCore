import { ApiError } from '../errors/api-error.ts';

export class CurrencyNotSupportedError extends ApiError {
  constructor() {
    super(422, 'CURRENCY_NOT_SUPPORTED', 'This currency is not supported.');
  }
}

export class AccountClosedError extends ApiError {
  constructor() {
    super(422, 'ACCOUNT_CLOSED', 'The account is closed, and closing is permanent.');
  }
}

export class AccountFrozenError extends ApiError {
  constructor() {
    super(422, 'ACCOUNT_FROZEN', 'The account is frozen. Unfreeze it first.');
  }
}

export class AccountHasMoneyError extends ApiError {
  constructor() {
    super(422, 'ACCOUNT_HAS_MONEY', 'The account still has money in it.');
  }
}
