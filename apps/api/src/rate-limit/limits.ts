export const WINDOW_MS = 60_000;

export interface Limit {
  /** Part of the Redis key, and the name in the log. */
  name: string;
  perMinute: number;
  withoutRedis: 'count in memory' | 'allow';
}

/** OD-12 (ADR-025). Starting values from arithmetic, not measurements. */
export const LIMITS = {
  loginByAddress: { name: 'login-address', perMinute: 60, withoutRedis: 'count in memory' },
  loginByAddressAndEmail: { name: 'login-address-email', perMinute: 5, withoutRedis: 'count in memory' },
  loginByEmail: { name: 'login-email', perMinute: 30, withoutRedis: 'count in memory' },
  registrationByAddress: { name: 'registration-address', perMinute: 10, withoutRedis: 'count in memory' },
  refreshByUser: { name: 'refresh-user', perMinute: 30, withoutRedis: 'count in memory' },
  readByUser: { name: 'read-user', perMinute: 300, withoutRedis: 'allow' },
  otherByUser: { name: 'other-user', perMinute: 30, withoutRedis: 'count in memory' },
} as const satisfies Record<string, Limit>;
