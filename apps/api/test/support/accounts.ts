// Calls the account routes as a customer or an admin, and reads what they left in the database.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { createUser } from '../../../../db/test/support/ledger.ts';
import { AccessTokens, type Caller } from '../../src/auth/access-tokens.ts';
import type { Reply, RunningApi } from './api.ts';

export type Action = 'freeze' | 'unfreeze' | 'close';
export const ACTIONS: Action[] = ['freeze', 'unfreeze', 'close'];
export const REASON = 'asked by compliance';

export class AccountsClient {
  constructor(private readonly api: RunningApi, private readonly admin: Client) {}

  async newCustomer(): Promise<Caller> {
    return { userId: await createUser(this.admin), role: 'CUSTOMER' };
  }

  async newAdmin(): Promise<Caller> {
    const userId = await createUser(this.admin);
    await this.admin.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [userId]);
    return { userId, role: 'ADMIN' };
  }

  open = (caller: Caller, currency: unknown = 'NGN') => this.call(caller, 'POST', '/accounts', { currency });
  list = (caller: Caller) => this.call(caller, 'GET', '/accounts');
  get = (caller: Caller, id: string) => this.call(caller, 'GET', `/accounts/${id}`);
  change = (caller: Caller, action: Action, id: string, body: unknown = { reason: REASON }) =>
    this.call(caller, 'POST', `/admin/accounts/${id}/${action}`, body);

  /** Opens an account, which must succeed, and returns its id. */
  async newAccount(caller: Caller, currency = 'NGN'): Promise<string> {
    const reply = await this.open(caller, currency);
    if (reply.status !== 201) throw new Error(`opening an account gave ${reply.status} ${reply.text}`);
    return reply.body.id as string;
  }

  /** The accounts of a user, oldest first. */
  async accountsOf({ userId }: Caller): Promise<{ id: string; status: string; currency: string }[]> {
    const { rows } = await this.admin.query<{ id: string; status: string; currency: string }>(
      'SELECT id, status, currency FROM accounts WHERE user_id = $1 ORDER BY created_at', [userId],
    );
    return rows;
  }

  async statusOf(id: string): Promise<string> {
    return (await this.admin.query<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [id])).rows[0].status;
  }

  /** The audit rows of one request. */
  async auditOf(reply: Reply): Promise<Record<string, unknown>[]> {
    const { rows } = await this.admin.query<Record<string, unknown>>(
      `SELECT actor_type, actor_id, action, resource_type, resource_id, outcome, metadata, host(ip_address) AS ip
       FROM audit_logs WHERE request_id = $1`, [reply.requestId],
    );
    return rows;
  }

  private async call(caller: Caller, method: string, path: string, body?: unknown): Promise<Reply> {
    const token = await this.api.app.get(AccessTokens, { strict: false }).sign(caller);
    return this.api.request(path, { method, body, requestId: randomUUID(), headers: { Authorization: `Bearer ${token}` } });
  }
}

/** One audit row of the account routes, as auditOf returns it. */
export const auditRow = (caller: Caller, action: string, resource_id: string | null, outcome: string, metadata: object) => ({
  actor_type: 'USER', actor_id: caller.userId, action, resource_type: 'account', resource_id, outcome, metadata, ip: '127.0.0.1',
});
