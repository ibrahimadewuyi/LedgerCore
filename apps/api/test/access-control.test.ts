// B1 to B7a: who may call a route, whose account it is, and an admin who loses the role.
import { randomUUID } from 'node:crypto';
import { Controller, Get, Post, type Type } from '@nestjs/common';
import { jest } from '@jest/globals';
import type { Client } from 'pg';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { createUser, inTransaction, openAccount } from '../../../db/test/support/ledger.ts';
import { AccountAccess, type OwnedAccount } from '../src/access-control/account-access.ts';
import { AdminOnly, CustomerOnly, Public } from '../src/access-control/route-audience.ts';
import { RouteAudienceCheck } from '../src/access-control/route-audience-check.ts';
import { AccessTokens, type Caller } from '../src/auth/access-tokens.ts';
import { CheckedPool } from '../src/database/checked-pool.ts';
import { TransactionRunner } from '../src/database/transaction-runner.ts';
import { ACCESS, AccessController, FreezeService } from './support/access.ts';
import { type Reply, type RunningApi, startApi } from './support/api.ts';
import { untilWaiting } from './support/auth.ts';

@Controller('unmarked')
class UnmarkedController {
  @Get('read')
  read() {
    return { reached: true };
  }
}

@Controller('twice')
class TwiceController {
  @Public()
  @AdminOnly()
  @Post(':id')
  write() {
    return { reached: true };
  }

  @CustomerOnly()
  @CustomerOnly()
  @Get()
  read() {
    return { reached: true };
  }
}

@Controller('marked')
class MarkedController {
  @CustomerOnly()
  @Get()
  read() {
    return { reached: true };
  }
}

const NO_DATABASE = 'postgresql://ledgercore_api:unused@127.0.0.1:1/ledgercore';

describe('B1: a route without exactly one mark stops the start-up', () => {
  test.each<[string, Type[], string[], string[]]>([
    ['no mark', [MarkedController, UnmarkedController], ['GET /unmarked/read (UnmarkedController.read) has none'], ['MarkedController']],
    ['two marks', [TwiceController], [
      'POST /twice/:id (TwiceController.write) has ADMIN and PUBLIC', 'GET /twice (TwiceController.read) has CUSTOMER and CUSTOMER',
    ], []],
  ])('%s', async (_, controllers, named, notNamed) => {
    const started = startApi(NO_DATABASE, { controllers }).then((api) => api.close().then(() => 'it started'), (error: Error) => error.message);
    const message = await started;
    for (const name of named) expect(message).toContain(name);
    for (const name of notNamed) expect(message).not.toContain(name);
  });
});

/** Every route of the real API and who may call it. Changing a line here is a decision, not a formality. */
const ROUTES = {
  'GET /accounts': 'CUSTOMER',
  'GET /accounts/:id': 'CUSTOMER',
  'POST /accounts': 'CUSTOMER',
  'POST /admin/accounts/:id/close': 'ADMIN',
  'POST /admin/accounts/:id/freeze': 'ADMIN',
  'POST /admin/accounts/:id/unfreeze': 'ADMIN',
  'GET /health/live': 'PUBLIC',
  'GET /health/ready': 'PUBLIC',
  'POST /auth/login': 'PUBLIC',
  'POST /auth/logout': 'PUBLIC',
  'POST /auth/refresh': 'PUBLIC',
  'POST /auth/register': 'PUBLIC',
};

