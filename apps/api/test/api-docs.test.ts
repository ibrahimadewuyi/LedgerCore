// S1 to S10: the development page, and that it describes the API as it is.
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeWithDatabase } from '../../../db/test/support/database.ts';
import { ROOT } from '../../../db/test/support/server.ts';
import { RouteAudienceCheck } from '../src/access-control/route-audience-check.ts';
import { AccountsModule } from '../src/accounts/accounts.module.ts';
import { AppModule } from '../src/app.module.ts';
import type { Config } from '../src/config.ts';
import { createApp } from '../src/create-app.ts';
import { createLogger } from '../src/logging/logger.ts';
import { AccountsClient, REASON } from './support/accounts.ts';
import { freePort, JWT, NO_REDIS, type Reply, type RunningApi, spawnApi, startApi } from './support/api.ts';
import { AuthClient, PASSWORD } from './support/auth.ts';
import { exampleOf, invalidParts, mismatches, type OpenApi, operationsOf, schemaOf } from './support/openapi.ts';
import { PROBE } from './support/probe.ts';

const NO_DATABASE = 'postgresql://ledgercore_api:unused@127.0.0.1:1/ledgercore';
const start = (environment: Config['environment'], databaseUrl = NO_DATABASE, extra = {}) =>
  startApi(databaseUrl, extra, NO_REDIS, undefined, environment);

const statusOf = async (url: string) => (await fetch(url)).status;
const documentOf = async (api: RunningApi) => (await (await fetch(`${api.url}/docs-json`)).json()) as OpenApi;

describe('the page', () => {
  let api: RunningApi;
  let document: OpenApi;
  let files: string[];
  beforeAll(async () => {
    api = await start('development');
    document = await documentOf(api);
    const page = await (await fetch(`${api.url}/docs`)).text();
    files = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map(([, file]) => new URL(file, `${api.url}/docs`).pathname);
  });
  afterAll(() => api.close());

  test('S1: in development it is there with its scripts and the document, but without YAML', async () => {
    expect(files).toEqual(expect.arrayContaining(['/docs/swagger-ui-bundle.js', '/docs/swagger-ui-init.js', '/docs/swagger-ui.css']));
    for (const path of ['/docs', '/docs-json', ...files]) expect([path, await statusOf(api.url + path)]).toEqual([path, 200]);
    expect(await statusOf(`${api.url}/docs-yaml`)).toBe(404);
  });

  test('S1: the page does not keep the token after a reload', async () => {
    const script = await (await fetch(`${api.url}/docs/swagger-ui-init.js`)).text();
    const [, json] = /let options = (\{.*?\n\});/s.exec(script)!;
    const options = JSON.parse(json) as { swaggerDoc: OpenApi; customOptions: { persistAuthorization?: boolean } };
    expect(options.swaggerDoc).toEqual(document); // so these really are the page's options
    expect(options.customOptions.persistAuthorization ?? false).toBe(false);
  });

  test.each(['ci', 'production'] as const)('S2: in %s nothing of it is there', async (environment) => {
    const other = await start(environment);
    try {
      for (const path of ['/docs', '/docs/', '/docs-json', '/docs-yaml', ...files]) {
        expect([path, await statusOf(other.url + path)]).toEqual([path, 404]);
      }
    } finally {
      await other.close();
    }
  });

  test('S6: each route has the label of its mark, and asks for a token unless it is public', () => {
    const labels = { PUBLIC: ['Public'], CUSTOMER: ['Customer'], ADMIN: ['Admin'] };
    const marked = api.app.get(RouteAudienceCheck, { strict: false }).routes()
      .map(({ route, audiences: [audience] }) => [route, [labels[audience], audience === 'PUBLIC' ? [] : [{ bearer: [] }]]]);
    const described = [...operationsOf(document)].map(([route, { tags, security }]) => [route, [tags, security]]);
    expect(Object.fromEntries(described)).toEqual(Object.fromEntries(marked));
    expect(document.components.securitySchemes.bearer).toMatchObject({ type: 'http', scheme: 'bearer' });
  });

  test('S9: the document is valid OpenAPI 3.1', () => {
    expect(invalidParts(document)).toEqual([]);
  });

  type Breakage = (document: OpenApi) => void;
  test.each<[string, Breakage]>([
    ['the version is not 3.1', (d) => (d.openapi = '3.0.0')],
    ['GET /accounts/:id does not describe its parameters', (d) => (d.paths['/accounts/{id}'].get.parameters = [])],
    ['GET /accounts uses the unknown security scheme other', (d) => (d.paths['/accounts'].get.security = [{ other: [] }])],
    ['GET /accounts 200 has no description', (d) => delete (d.paths['/accounts'].get.responses['200'] as { description?: string }).description],
    ['POST /accounts body has an unknown $schema', (d) => Object.assign(schemaOf(d.paths['/accounts'].post.requestBody)!, { $schema: 'x' })],
  ])('S9, control: the check finds that %s', (problem, breakIt) => {
    const broken = structuredClone(document);
    breakIt(broken);
    expect(invalidParts(broken)).toEqual([problem]);
  });
});

