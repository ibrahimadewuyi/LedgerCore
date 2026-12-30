import { ApiError } from '../errors/api-error.ts';

export class ValidationError extends ApiError {
  constructor(message: string) {
    super(400, 'VALIDATION_FAILED', message);
  }
}

export class EmailTakenError extends ApiError {
  constructor() {
    super(409, 'EMAIL_TAKEN', 'This email already has an account.');
  }
}

/** The same for an unknown email, a wrong password and a disabled user (ADR-023). */
export class InvalidCredentialsError extends ApiError {
  constructor() {
    super(401, 'INVALID_CREDENTIALS', 'The email or password is wrong.');
  }
}

export class InvalidRefreshTokenError extends ApiError {
  constructor() {
    super(401, 'INVALID_REFRESH_TOKEN', 'Log in again.');
  }
}

export class RefreshAlreadyUsedError extends ApiError {
  constructor() {
    super(409, 'REFRESH_ALREADY_USED', 'This refresh token was just used. Try again with the current cookie.');
  }
}

export class TooManyPasswordChecksError extends ApiError {
  constructor() {
    super(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable.');
  }
}
