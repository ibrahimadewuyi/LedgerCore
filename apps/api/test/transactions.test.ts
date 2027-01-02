// S1 to S5, S7, S8 and a connection lost at the wrong moment. Refusals come from the real database rules.
import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import {
  balanceOf, createUser, createWorld, inTransaction, openAccount, PASSWORD_HASH, transfer, type World,
} from '../../../db/test/support/ledger.ts';
import { POOL_SIZE } from '../src/database/checked-pool.ts';
import { eventually, type RunningApi, startApi } from './support/api.ts';
import { PROBE, ProbeService, type TransferRequest } from './support/probe.ts';

describeWithDatabase('transactions, audit rows and error responses', (db) => {
  let admin: Client;
  let api: RunningApi;
  let probe: ProbeService;
  let w: World;

  beforeAll(async () => {
    admin = await db.connect();
    w = await createWorld(await db.connect('ledgercore_api'));
    api = await startApi(db.server.url('ledgercore_api', db.name), PROBE);
    probe = api.app.get(ProbeService);
  });
  afterEach(() => {
    probe.beforePosting = () => Promise.resolve();
  });
  afterAll(() => api.close());

  const send = (change: Partial<TransferRequest>, requestId: string = randomUUID()) =>
    api.request('/probe/transfers', { body: { source: w.a, destination: w.b, user: w.user, amount: 500, ...change }, requestId });
  const overdraft = () => ({ source: w.empty, destination: w.a });
  const auditOf = async (requestId: string) =>
    (await admin.query<{ outcome: string }>(
      'SELECT outcome, action, actor_id, resource_id, metadata FROM audit_logs WHERE request_id = $1', [requestId],
    )).rows;
  const countOf = async (table: string) =>
    (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;

  test('a success commits the money and one SUCCESS row with the request id', async () => {
    const before = await balanceOf(admin, w.a);
    const reply = await send({}, 'accepted-1');
    expect(reply).toMatchObject({ status: 201, requestId: 'accepted-1' });
    expect(await balanceOf(admin, w.a)).toBe(before - 500n);
    expect(await auditOf('accepted-1')).toEqual([
      { outcome: 'SUCCESS', action: 'transfer.create', actor_id: w.user, resource_id: reply.body.id, metadata: {} },
    ]);
  });

  test('S1: a posting that fails at COMMIT leaves no money and no SUCCESS row, and keeps no connection', async () => {
    const before = [await balanceOf(admin, w.a), await countOf('ledger_transactions'), await countOf('audit_logs')];
    // More failures than the pool has connections: a leaked one would make the last of these time out.
    for (let i = 0; i <= POOL_SIZE; i++) expect((await send({ credit: 400 })).status).toBe(500);
    expect([await balanceOf(admin, w.a), await countOf('ledger_transactions'), await countOf('audit_logs')]).toEqual(before);
  });

  test('S2: a refusal leaves no money and one DENIED row with the request id', async () => {
    const before = [await balanceOf(admin, w.a), await countOf('ledger_transactions')];
    expect((await send(overdraft(), 'refused-1')).status).toBe(422);
    expect([await balanceOf(admin, w.a), await countOf('ledger_transactions')]).toEqual(before);
    expect(await auditOf('refused-1')).toEqual([
      { outcome: 'DENIED', action: 'transfer.create', actor_id: w.user, resource_id: null, metadata: { reason: 'INSUFFICIENT_FUNDS' } },
    ]);
  });

  test('S3: when the audit insert fails, the client gets the same 422 and the full event is logged', async () => {
    const usual = await send(overdraft(), 'same');
    const { rows } = await admin.query<{ columns: string }>(
      `SELECT string_agg(attname, ', ') AS columns FROM pg_attribute
       WHERE attrelid = 'audit_logs'::regclass AND attnum > 0 AND has_column_privilege('ledgercore_api', attrelid, attnum, 'INSERT')`,
    );
    await admin.query('REVOKE INSERT ON audit_logs FROM ledgercore_api');
    try {
      const reply = await send(overdraft(), 'same');
      expect([reply.status, reply.text]).toEqual([422, usual.text]);
    } finally {
      await admin.query(`GRANT INSERT (${rows[0].columns}) ON audit_logs TO ledgercore_api`);
    }
    expect(await auditOf('same')).toHaveLength(1); // only the usual one
    expect(api.logs('refusal could not be written to audit_logs')).toEqual([
      expect.objectContaining({
        level: 'error',
        requestId: 'same',
        auditEvent: {
          actorType: 'USER', actorId: w.user, action: 'transfer.create', resourceType: 'transfer', outcome: 'DENIED',
          metadata: { reason: 'INSUFFICIENT_FUNDS' },
        },
        error: expect.objectContaining({ sqlstate: '42501' }) as unknown,
      }),
    ]);
  });

  test('S4: more simultaneous refusals than connections all finish', async () => {
    // Nobody posts until every connection is in a transaction, so none is free when the first is refused.
    let open = 0;
    let release = () => {};
    const allInUse = new Promise<void>((resolve) => (release = resolve));
    probe.beforePosting = () => {
      if (++open === POOL_SIZE) release();
      return allInUse;
    };
    const ids = Array.from({ length: POOL_SIZE * 3 }, (_, i) => `many-${i}`);
    const replies = await Promise.all(ids.map((id) => send(overdraft(), id)));
    expect(replies.map((reply) => [reply.status, reply.body.code])).toEqual(ids.map(() => [422, 'INSUFFICIENT_FUNDS']));
    const { rows } = await admin.query<{ id: string }>(
      `SELECT request_id AS id FROM audit_logs WHERE request_id LIKE 'many-%' AND outcome = 'DENIED'`,
    );
    expect(rows.map((row) => row.id).sort()).toEqual([...ids].sort());
  });

  const event = { actorType: 'SYSTEM', action: 'probe', resourceType: 'probe' } as const;
  test.each([
    ['recordRefusal', () => probe.audit.recordRefusal({ ...event, outcome: 'DENIED' })],
    ['run', () => probe.transactions.run(() => Promise.resolve())],
  ])('S5: %s inside a transaction throws, and the transaction rolls back', async (name, misuse) => {
    const before = await countOf('audit_logs');
    const attempt = probe.transactions.run(async (tx) => {
      await probe.audit.recordSuccess(tx, event);
      await misuse();
    });
    await expect(attempt).rejects.toThrow(new RegExp(`${name} was called inside an open transaction`));
    expect(await countOf('audit_logs')).toBe(before);
    // Control: the same call is fine once the transaction is over.
    await misuse();
  });

  describe('S7: real refusals', () => {
    let frozen: string;
    let closed: string;
    beforeAll(async () => {
      const client = await db.connect('ledgercore_api');
      [frozen, closed] = [await openAccount(client, await createUser(client)), await openAccount(client, await createUser(client))];
      await inTransaction(client, () => transfer(client, w.a, frozen, w.user, 1_000n));
      await client.query(`UPDATE accounts SET status = 'FROZEN' WHERE id = $1`, [frozen]);
      await client.query(`UPDATE accounts SET status = 'CLOSED' WHERE id = $1`, [closed]);
    });

    test.each([
      ['an overdraft', 422, 'INSUFFICIENT_FUNDS', overdraft],
      ['a frozen account', 422, 'ACCOUNT_NOT_ACTIVE', () => ({ source: frozen })],
      ['a closed account', 422, 'ACCOUNT_NOT_ACTIVE', () => ({ destination: closed })],
      ['an unbalanced posting, which is a bug', 500, 'INTERNAL_ERROR', () => ({ credit: 400 })],
      ['another check with the same SQLSTATE as an overdraft', 500, 'INTERNAL_ERROR', () => ({ amount: 0 })],
    ])('%s gives %i %s', async (_, status, code, change) => {
      const reply = await send(change());
      expect(reply.status).toBe(status);
      // Exactly these fields, so no database text can be among them.
      expect(reply.body).toEqual({ code, message: expect.any(String) as unknown, requestId: reply.requestId });
      expect(reply.text).not.toMatch(/ledger|constraint|relation|violates|debits/i);
      expect(await auditOf(reply.requestId!)).toHaveLength(status === 422 ? 1 : 0);
    });

    test('a 500 is logged with its SQLSTATE and request id', async () => {
      await send({ amount: 0 }, 'bug-1');
      expect(api.logs('request failed').filter((line) => line.requestId === 'bug-1')).toEqual([
        expect.objectContaining({
          level: 'error', status: 500,
          error: expect.objectContaining({ sqlstate: '23514', constraint: 'ledger_entries_amount_positive_check' }) as unknown,
        }),
      ]);
    });
  });

  test('S8: a password hash in a failing row is neither returned nor logged', async () => {
    const email = `${randomUUID()}@example.test`;
    const replies = [
      // PostgreSQL's detail holds the whole row.
      await api.request('/probe/users', { body: { email: email.toUpperCase(), passwordHash: PASSWORD_HASH } }),
      // Prisma's own message repeats the arguments.
      await api.request('/probe/users', { body: { email: 5, passwordHash: PASSWORD_HASH } }),
    ];
    // Control: the driver's error really holds the hash, so there was something to leak.
    const error = await probe.prisma.user.create({ data: { email: email.toUpperCase(), passwordHash: PASSWORD_HASH } }).catch((e: unknown) => e);
    expect((error as { meta: { driverAdapterError: { cause: { detail: string } } } }).meta.driverAdapterError.cause.detail).toContain(PASSWORD_HASH);

    for (const reply of replies) {
      expect(reply.body).toEqual({ code: 'INTERNAL_ERROR', message: expect.any(String) as unknown, requestId: reply.requestId });
      expect(api.logs('request failed').filter((line) => line.requestId === reply.requestId)).toHaveLength(1);
    }
    expect(api.logText()).toContain('users_email_lowercase_check');
    expect(api.logText()).not.toContain(PASSWORD_HASH);
    expect(api.logText()).not.toContain('Failing row');
  });

  test('a connection lost before COMMIT gives 503, and the API keeps working', async () => {
    const before = await countOf('ledger_transactions');
    probe.beforePosting = async (tx) => {
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    };
    expect(await send({}, 'lost-1')).toMatchObject({ status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });
    probe.beforePosting = () => Promise.resolve();
    expect([await countOf('ledger_transactions'), await auditOf('lost-1')]).toEqual([before, []]);
    expect((await send({})).status).toBe(201);
  });

  test('a connection lost during COMMIT gives 500 and no DENIED row, because the outcome is unknown', async () => {
    // A deferred trigger keeps COMMIT busy long enough to interrupt it.
    await admin.query(`
      CREATE FUNCTION public.slow_commit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
        AS 'BEGIN PERFORM pg_sleep(5); RETURN NULL; END';
      CREATE CONSTRAINT TRIGGER slow_commit AFTER INSERT ON transfers DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION public.slow_commit()`);
    try {
      const reply = send({}, 'lost-2');
      await eventually('COMMIT is running, to interrupt it', async () => {
        const { rowCount } = await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = current_database() AND query = 'COMMIT' AND state = 'active'`,
        );
        return rowCount === 1;
      }, 4_000);
      expect(await reply).toMatchObject({ status: 500, body: { code: 'INTERNAL_ERROR' } });
    } finally {
      await admin.query('DROP TRIGGER slow_commit ON transfers; DROP FUNCTION public.slow_commit()');
    }
    expect(await auditOf('lost-2')).toEqual([]);
    expect(api.logs('request failed').find((line) => line.requestId === 'lost-2')).toMatchObject({
      error: { type: 'CommitOutcomeUnknownError', cause: { sqlstate: '57P01' } },
    });
  });
});
