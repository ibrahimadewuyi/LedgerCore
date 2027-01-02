// B3, B4, B6, B7, B14 to B16 and B25. Each race holds a lock until the requests are seen waiting, so the order is certain.
import { join } from 'node:path';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { fund, insert, inTransaction, post } from '../../../db/test/support/ledger.ts';
import { cleanEnv, ROOT, run, sqlstate } from '../../../db/test/support/server.ts';
import type { Caller } from '../src/auth/access-tokens.ts';
import { POOL_SIZE } from '../src/database/checked-pool.ts';
import { AccountsClient, ACTIONS, auditRow, REASON } from './support/accounts.ts';
import { eventually, type Reply, type RunningApi, startApi } from './support/api.ts';
import { beforeTheUserLock, during, race, untilWaiting } from './support/auth.ts';

/** READ COMMITTED is the server's default. With a stricter one, both transactions must still ask for it. */
describe.each(['read committed', 'repeatable read'])('when the database default is %s', (isolation) => {
  describeWithDatabase('account races', (db) => {
    let admin: Client;
    let owner: Client;
    let holder: Client;
    let bank: Client;
    let copies: RunningApi[]; // two, because one has only 10 connections
    let accounts: AccountsClient;
    let ada: Caller;
    let chidi: Caller;
    beforeAll(async () => {
      admin = await db.connect();
      [owner, holder, bank] = [await db.connect('ledgercore_owner'), await db.connect('ledgercore_owner'), await db.connect('ledgercore_api')];
      await admin.query(`ALTER DATABASE ${db.name} SET default_transaction_isolation = '${isolation}'`);
      const url = db.server.url('ledgercore_api', db.name);
      copies = [await startApi(url), await startApi(url)];
      accounts = new AccountsClient(copies[0], admin);
    });
    beforeEach(async () => {
      [ada, chidi] = [await accounts.newCustomer(), await accounts.newAdmin()];
    });
    afterAll(() => Promise.all(copies.map((api) => api.close())));

    /** Starts the requests while `lock` is held, and does `change` once all of them wait. */
    async function whileWaiting(lock: string, requests: () => Promise<Reply>[], change: () => Promise<unknown> = () => Promise.resolve()) {
      let started: Promise<Reply>[] = [];
      try {
        await inTransaction(holder, async () => {
          await holder.query(lock);
          started = requests();
          await untilWaiting(admin, started.length);
          await change();
        });
      } finally {
        await Promise.allSettled(started);
      }
      return Promise.all(started);
    }
    const beforeTheAccountLock = (id: string) => `SELECT FROM accounts WHERE id = '${id}' FOR NO KEY UPDATE`;
    const FORBIDDEN = [403, 'FORBIDDEN'];
    const answer = (reply: Reply) => [reply.status, reply.body.code];

    /** Opening 20 connections on a busy machine can take longer than the requests may wait for the lock. */
    const openEveryConnection = (clients: AccountsClient[]) =>
      eventually('both copies have all their connections', async () => {
        await Promise.all(clients.flatMap((client) => Array.from({ length: POOL_SIZE }, () => client.list(ada))));
        const { rows } = await admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = 'ledgercore_api'`,
        );
        return rows[0].n === clients.length * POOL_SIZE + 1; // and `bank`
      });

    test('B3: 20 simultaneous requests open one account: one 201 and 19 times 200', async () => {
      const clients = copies.map((api) => new AccountsClient(api, admin));
      await openEveryConnection(clients);
      const replies = await whileWaiting(beforeTheUserLock(ada.userId), () => Array.from({ length: 20 }, (_, i) => clients[i % 2].open(ada)));
      expect(replies.map((reply) => reply.status).sort()).toEqual([...Array<number>(19).fill(200), 201]);
      const [account, ...others] = await accounts.accountsOf(ada);
      expect(others).toEqual([]);
      expect(new Set(replies.map((reply) => reply.body.id))).toEqual(new Set([account.id]));
      const { rows } = await admin.query('SELECT outcome FROM audit_logs WHERE actor_id = $1', [ada.userId]);
      expect(rows).toEqual([{ outcome: 'SUCCESS' }]);
    });

    test('B4: an account inserted without the user lock makes the insert fail, and not disappear', async () => {
      const [reply] = await whileWaiting('LOCK TABLE accounts IN SHARE ROW EXCLUSIVE MODE', () => [accounts.open(ada)], () =>
        // The request has already looked for an open account and found none.
        holder.query(`INSERT INTO accounts (user_id, account_number, currency) VALUES ($1, '0000000001', 'NGN')`, [ada.userId]));
      expect(answer(reply)).toEqual([500, 'INTERNAL_ERROR']);
      expect(await accounts.accountsOf(ada)).toHaveLength(1);
      expect(copies[0].logs('request failed').filter((line) => line.requestId === reply.requestId)).toMatchObject([
        { error: { sqlstate: '23505', constraint: 'accounts_one_open_per_currency' } },
      ]);
    });

    describe('B6: opening races with admin:grant', () => {
      const grant = async () => {
        const { rows } = await admin.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [ada.userId]);
        const env = { ...cleanEnv(), MIGRATION_DATABASE_URL: db.server.url('ledgercore_owner', db.name) };
        return run(process.execPath, [join(ROOT, 'db/admin/cli.mts'), 'grant', rows[0].email], env);
      };
      const roleOf = async () => (await admin.query<{ role: string }>('SELECT role FROM users WHERE id = $1', [ada.userId])).rows[0].role;
      // Each lock lets the first operation take the user and stops it before its first or last write.
      const LOCKS: [string, (id: string) => string, (id: string) => string][] = [
        ['both wait for the user', beforeTheUserLock, beforeTheUserLock],
        ['the second arrives while the first is writing',
          () => 'LOCK TABLE accounts IN SHARE MODE', () => 'LOCK TABLE audit_logs IN SHARE MODE'],
      ];

      test.each(LOCKS)('the account first, when %s: the grant is refused', async (_, whileOpening) => {
        const [opened, granted] = await race(holder, admin, whileOpening(ada.userId), () => accounts.open(ada), grant);
        expect([await roleOf(), (await accounts.accountsOf(ada)).length]).toEqual(['CUSTOMER', 1]);
        expect([opened.status, granted.code]).toEqual([201, 1]);
      });

      test.each(LOCKS)('the grant first, when %s: the account is refused', async (_, __, whileGranting) => {
        const [granted, opened] = await race(holder, admin, whileGranting(ada.userId), grant, () => accounts.open(ada));
        expect([await roleOf(), await accounts.accountsOf(ada)]).toEqual(['ADMIN', []]);
        expect([granted.code, ...answer(opened)]).toEqual([0, ...FORBIDDEN]);
        expect(await accounts.auditOf(opened)).toEqual([auditRow(ada, 'account.open', null, 'DENIED', { reason: 'NOT_A_CUSTOMER' })]);
      });
    });

    test('B7: a user who is disabled while opening waits gets 403, no account and one DENIED row', async () => {
      const reply = await during(owner, admin, ada.userId,
        () => owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [ada.userId]), () => accounts.open(ada));
      expect(answer(reply)).toEqual(FORBIDDEN);
      expect(await accounts.accountsOf(ada)).toEqual([]);
      expect(await accounts.auditOf(reply)).toEqual([auditRow(ada, 'account.open', null, 'DENIED', { reason: 'USER_DISABLED' })]);
    });

    test('B14: a close that waited for a deposit sees the money', async () => {
      const id = await accounts.newAccount(ada);
      let closing: Promise<Reply> | undefined;
      try {
        await inTransaction(bank, async () => {
          await bank.query(beforeTheAccountLock(id)); // as postings will from phase 6 (ADR-029)
          await bank.query('SELECT FROM account_balances WHERE account_id = $1 FOR UPDATE', [id]);
          closing = accounts.change(chidi, 'close', id);
          await untilWaiting(admin, 1);
          await fund(bank, 'DEPOSIT', id, ada.userId, 1_000_000n);
        });
      } finally {
        await closing?.catch(() => undefined);
      }
      const reply = await closing!;
      expect(answer(reply)).toEqual([422, 'ACCOUNT_HAS_MONEY']);
      expect(await accounts.auditOf(reply)).toEqual([
        auditRow(chidi, 'account.close', id, 'DENIED', { adminReason: REASON, reason: 'ACCOUNT_HAS_MONEY' }),
      ]);
      expect((await accounts.get(ada, id)).body).toMatchObject({ status: 'ACTIVE', balanceMinor: '1000000' });
    });

    describe.each<[string, (id: string) => string]>([
      ['both wait for the account', beforeTheAccountLock],
      ['the second arrives while the first is writing', () => 'LOCK TABLE audit_logs IN SHARE MODE'],
    ])('B15: freezing and closing at the same time, when %s', (_, lock) => {
      test.each([
        ['freeze', 'close', 'FROZEN', 'ACCOUNT_FROZEN'],
        ['close', 'freeze', 'CLOSED', 'ACCOUNT_CLOSED'],
      ] as const)('%s first: the %s sees %s', async (first, second, status, code) => {
        const id = await accounts.newAccount(ada);
        const bisi = await accounts.newAdmin();
        const [done, refused] = await race(holder, admin, lock(id), () => accounts.change(chidi, first, id), () => accounts.change(bisi, second, id));
        expect([done.status, done.body]).toMatchObject([200, { status, changed: true }]);
        expect(answer(refused)).toEqual([422, code]);
        expect(await accounts.statusOf(id)).toBe(status);
        expect(await accounts.auditOf(refused)).toEqual([auditRow(bisi, `account.${second}`, id, 'DENIED', { adminReason: REASON, reason: code })]);
      });
    });

    test.each(ACTIONS)('B16: an admin who is disabled while %s waits gets 403, nothing changes, and there is one DENIED row', async (action) => {
      const id = await accounts.newAccount(ada);
      const now = action === 'unfreeze' ? 'FROZEN' : 'ACTIVE';
      await bank.query('UPDATE accounts SET status = $2 WHERE id = $1', [id, now]);
      const [reply] = await whileWaiting(beforeTheAccountLock(id), () => [accounts.change(chidi, action, id)], () =>
        owner.query(`UPDATE users SET status = 'DISABLED' WHERE id = $1`, [chidi.userId]));
      expect(answer(reply)).toEqual(FORBIDDEN);
      expect(await accounts.statusOf(id)).toBe(now);
      expect(await accounts.auditOf(reply)).toEqual([
        auditRow(chidi, `account.${action}`, id, 'DENIED', { adminReason: REASON, reason: 'USER_DISABLED' }),
      ]);

      // Control: an admin who stays active gets through the same request.
      expect((await accounts.change(await accounts.newAdmin(), action, id)).body.changed).toBe(true);
    });

    test.each(ACTIONS)('B25: a foreign key check on the account does not wait for a running %s', async (action) => {
      const id = await accounts.newAccount(ada);
      if (action === 'unfreeze') await bank.query(`UPDATE accounts SET status = 'FROZEN' WHERE id = $1`, [id]);
      // The status change has the account lock, and waits to write its audit row.
      const [reply] = await whileWaiting('LOCK TABLE audit_logs IN SHARE MODE', () => [accounts.change(chidi, action, id)], async () => {
        // Control: the lock is held, because nobody else can take the same one.
        expect(await sqlstate(admin.query(`${beforeTheAccountLock(id)} NOWAIT`))).toBe('55P03');
        await bank.query('BEGIN');
        try {
          await bank.query(`SET LOCAL lock_timeout = '300ms'`);
          // A record without its entries: an entry would wait, and rightly, for the account's status. COMMIT would refuse
          // this record, but the foreign key is checked at once.
          const posting = await post(bank, 'DEPOSIT', [], { entryCount: 2 });
          await insert(bank, 'funding_operations', {
            type: 'DEPOSIT', account_id: id, currency: 'NGN', amount_minor: 1n, provider: 'test-bank', external_reference: id,
            ledger_transaction_id: posting, initiated_by_user_id: ada.userId,
          });
        } finally {
          await bank.query('ROLLBACK');
        }
        await untilWaiting(admin, 1); // the status change is still running
      });
      expect([reply.status, reply.body.changed]).toEqual([200, true]);
    });
  });
});
