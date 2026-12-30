import { Injectable } from '@nestjs/common';
import type { ClientBase } from 'pg';

/** The session would not have the protection the grants and triggers give. */
export class ConnectionMisconfiguredError extends Error {
  override name = 'ConnectionMisconfiguredError';
}

const EXPECTED = {
  session_user: 'ledgercore_api',
  current_user: 'ledgercore_api', // differs from session_user when a `role` setting is stored
  session_replication_role: 'origin', // anything else switches off foreign keys
} as const;

export const CHECK_TIMEOUT_MS = 2_000;

/** Stored settings are read at login, so connections in one pool can differ: each new one is checked. */
@Injectable()
export class ConnectionCheck {
  async verify(connection: ClientBase): Promise<void> {
    const query = {
      text: `SELECT session_user::text, current_user::text,
                    current_setting('session_replication_role') AS session_replication_role`,
      query_timeout: CHECK_TIMEOUT_MS,
    };
    const { rows } = await connection.query<Record<keyof typeof EXPECTED, string>>(query);
    const problems = (Object.keys(EXPECTED) as (keyof typeof EXPECTED)[])
      .filter((name) => rows[0][name] !== EXPECTED[name])
      .map((name) => `${name} is ${rows[0][name]}, expected ${EXPECTED[name]}`);
    if (problems.length > 0) throw new ConnectionMisconfiguredError(problems.join('; '));
  }
}