test('B3: every route has the audience on the list', async () => {
  const api = await startApi(NO_DATABASE);
  try {
    const checked = api.app.get(RouteAudienceCheck, { strict: false }).routes()
      .map(({ name, audiences }) => [name.replace(/ \(.*/, ''), audiences.join(' and ')] as const);
    expect(Object.fromEntries(checked)).toEqual(ROUTES);
    // Express knows every route that can be called, so the check has missed none.
    const { router } = api.app.getHttpAdapter().getInstance() as {
      router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] };
    };
    const callable = router.stack.flatMap(({ route }) =>
      route ? Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${route.path}`) : []);
    expect(callable.sort()).toEqual(checked.map(([name]) => name).sort());
  } finally {
    await api.close();
  }
});

test('without PostgreSQL, admin routes give 503 and do nothing', async () => {
  const api = await startApi(NO_DATABASE, ACCESS);
  const freeze = jest.spyOn(api.app.get(FreezeService), 'freeze');
  const read = jest.spyOn(AccessController.prototype, 'adminRead');
  try {
    const token = await api.app.get(AccessTokens, { strict: false }).sign({ userId: randomUUID(), role: 'ADMIN' });
    const headers = { Authorization: `Bearer ${token}` };
    for (const [method, path] of [['GET', '/access/admin'], ['POST', `/access/admin/accounts/${randomUUID()}/freeze`]]) {
      expect(await api.request(path, { method, headers })).toMatchObject({ status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });
    }
    expect([freeze.mock.calls, read.mock.calls]).toEqual([[], []]);
  } finally {
    read.mockRestore(); // the mock has no marks, so it would break the API of the next tests
    await api.close();
  }
});

describeWithDatabase('audiences and ownership', (db) => {
  let admin: Client;
  let owner: Client;
  let holder: Client;
  let api: RunningApi;
  let ada: Caller;
  let bola: Caller;
  beforeAll(async () => {
    [admin, owner, holder] = [await db.connect(), await db.connect('ledgercore_owner'), await db.connect('ledgercore_owner')];
    // Stands for a check that does not see a route, for B2.
    const check = jest.spyOn(RouteAudienceCheck.prototype, 'onApplicationBootstrap').mockReturnValue();
    api = await startApi(db.server.url('ledgercore_api', db.name), {
      ...ACCESS, controllers: [...ACCESS.controllers, UnmarkedController, TwiceController],
    });
    check.mockRestore();
    bola = { userId: await createUser(admin), role: 'CUSTOMER' };
  });
  // A new one for each test, because a user has at most one open account per currency.
  beforeEach(async () => {
    ada = { userId: await createUser(admin), role: 'CUSTOMER' };
  });
  afterEach(() => {
    api.app.get(FreezeService).atStart = () => Promise.resolve();
  });
  afterAll(() => api.close());

  const newAdmin = async (): Promise<Caller> => {
    const userId = await createUser(admin);
    await owner.query(`UPDATE users SET role = 'ADMIN' WHERE id = $1`, [userId]);
    return { userId, role: 'ADMIN' };
  };
  const call = async (caller: Caller | undefined, method: string, path: string, requestId: string = randomUUID()): Promise<Reply> => {
    const token = caller && await api.app.get(AccessTokens, { strict: false }).sign(caller);
    return api.request(path, { method, requestId, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  };
  const auditOf = async (reply: Reply) =>
    (await admin.query<Record<string, unknown>>(
      `SELECT actor_type, actor_id, action, resource_type, resource_id, outcome, metadata, host(ip_address) AS ip
       FROM audit_logs WHERE request_id = $1`, [reply.requestId],
    )).rows;
  const deniedRoute = (caller: Caller, reason: string, route: string) => [{
    actor_type: 'USER', actor_id: caller.userId, action: 'route.access', resource_type: 'route', resource_id: null, outcome: 'DENIED',
    metadata: { reason, route }, ip: '127.0.0.1',
  }];
  const FORBIDDEN = { status: 403, body: { code: 'FORBIDDEN' } };

  test.each(['GET /unmarked/read', 'POST /twice/7', 'GET /twice'])('B2: %s, which the start-up check missed, is refused', async (route) => {
    const [method, path] = route.split(' ');
    expect(await call(undefined, method, path)).toMatchObject({ status: 401 });
    for (const caller of [ada, await newAdmin()]) {
      const reply = await call(caller, method, path);
      expect(reply).toMatchObject(FORBIDDEN);
      expect(await auditOf(reply)).toEqual(deniedRoute(caller, 'ROUTE_NOT_MARKED', route.replace('7', ':id')));
    }
  });

  test('B4: each role reaches its own routes, and gets 403 with one DENIED row on the other', async () => {
    const chidi = await newAdmin();
    for (const [caller, path] of [[ada, '/access/customer'], [chidi, '/access/admin']] as const) {
      const allowed = await call(caller, 'GET', path);
      expect(allowed.status).toBe(200);
      expect(await auditOf(allowed)).toEqual([]);
    }
    const customer = await call(ada, 'GET', '/access/admin');
    const manager = await call(chidi, 'GET', '/access/customer');
    expect([customer, manager]).toMatchObject([FORBIDDEN, FORBIDDEN]);
    expect(customer.text).not.toContain('ROLE'); // the reason is only in the audit row
    expect(await auditOf(customer)).toEqual(deniedRoute(ada, 'WRONG_ROLE', 'GET /access/admin'));
    expect(await auditOf(manager)).toEqual(deniedRoute(chidi, 'WRONG_ROLE', 'GET /access/customer'));
    expect((await call(undefined, 'GET', '/access/admin')).status).toBe(401);
  });

  test.each([
    ['whose role was removed', `role = 'CUSTOMER'`, 'NOT_AN_ADMIN'],
    ['who was disabled', `status = 'DISABLED'`, 'USER_DISABLED'],
  ])('B5: an admin %s gets 403 although the token is valid', async (_, change, reason) => {
    const chidi = await newAdmin();
    expect((await call(chidi, 'GET', '/access/admin')).status).toBe(200);
    await owner.query(`UPDATE users SET ${change} WHERE id = $1`, [chidi.userId]);
    const reply = await call(chidi, 'GET', '/access/admin');
    expect(reply).toMatchObject(FORBIDDEN);
    expect(await auditOf(reply)).toEqual(deniedRoute(chidi, reason, 'GET /access/admin'));
  });

  test('a token from before the user became an admin does not reach admin routes', async () => {
    const chidi = await newAdmin();
    const reply = await call({ ...chidi, role: 'CUSTOMER' }, 'GET', '/access/admin');
    expect(reply).toMatchObject(FORBIDDEN);
    expect(await auditOf(reply)).toEqual(deniedRoute(chidi, 'WRONG_ROLE', 'GET /access/admin'));
  });

  const statusOf = async (id: string) =>
    (await admin.query<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [id])).rows[0].status;

  test.each([
    ['disabled', `status = 'DISABLED'`, 'USER_DISABLED'],
    ['stripped of the role', `role = 'CUSTOMER'`, 'NOT_AN_ADMIN'],
  ])('B6: an admin %s while a write waits for a lock gets 403, and nothing is written', async (_, change, reason) => {
    const [chidi, account] = [await newAdmin(), await openAccount(admin, ada.userId)];
    let waiting: Promise<Reply> | undefined;
    try {
      await inTransaction(holder, async () => {
        await holder.query('SELECT FROM accounts WHERE id = $1 FOR UPDATE', [account]);
        waiting = call(chidi, 'POST', `/access/admin/accounts/${account}/freeze`);
        await untilWaiting(admin, 1); // it has passed the guard and is inside its transaction
        await owner.query(`UPDATE users SET ${change} WHERE id = $1`, [chidi.userId]);
      });
    } finally {
      await waiting?.catch(() => undefined);
    }
    const reply = await waiting!;
    expect(reply).toMatchObject(FORBIDDEN);
    expect(await statusOf(account)).toBe('ACTIVE');
    expect(await auditOf(reply)).toEqual([{
      actor_type: 'USER', actor_id: chidi.userId, action: 'account.freeze', resource_type: 'account', resource_id: account,
      outcome: 'DENIED', metadata: { reason: 'a test', refusal: reason }, ip: '127.0.0.1',
    }]);

    // Control: an admin who stays active gets through the same write.
    const done = await call(await newAdmin(), 'POST', `/access/admin/accounts/${account}/freeze`);
    expect(done.status).toBe(200);
    expect(await statusOf(account)).toBe('FROZEN');
    expect(await auditOf(done)).toMatchObject([{ outcome: 'SUCCESS' }]);
  });

  test('the check inside a transaction refuses a stricter isolation level, where it would see old data', async () => {
    const account = await openAccount(admin, ada.userId);
    api.app.get(FreezeService).atStart = (tx) => tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ`;
    const reply = await call(await newAdmin(), 'POST', `/access/admin/accounts/${account}/freeze`);
    expect(reply.status).toBe(500);
    expect(await statusOf(account)).toBe('ACTIVE');
    expect(JSON.stringify(api.logs('request failed').filter((line) => line.requestId === reply.requestId))).toContain('READ COMMITTED');
  });

  test('B7: someone else\'s account and a missing one get identical responses, and rows with their own reason', async () => {
    const account = await openAccount(admin, ada.userId);
    const missing = randomUUID();
    const own = await call(ada, 'GET', `/access/accounts/${account.toUpperCase()}`);
    // Exactly these fields: anything that can change, such as the status, must be read under the lock.
    expect([own.status, own.body]).toEqual([200, { id: account, ownerId: ada.userId, currency: 'NGN' }]);
    expect(await auditOf(own)).toEqual([]);

    const replies = [];
    for (const [id, reason] of [[account, 'NOT_OWNER'], [missing, 'NOT_FOUND']]) {
      const reply = await call(bola, 'GET', `/access/accounts/${id}`, `same-${randomUUID().slice(0, 8)}`);
      expect(await auditOf(reply)).toEqual([{
        actor_type: 'USER', actor_id: bola.userId, action: 'account.access', resource_type: 'account', resource_id: id,
        outcome: 'DENIED', metadata: { reason }, ip: '127.0.0.1',
      }]);
      const headers = [...reply.headers].filter(([name]) => !['date', 'x-request-id', 'etag'].includes(name));
      replies.push({ status: reply.status, headers, text: reply.text.replace(reply.requestId!, 'id') });
    }
    expect(replies[0]).toMatchObject({ status: 404, text: expect.stringContaining('"ACCOUNT_NOT_FOUND"') as unknown });
    expect(replies[1]).toEqual(replies[0]);
  });

  test.each<[string, (own: string) => string, 'OWN' | 'ACCOUNT_NOT_FOUND' | 'VALIDATION_FAILED']>([
    ['the caller\'s own account', (own) => own, 'OWN'],
    ['someone else\'s account', (own) => own, 'ACCOUNT_NOT_FOUND'],
    ['a missing account', () => randomUUID(), 'ACCOUNT_NOT_FOUND'],
    ['a malformed id', () => 'x', 'VALIDATION_FAILED'],
  ])('B7a: requireOwned inside a transaction throws for %s, without a query or an audit row', async (_, idOf, outside) => {
    const own = await openAccount(admin, ada.userId);
    const [caller, id] = [outside === 'ACCOUNT_NOT_FOUND' ? bola : ada, idOf(own)];
    const requireOwned = () =>
      api.app.get(AccountAccess, { strict: false }).requireOwned(caller, id).catch((error: Error & { code?: string }) => error);
    const auditCount = async () => (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs')).rows[0].n;
    const before = await auditCount();
    const connect = jest.spyOn(CheckedPool.prototype, 'connect');
    try {
      const result = await api.app.get(TransactionRunner, { strict: false }).run(async (tx) => {
        await tx.$queryRaw`SELECT 1`; // the transaction has its connection
        connect.mockClear();
        const answer = await requireOwned();
        expect(connect).not.toHaveBeenCalled(); // any query outside the transaction needs another connection
        return answer;
      });
      expect(result).toMatchObject({ message: 'AccountAccess.requireOwned was called inside an open transaction' });
      expect(await auditCount()).toBe(before);

      // Control: the same call after the transaction works as before, and its query is seen.
      const after: OwnedAccount | { code?: string } = await requireOwned();
      expect(after).toMatchObject(outside === 'OWN' ? { id: own, ownerId: ada.userId } : { code: outside });
      expect(connect.mock.calls.length > 0).toBe(outside !== 'VALIDATION_FAILED');
      expect(await auditCount()).toBe(before + (outside === 'ACCOUNT_NOT_FOUND' ? 1 : 0));
    } finally {
      connect.mockRestore();
    }
  });

  test('a malformed account id gets 400 and no audit row', async () => {
    const reply = await call(ada, 'GET', '/access/accounts/secret-1');
    expect(reply).toMatchObject({ status: 400, body: { code: 'VALIDATION_FAILED' } });
    expect(reply.text).not.toContain('secret');
    expect(await auditOf(reply)).toEqual([]);
  });
});