describe('a table that does not match the routes stops the start-up in development', () => {
  const failure = (started: Promise<RunningApi>) =>
    started.then((api) => api.close().then(() => 'it started'), (error: Error) => error.message);

  test('S5: a route without an entry is named', async () => {
    expect(await failure(start('development', NO_DATABASE, PROBE))).toBe(
      'api-docs.ts must describe every route: POST /probe/transfers has no entry; POST /probe/users has no entry; GET /probe/read has no entry',
    );
  });

  test('S5: an entry without a route is named', async () => {
    const logger = createLogger({ write: () => undefined });
    const config: Config = {
      environment: 'development', host: '127.0.0.1', port: 0, databaseUrl: NO_DATABASE, redisUrl: NO_REDIS, trustedProxies: [], jwt: JWT,
    };
    const whole = AppModule.register(config, logger);
    const withoutAccounts = { ...whole, imports: whole.imports!.filter((module) => module !== AccountsModule) };
    const message = await createApp(withoutAccounts, config, logger).then(() => 'it started', (error: Error) => error.message);
    expect(message).toMatch(/^api-docs\.ts must describe every route: /);
    expect(message.match(/\S+ \S+(?= has an entry but no route)/g)).toEqual([
      'POST /accounts', 'GET /accounts', 'GET /accounts/:id',
      'POST /admin/accounts/:id/freeze', 'POST /admin/accounts/:id/unfreeze', 'POST /admin/accounts/:id/close',
    ]);
  });
});

