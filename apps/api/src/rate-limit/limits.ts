export const WINDOW_MS = 60_000;

export interface Limit {
  /** Part of the Redis key, and the name in the log. */
  name: string;
  perMinute: number;
  /** With 'Redis only', every attempt is allowed while Redis is down or late. */
  countedIn: 'memory and Redis' | 'Redis only';
}

/** OD-12 (ADR-025). Starting values from arithmetic, not measurements. */
export const LIMITS = {
  loginByAddress: { name: 'login-address', perMinute: 60, countedIn: 'memory and Redis' },
  loginByAddressAndEmail: { name: 'login-address-email', perMinute: 5, countedIn: 'memory and Redis' },
  loginByEmail: { name: 'login-email', perMinute: 30, countedIn: 'memory and Redis' },
  registrationByAddress: { name: 'registration-address', perMinute: 10, countedIn: 'memory and Redis' },
  refreshByUser: { name: 'refresh-user', perMinute: 30, countedIn: 'memory and Redis' },
  readByUser: { name: 'read-user', perMinute: 300, countedIn: 'Redis only' },
  otherByUser: { name: 'other-user', perMinute: 30, countedIn: 'memory and Redis' },
} as const satisfies Record<string, Limit>;
