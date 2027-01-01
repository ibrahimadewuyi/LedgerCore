// B1, B2, B4, B5, B8 to B13 and B18 to B23: opening, reading and changing accounts, one request at a time.
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { fund, insert, inTransaction, openAccount, reverse, transfer } from '../../../db/test/support/ledger.ts';
import { refusal, sqlstate } from '../../../db/test/support/server.ts';
import { AccountNumbers } from '../src/accounts/account-numbers.ts';
import type { Caller } from '../src/auth/access-tokens.ts';
import { AccountsClient, type Action, ACTIONS, auditRow, REASON } from './support/accounts.ts';
import { type Reply, type RunningApi, startApi } from './support/api.ts';

test('B10: account numbers have 10 digits and never start with 0', () => {
  const numbers = Array.from({ length: 10_000 }, () => new AccountNumbers().next());
  expect(numbers.filter((number) => !/^[1-9][0-9]{9}$/.test(number))).toEqual([]);
  expect(new Set(numbers.map((number) => number[0])).size).toBe(9); // every other first digit does occur
  expect(new Set(numbers).size).toBeGreaterThan(9_990);
});

describeWithDatabase('accounts', (db) => {
  let admin: Client;
  let bank: Client; // ledgercore_api, for the postings that have no route yet
  let api: RunningApi;
  let accounts: AccountsClient;
  let ada: Caller;
  let chidi: Caller;
  beforeAll(async () => {
    [admin, bank] = [await db.connect(), await db.connect('ledgercore_api')];
    api = await startApi(db.server.url('ledgercore_api', db.name));
    accounts = new AccountsClient(api, admin);
  });
  beforeEach(async () => {
    [ada, chidi] = [await accounts.newCustomer(), await accounts.newAdmin()];
  });
  afterAll(() => api.close());

  const deposit = (account: string, amount: bigint, currency = 'NGN') =>
    inTransaction(bank, () => fund(bank, 'DEPOSIT', account, ada.userId, amount, {}, currency));
  const rowOf = async (id: string) => (await admin.query('SELECT *, xmin::text FROM accounts WHERE id = $1', [id])).rows as unknown[];
  const failuresOf = (reply: Reply) => api.logs('request failed').filter((line) => line.requestId === reply.requestId);
  const shown = (id: unknown, change: object = {}) => ({
    id, accountNumber: expect.stringMatching(/^[1-9][0-9]{9}$/) as unknown, status: 'ACTIVE', currency: 'NGN', minorUnit: 2, balanceMinor: '0', ...change,
  });

  test('B1: opening an account creates it with a zero balance, a ledger account and one audit row', async () => {
    const reply = await accounts.open(ada);
    const id = reply.body.id as string;
    expect([reply.status, reply.body]).toEqual([201, shown(id)]);
    const { rows } = await admin.query(
      `SELECT a.user_id, a.status, a.account_number, b.balance_minor, b.version, l.kind, l.currency
       FROM accounts a JOIN account_balances b ON b.account_id = a.id JOIN ledger_accounts l ON l.account_id = a.id WHERE a.id = $1`, [id],
    );
    expect(rows).toEqual([{
      user_id: ada.userId, status: 'ACTIVE', account_number: reply.body.accountNumber, balance_minor: '0', version: '0', kind: 'CUSTOMER', currency: 'NGN',
    }]);
    expect(await accounts.auditOf(reply)).toEqual([auditRow(ada, 'account.open', id, 'SUCCESS', {})]);
  });

  test('B2: opening again returns the same account, also when it is frozen, and leaves no row', async () => {
    const first = await accounts.open(ada);
    const id = first.body.id as string;
    for (const status of ['ACTIVE', 'FROZEN']) {
      if (status === 'FROZEN') await accounts.change(chidi, 'freeze', id);
      const before = await rowOf(id);
      const again = await accounts.open(ada);
      expect([again.status, again.body]).toEqual([200, { ...first.body, status }]);
      expect(await accounts.auditOf(again)).toEqual([]);
      expect(await rowOf(id)).toEqual(before);
    }
    expect(await accounts.accountsOf(ada)).toHaveLength(1);
  });

  test('B4: the database refuses a second open account, and allows it once the first is closed', async () => {
    const first = await openAccount(bank, ada.userId);
    const second = () => openAccount(bank, ada.userId);
    for (const status of ['ACTIVE', 'FROZEN']) {
      await bank.query('UPDATE accounts SET status = $2 WHERE id = $1', [first, status]);
      expect(await refusal(second())).toMatchObject({ code: '23505', constraint: 'accounts_one_open_per_currency' });
    }
    await openAccount(bank, ada.userId, 'USD'); // another currency
    await bank.query(`UPDATE accounts SET status = 'CLOSED' WHERE id = $1`, [first]);
    await bank.query(`UPDATE accounts SET status = 'CLOSED' WHERE id = $1`, [await second()]); // two closed ones are fine
    await second();
  });

  test('B5: after closing, a different account is opened, and both are listed, oldest first', async () => {
    const closed = await accounts.newAccount(ada);
    await accounts.change(chidi, 'close', closed);
    const reply = await accounts.open(ada);
    expect(reply.status).toBe(201);
    expect(reply.body.id).not.toBe(closed);
    expect((await accounts.list(ada)).body).toEqual([shown(closed, { status: 'CLOSED' }), shown(reply.body.id)]);
  });

  test('B23: the list follows the creation time when the ids have the opposite order', async () => {
    // Only setup can choose an id and a creation time. They are inserted in a third order, so that one does not help either.
    const created = [['USD', 'f', '2026-01-01'], ['JPY', '8', '2026-01-02'], ['NGN', '0', '2026-01-03']];
    for (const i of [1, 2, 0]) {
      const [currency, digit, created_at] = created[i];
      const id = `${digit.repeat(8)}-0000-4000-8000-000000000000`;
      await insert(admin, 'accounts', { id, user_id: ada.userId, account_number: `900000000${i}`, currency, created_at });
    }
    const listed = (await accounts.list(ada)).body as unknown as { id: string; currency: string }[];
    expect(listed.map(({ currency }) => currency)).toEqual(['USD', 'JPY', 'NGN']);
    expect(listed.map(({ id }) => id)).toEqual(listed.map(({ id }) => id).sort().reverse()); // the ids really are reversed
  });

  describe('B8: currencies', () => {
    beforeAll(() => admin.query(`UPDATE supported_currencies SET is_active = false WHERE code = 'GBP'`));
    afterAll(() => admin.query(`UPDATE supported_currencies SET is_active = true WHERE code = 'GBP'`));

    test.each<[string, unknown, number, string]>([
      ['an unknown one', 'XXX', 422, 'CURRENCY_NOT_SUPPORTED'],
      ['an inactive one', 'GBP', 422, 'CURRENCY_NOT_SUPPORTED'],
      ...['ngn', 'NGNN', 'NGN\n', '', 5, null].map((value) => [`malformed: ${JSON.stringify(value)}`, value, 400, 'VALIDATION_FAILED'] as [string, unknown, number, string]),
    ])('%s', async (_, currency, status, code) => {
      const reply = await accounts.open(ada, currency);
      expect([reply.status, reply.body.code]).toEqual([status, code]);
      expect(await accounts.auditOf(reply)).toEqual([]);
      expect(await accounts.accountsOf(ada)).toEqual([]);
    });
  });

  test('B21: after its currency is deactivated, an open account is still returned, but no new one is opened', async () => {
    const first = await accounts.open(ada, 'USD');
    expect(first.status).toBe(201);
    await admin.query(`UPDATE supported_currencies SET is_active = false WHERE code = 'USD'`);
    try {
      const again = await accounts.open(ada, 'USD');
      expect([again.status, again.body]).toEqual([200, first.body]);
      const other = await accounts.open(await accounts.newCustomer(), 'USD');
      expect([other.status, other.body.code]).toEqual([422, 'CURRENCY_NOT_SUPPORTED']);
    } finally {
      await admin.query(`UPDATE supported_currencies SET is_active = true WHERE code = 'USD'`);
    }
  });

  describe('B9: an account number that is taken', () => {
    let taken: string;
    let next: jest.SpiedFunction<AccountNumbers['next']>;
    beforeEach(async () => {
      taken = (await accounts.open(await accounts.newCustomer())).body.accountNumber as string;
      next = jest.spyOn(api.app.get(AccountNumbers, { strict: false }), 'next');
    });
    afterEach(() => next.mockRestore());

    test('once: the next number is used', async () => {
      next.mockReturnValueOnce(taken);
      const reply = await accounts.open(ada);
      expect(reply.status).toBe(201);
      expect(reply.body.accountNumber).toBe(next.mock.results[1].value);
      expect(await accounts.auditOf(reply)).toHaveLength(1);
    });

    test('four times: the fifth number is used', async () => {
      for (let i = 0; i < 4; i++) next.mockReturnValueOnce(taken);
      expect((await accounts.open(ada)).status).toBe(201);
    });

    test('five times: 500, a log line, and nothing is saved', async () => {
      next.mockReturnValue(taken);
      const reply = await accounts.open(ada);
      expect([reply.status, reply.body.code, next.mock.calls.length]).toEqual([500, 'INTERNAL_ERROR', 5]);
      expect(await accounts.accountsOf(ada)).toEqual([]);
      expect(await accounts.auditOf(reply)).toEqual([]);
      expect(failuresOf(reply)).toMatchObject([{ error: { message: '5 account numbers in a row were taken' } }]);
    });
  });

  test.each([['NGN', 2], ['JPY', 0], ['KWD', 3]])('B11: a %s balance above 2^53 is exact, with %i decimals', async (currency, minorUnit) => {
    const id = await accounts.newAccount(ada, currency);
    await deposit(id, 2n ** 53n + 1n, currency);
    for (const reply of [await accounts.get(ada, id), await accounts.open(ada, currency), await accounts.list(ada)]) {
      expect(reply.status).toBe(200);
      expect(reply.text).toContain('"balanceMinor":"9007199254740993"'); // the text, because parsing could hide a rounded number
      expect(reply.text).toContain(`"minorUnit":${minorUnit},`);
    }
  });

  test('B12: someone else\'s account and a missing one get the same 404, and the list never shows them', async () => {
    const bola = await accounts.newCustomer();
    const [own, other, missing] = [await accounts.newAccount(ada), await accounts.newAccount(bola), randomUUID()];
    const seen = await accounts.get(ada, own.toUpperCase());
    expect([seen.status, seen.body]).toEqual([200, shown(own)]);
    expect((await accounts.list(ada)).body).toEqual([shown(own)]);
    expect((await accounts.list(await accounts.newCustomer())).body).toEqual([]);

    const answers = [];
    for (const [id, reason] of [[other, 'NOT_OWNER'], [missing, 'NOT_FOUND']]) {
      const reply = await accounts.get(ada, id);
      expect(await accounts.auditOf(reply)).toEqual([auditRow(ada, 'account.access', id, 'DENIED', { reason })]);
      answers.push([reply.status, reply.text.replace(reply.requestId!, 'id')]);
    }
    expect(answers[0]).toEqual([404, expect.stringContaining('"ACCOUNT_NOT_FOUND"')]);
    expect(answers[1]).toEqual(answers[0]);
    const malformed = await accounts.get(ada, 'x');
    expect([malformed.status, malformed.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  describe('B13: the table of actions', () => {
    type Outcome = { status: string; changed: boolean } | 'ACCOUNT_CLOSED' | 'ACCOUNT_FROZEN' | 'ACCOUNT_HAS_MONEY';
    const to = (status: string) => ({ status, changed: true });
    const same = (status: string) => ({ status, changed: false });
    test.each<[now: string, action: Action, outcome: Outcome, balance?: bigint]>([
      ['ACTIVE', 'freeze', to('FROZEN')],
      ['ACTIVE', 'freeze', to('FROZEN'), 500n],
      ['ACTIVE', 'unfreeze', same('ACTIVE')],
      ['ACTIVE', 'close', to('CLOSED')],
      ['ACTIVE', 'close', 'ACCOUNT_HAS_MONEY', 1n],
      ['FROZEN', 'freeze', same('FROZEN')],
      ['FROZEN', 'unfreeze', to('ACTIVE')],
      ['FROZEN', 'close', 'ACCOUNT_FROZEN'],
      ['FROZEN', 'close', 'ACCOUNT_FROZEN', 1n],
      ['CLOSED', 'freeze', 'ACCOUNT_CLOSED'],
      ['CLOSED', 'unfreeze', 'ACCOUNT_CLOSED'],
      ['CLOSED', 'close', same('CLOSED')],
    ])('%s, %s: %j, with a balance of %s', async (now, action, outcome, balance = 0n) => {
      const opened = (await accounts.open(ada)).body;
      const id = opened.id as string;
      if (balance > 0n) await deposit(id, balance);
      if (now !== 'ACTIVE') await bank.query('UPDATE accounts SET status = $2 WHERE id = $1', [id, now]);
      const before = await rowOf(id);

      const reply = await accounts.change(chidi, action, id.toUpperCase());
      const audit = await accounts.auditOf(reply);
      if (typeof outcome === 'string') {
        expect([reply.status, reply.body.code]).toEqual([422, outcome]);
        expect(audit).toEqual([auditRow(chidi, `account.${action}`, id, 'DENIED', { adminReason: REASON, reason: outcome })]);
      } else {
        // Exactly these fields: an admin does not see the balance.
        expect([reply.status, reply.body]).toEqual([200, { id, accountNumber: opened.accountNumber, ...outcome }]);
        expect(audit).toEqual([auditRow(chidi, `account.${action}`, id, 'SUCCESS', { adminReason: REASON, changed: outcome.changed })]);
      }
      const changed = typeof outcome !== 'string' && outcome.changed;
      expect(await accounts.statusOf(id)).toBe(changed ? outcome.status : now);
      if (!changed) expect(await rowOf(id)).toEqual(before); // not even written again
    });

    test.each(ACTIONS)('a missing account, %s: 404 and a DENIED row', async (action) => {
      const id = randomUUID();
      const reply = await accounts.change(chidi, action, id);
      expect([reply.status, reply.body.code]).toEqual([404, 'ACCOUNT_NOT_FOUND']);
      expect(await accounts.auditOf(reply)).toEqual([
        auditRow(chidi, `account.${action}`, id, 'DENIED', { adminReason: REASON, reason: 'ACCOUNT_NOT_FOUND' }),
      ]);
    });
  });

  test.each(ACTIONS)('B22: updated_at moves when %s changes the status, and not when it is repeated', async (action) => {
    const id = await accounts.newAccount(ada);
    const updatedAt = async () =>
      (await admin.query<{ at: string; recent: boolean }>(
        `SELECT updated_at::text AS at, updated_at BETWEEN now() - interval '1 hour' AND now() + interval '1 hour' AS recent
         FROM accounts WHERE id = $1`, [id],
      )).rows[0];
    // Prisma sets updated_at from the API's clock, which can differ from PostgreSQL's. So start long ago.
    await admin.query(`UPDATE accounts SET status = $2, updated_at = '2000-01-01' WHERE id = $1`, [id, action === 'unfreeze' ? 'FROZEN' : 'ACTIVE']);
    expect((await updatedAt()).recent).toBe(false);

    expect((await accounts.change(chidi, action, id)).body.changed).toBe(true);
    const changed = await updatedAt();
    expect(changed.recent).toBe(true);
    expect((await accounts.change(chidi, action, id)).body.changed).toBe(false);
    expect(await updatedAt()).toEqual(changed);
  });

  test('B18: an unexpected error while freezing gives 500 and a log line, without a change or an audit row', async () => {
    const id = await accounts.newAccount(ada);
    await admin.query(`ALTER TABLE accounts ADD CONSTRAINT refuse CHECK (status <> 'FROZEN') NOT VALID`);
    let reply: Reply;
    try {
      reply = await accounts.change(chidi, 'freeze', id);
    } finally {
      await admin.query('ALTER TABLE accounts DROP CONSTRAINT refuse');
    }
    expect([reply.status, reply.body.code]).toEqual([500, 'INTERNAL_ERROR']);
    expect(await accounts.statusOf(id)).toBe('ACTIVE');
    expect(await accounts.auditOf(reply)).toEqual([]);
    expect(failuresOf(reply)).toMatchObject([{ level: 'error', error: { sqlstate: '23514', constraint: 'refuse' } }]);
  });

  describe('B19: the reason', () => {
    test.each<[string, unknown]>([
      ['missing', {}],
      ['not in an object', [REASON]],
      ['empty', { reason: '' }],
      ['blank', { reason: ' \n\t ' }],
      ['201 characters', { reason: 'x'.repeat(201) }],
      ['not text', { reason: 5 }],
      ['a NUL, which PostgreSQL cannot store', { reason: 'a\0b' }],
      ['half of a surrogate pair, which it cannot store either', { reason: 'a\ud83d' }],
      ['another property', { reason: REASON, note: 'x' }],
    ])('%s: 400 on every route, and nothing changes', async (_, body) => {
      const id = await accounts.newAccount(ada);
      for (const action of ACTIONS) {
        const reply = await accounts.change(chidi, action, id, body);
        expect([reply.status, reply.body.code]).toEqual([400, 'VALIDATION_FAILED']);
        expect(await accounts.auditOf(reply)).toEqual([]);
      }
      expect(await accounts.statusOf(id)).toBe('ACTIVE');
    });

    test('200 characters are allowed, counted as people see them and after trimming', async () => {
      const id = await accounts.newAccount(ada);
      const reply = await accounts.change(chidi, 'freeze', id, { reason: `  ${'🔒'.repeat(200)}\n` });
      expect(reply.status).toBe(200);
      expect(await accounts.auditOf(reply)).toMatchObject([{ metadata: { adminReason: '🔒'.repeat(200), changed: true } }]);
    });

    test('a malformed account id gives 400 and no audit row', async () => {
      const reply = await accounts.change(chidi, 'freeze', 'x');
      expect([reply.status, reply.body.code]).toEqual([400, 'VALIDATION_FAILED']);
      expect(await accounts.auditOf(reply)).toEqual([]);
    });
  });

  test('B20: after a freeze an ordinary posting is refused, and a reversal is accepted', async () => {
    const [source, destination] = [await accounts.newAccount(ada), await accounts.newAccount(await accounts.newCustomer())];
    const funding = await deposit(source, 1_000n);
    const pay = () => inTransaction(bank, () => transfer(bank, source, destination, ada.userId, 100n));
    const paid = await pay(); // control: the same posting works before the freeze
    await inTransaction(bank, () => reverse(bank, 'transfers', paid));

    await accounts.change(chidi, 'freeze', source);
    expect(await sqlstate(pay())).toBe('LC001');
    await inTransaction(bank, () => reverse(bank, 'funding_operations', funding));
    expect((await accounts.get(ada, source)).body).toEqual(shown(source, { status: 'FROZEN' }));
  });
});