describe('the package', () => {
  test('S3: only api-docs.ts imports Swagger, and only createApp loads it, with import()', () => {
    const src = join(ROOT, 'apps/api/src');
    const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
    const containing = (pattern: RegExp) => sources.filter((file) => pattern.test(readFileSync(join(src, file), 'utf8')));
    expect(containing(/@nestjs\/swagger/)).toEqual(['api-docs/api-docs.ts']);
    expect(containing(/['"`][^'"`]*\/api-docs(\.ts|\.js)?['"`]/)).toEqual(['create-app.ts']);
    expect(containing(/(from|import)\s*['"`][^'"`]*\/api-docs(\.ts|\.js)?['"`]/)).toEqual([]);
  });

  test('S3: Swagger is only a development package, and its usage reports are off', () => {
    const files = ['package.json', ...readdirSync(join(ROOT, 'apps')).map((app) => `apps/${app}/package.json`)]
      .filter((file) => existsSync(join(ROOT, file)));
    const packages = files.map((file) => [file, JSON.parse(readFileSync(join(ROOT, file), 'utf8')) as Record<string, object>] as const);
    const listed = packages.flatMap(([file, content]) =>
      Object.keys(content).filter((key) => '@nestjs/swagger' in Object(content[key])).map((key) => `${file} ${key}`));
    expect(listed).toEqual(['apps/api/package.json devDependencies']);
    expect(packages[0][1].scarfSettings).toEqual({ enabled: false });
  });

  describe('S4: the compiled API where Swagger is not installed', () => {
    let root: string;
    let api: ReturnType<typeof spawnApi> | undefined;
    // A copy outside the repository, whose node_modules links to every package except Swagger.
    beforeAll(() => {
      root = mkdtempSync(join(tmpdir(), 'lc-test-'));
      cpSync(join(ROOT, 'apps/api/dist'), join(root, 'apps/api/dist'), { recursive: true });
      cpSync(join(ROOT, 'apps/api/package.json'), join(root, 'apps/api/package.json'));
      const packages = join(ROOT, 'node_modules');
      mkdirSync(join(root, 'node_modules/@nestjs'), { recursive: true });
      for (const name of [...readdirSync(packages), ...readdirSync(join(packages, '@nestjs')).map((name) => `@nestjs/${name}`)]) {
        if (name !== '@nestjs' && name !== '@nestjs/swagger') symlinkSync(join(packages, name), join(root, 'node_modules', name));
      }
    });
    afterEach(() => api?.child.kill('SIGKILL'));
    afterAll(() => rmSync(root, { recursive: true }));

    const run = async (environment: Config['environment']) => {
      const port = await freePort();
      api = spawnApi({
        LEDGERCORE_ENV: environment, API_HOST: '127.0.0.1', API_PORT: String(port), API_DATABASE_URL: NO_DATABASE, REDIS_URL: NO_REDIS,
      }, root);
      return { api, url: `http://127.0.0.1:${port}` };
    };

    test('starts in production, without the page', async () => {
      const { api, url } = await run('production');
      expect(await api.logged('the API is listening')).toMatchObject([{ environment: 'production' }]);
      expect([await statusOf(`${url}/health/live`), await statusOf(`${url}/docs`)]).toEqual([200, 404]);
    });

    test('does not start in development, and says why', async () => {
      const { api } = await run('development');
      expect(await api.ended()).toBe(1);
      expect(api.logs('the API stopped')).toMatchObject([{
        level: 'fatal', error: { code: 'ERR_MODULE_NOT_FOUND', message: expect.stringContaining(`'@nestjs/swagger'`) as unknown },
      }]);
    });
  });
});

describeWithDatabase('the description and the real API', (db) => {
  let api: RunningApi;
  let accounts: AccountsClient;
  let auth: AuthClient;
  let document: OpenApi;
  beforeAll(async () => {
    api = await start('development', db.server.url('ledgercore_api', db.name));
    accounts = new AccountsClient(api, await db.connect());
    auth = new AuthClient((path, options) => api.request(path, options));
    document = await documentOf(api);
  });
  afterAll(() => api.close());

  test('S7: the described bodies accept and refuse what the API does', async () => {
    const [customer, chidi] = [await accounts.newCustomer(), await accounts.newAdmin()];
    const id = await accounts.newAccount(customer, 'USD');
    const { email } = await auth.newUser();
    const tooLong = `a@${'b'.repeat(249)}.com`; // otherwise a valid address, of 255 characters
    const change = (action: 'freeze' | 'unfreeze' | 'close') => ({
      send: (body: object) => accounts.change(chidi, action, id, body), good: { reason: REASON }, bad: [{}, { reason: '' }, { reason: 'x'.repeat(201) }],
    });
    const cases: Record<string, { send: (body: object) => Promise<Reply>; good: object; bad: object[] }> = {
      'POST /auth/register': {
        send: (body) => auth.register(body),
        good: { email: `${randomUUID()}@example.test`, password: PASSWORD },
        bad: [{ email }, { email: tooLong, password: PASSWORD }, { email: 'b@example.test', password: 'x'.repeat(11) }],
      },
      'POST /auth/login': {
        send: (body) => api.request('/auth/login', { body }),
        good: { email, password: PASSWORD },
        bad: [{ password: PASSWORD }, { email: tooLong, password: PASSWORD }, { email, password: '' }],
      },
      'POST /accounts': {
        send: (body) => accounts.call(customer, 'POST', '/accounts', body), good: { currency: 'NGN' }, bad: [{}, { currency: 'ngn' }, { currency: 566 }],
      },
      'POST /admin/accounts/:id/freeze': change('freeze'),
      'POST /admin/accounts/:id/unfreeze': change('unfreeze'),
      'POST /admin/accounts/:id/close': change('close'),
    };
    const described = new Map([...operationsOf(document)].filter(([, { requestBody }]) => requestBody));
    expect([...described.keys()].sort()).toEqual(Object.keys(cases).sort());
    for (const [route, { send, good, bad }] of Object.entries(cases)) {
      const { required, ...body } = described.get(route)!.requestBody!;
      expect([route, required, mismatches(schemaOf(body)!, good)]).toEqual([route, true, []]);
      expect([route, (await send(good)).status < 300]).toEqual([route, true]);
      for (const refused of [{ ...good, extra: 1 }, ...bad]) {
        expect([route, refused, mismatches(schemaOf(body)!, refused)]).not.toEqual([route, refused, []]);
        expect([route, refused, (await send(refused)).status]).toEqual([route, refused, 400]);
      }
    }
  });

  test('S10: every described body has an example, and the API accepts it', async () => {
    const callers = { Customer: await accounts.newCustomer(), Admin: await accounts.newAdmin() };
    const id = await accounts.newAccount(callers.Customer, 'USD');
    const withBody = [...operationsOf(document)].filter(([, { requestBody }]) => requestBody);
    expect(withBody).not.toEqual([]); // S7 has the list
    // In the order of the page: register comes before login, and freeze before unfreeze and close.
    for (const [route, { tags: [label], requestBody }] of withBody) {
      const example = exampleOf(requestBody);
      expect([route, example]).toEqual([route, expect.any(Object)]);
      expect([route, mismatches(schemaOf(requestBody)!, example)]).toEqual([route, []]);
      const [method, path] = route.replace(':id', id).split(' ');
      const { status, text } = label === 'Public'
        ? await api.request(path, { method, body: example })
        : await accounts.call(callers[label as keyof typeof callers], method, path, example);
      expect([route, text, status < 300]).toEqual([route, text, true]);
    }
  });

  test('S8: every success reply has a described status and exactly the described body, and there are no others', async () => {
    const [customer, chidi] = [await accounts.newCustomer(), await accounts.newAdmin()];
    const user = await auth.newUser();
    const session = await auth.newSession(user.email);
    const id = await accounts.newAccount(customer, 'USD');
    const withoutDatabase = await start('development');
    const replies: [string, Reply][] = [];
    try {
      replies.push(
        ['POST /auth/register', await auth.register({ email: `${randomUUID()}@example.test`, password: PASSWORD })],
        ['POST /auth/login', await auth.login(user.email)],
        ['POST /auth/refresh', await auth.refresh(session)],
        ['POST /auth/logout', await auth.logout(session)],
        ['GET /health/live', await api.request('/health/live')],
        ['GET /health/ready', await api.request('/health/ready')],
        ['GET /health/ready', await withoutDatabase.request('/health/ready')],
        ['POST /accounts', await accounts.open(customer, 'NGN')],
        ['POST /accounts', await accounts.open(customer, 'NGN')],
        ['GET /accounts', await accounts.list(customer)],
        ['GET /accounts/:id', await accounts.get(customer, id)],
        ['POST /admin/accounts/:id/freeze', await accounts.change(chidi, 'freeze', id)],
        ['POST /admin/accounts/:id/unfreeze', await accounts.change(chidi, 'unfreeze', id)],
        ['POST /admin/accounts/:id/close', await accounts.change(chidi, 'close', id)],
      );
    } finally {
      await withoutDatabase.close();
    }
    const operations = operationsOf(document);
    const described = [...operations].flatMap(([route, { responses }]) =>
      Object.keys(responses).filter((status) => status !== 'default').map((status) => `${route} ${status}`));
    expect(replies.map(([route, { status }]) => `${route} ${status}`).sort()).toEqual(described.sort());
    expect((await accounts.list(customer)).body).toHaveLength(2); // so the list above was not empty

    for (const [route, { status, text, headers }] of replies) {
      const schema = schemaOf(operations.get(route)!.responses[status]);
      if (!schema) {
        expect([route, text]).toEqual([route, '']);
        continue;
      }
      expect(headers.get('content-type')).toMatch(/^application\/json\b/);
      expect([route, status, mismatches(schema, JSON.parse(text))]).toEqual([route, status, []]);
    }
  });

  test('S8: every route describes the error body that the API sends', async () => {
    const errors = [
      await api.request('/accounts'), // 401
      await api.request('/auth/login', { body: {} }), // 400
      await accounts.get(await accounts.newCustomer(), randomUUID()), // 404
    ];
    expect(errors.map(({ status }) => status)).toEqual([401, 400, 404]);
    for (const [route, { responses }] of operationsOf(document)) {
      for (const { body } of errors) expect([route, mismatches(schemaOf(responses.default)!, body)]).toEqual([route, []]);
    }
  });
});
