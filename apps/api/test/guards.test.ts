// S6, B8 and B17: the mistakes that the compiler and the linter must refuse.
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import ts from 'typescript';
import { cleanEnv, ROOT } from '../../../db/test/support/server.ts';

const API = join(ROOT, 'apps/api');

/** Type-checks this code as if it were a file of the API, and returns the errors in it. */
function typeErrors(code: string): string[] {
  const file = join(API, 'src/type-probe.ts');
  const { config } = ts.readConfigFile(join(API, 'tsconfig.json'), (path) => ts.sys.readFile(path)) as { config: object };
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, API);
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([file], options, {
    ...host,
    fileExists: (path) => path === file || host.fileExists(path),
    getSourceFile: (path, ...rest) =>
      path === file ? ts.createSourceFile(path, code, ts.ScriptTarget.ES2023) : host.getSourceFile(path, ...rest),
  });
  return program.getSemanticDiagnostics(program.getSourceFile(file)).map((error) => ts.flattenDiagnosticMessageText(error.messageText, '\n'));
}

const using = (body: string) => `
  import { PrismaClient } from '../../../generated/prisma/client.ts';
  import type { AuditService } from './audit/audit.service.ts';
  import type { PrismaService } from './database/prisma.service.ts';
  import type { TransactionRunner } from './database/transaction-runner.ts';
  const event = { actorType: 'SYSTEM', action: 'a', resourceType: 'r' } as const;
  export async function probe(audit: AuditService, prisma: PrismaService, plain: PrismaClient, runner: TransactionRunner) {
    ${body}
  }`;

test('S6: recordSuccess accepts the client from TransactionRunner', () => {
  expect(typeErrors(using('await runner.run((tx) => audit.recordSuccess(tx, event)); void prisma; void plain;'))).toEqual([]);
});

test.each([
  ['PrismaService', 'await audit.recordSuccess(prisma, event);'],
  ['an ordinary PrismaClient', 'await audit.recordSuccess(plain, event);'],
  ['the client of a raw $transaction', 'await prisma.$transaction((tx) => audit.recordSuccess(tx, event));'],
])('S6: recordSuccess with %s does not compile', (_, body) => {
  const errors = typeErrors(using(body));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatch(/\[marker\]/);
});

const usingProof = (body: string) => `
  import type { AccountAccess, OwnedAccount } from './access-control/account-access.ts';
  import type { ActiveAdmin, RoleCheck } from './access-control/role-check.ts';
  import type { Caller } from './auth/access-tokens.ts';
  import type { Tx } from './database/transaction-runner.ts';
  declare function debit(account: OwnedAccount): void;
  declare function deposit(admin: ActiveAdmin): void;
  export async function probe(access: AccountAccess, roles: RoleCheck, tx: Tx, caller: Caller) {
    ${body}
  }`;

test('B8: the results of requireOwned and requireActiveAdmin are accepted', () => {
  const body = `debit(await access.requireOwned(caller, 'x')); deposit(await roles.requireActiveAdmin(tx, caller));`;
  expect(typeErrors(usingProof(body))).toEqual([]);
});

test.each([
  ['a plain account where OwnedAccount is needed', `debit({ id: 'x', ownerId: caller.userId, currency: 'NGN' }); void access; void roles; void tx;`],
  ['a caller where ActiveAdmin is needed', 'deposit(caller); void access; void roles; void tx;'],
])('B8: %s does not compile', (_, body) => {
  const errors = typeErrors(usingProof(body));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatch(/\[marker\]/);
});

test('B8: the status of an OwnedAccount cannot be read, because it may be out of date', () => {
  const errors = typeErrors(usingProof(`(await access.requireOwned(caller, 'x')).status; void roles; void tx; void debit; void deposit;`));
  expect(errors).toEqual([expect.stringContaining("'status' does not exist")]);
});

const usingAdminWrites = (steps: string) => `
  import type { AdminWrites } from './access-control/admin-writes.ts';
  import type { ActiveAdmin } from './access-control/role-check.ts';
  import type { Caller } from './auth/access-tokens.ts';
  import type { Tx } from './database/transaction-runner.ts';
  declare function read(tx: Tx): Promise<{ status: string }>;
  declare function deposit(tx: Tx, admin: ActiveAdmin): Promise<{ changed: boolean; result: string }>;
  export const probe = (writes: AdminWrites, caller: Caller): Promise<string> =>
    writes.run(caller, { action: 'a', resourceType: 'r', adminReason: 'x' }, { ${steps} });
  export const unused = [read, deposit];`;

test('B17: a write that passes on the ActiveAdmin it received compiles', () => {
  const steps = 'lock: (tx) => read(tx), write: (tx, admin, locked) => deposit(tx, admin).then((done) => ({ ...done, result: locked.status }))';
  expect(typeErrors(usingAdminWrites(steps))).toEqual([]);
});

test.each([
  ['write without an ActiveAdmin', 'lock: (tx) => read(tx), write: (tx) => deposit(tx, caller)', /\[marker\]/],
  ['a lock that expects to receive one', 'lock: (tx: Tx, admin: ActiveAdmin) => deposit(tx, admin), write: (tx, admin) => deposit(tx, admin)', /Target signature provides too few arguments/],
])('B17: %s does not compile', (_, steps, message) => {
  const errors = typeErrors(usingAdminWrites(steps));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatch(message);
});

test('a route\'s mark on a class does not compile', () => {
  const marks = ['Public', 'CustomerOnly', 'AdminOnly'];
  const code = (body: (mark: string) => string) =>
    `import { ${marks.join(', ')} } from './access-control/route-audience.ts'; ${marks.map(body).join('\n')}`;
  expect(typeErrors(code((mark) => `export class A${mark} { @${mark}() read() {} }`))).toEqual([]);
  const errors = typeErrors(code((mark) => `@${mark}() export class A${mark} {}`));
  expect(errors.filter((error) => error.includes('class decorator'))).toHaveLength(marks.length);
});

/** Lints this code as if it were the content of an existing file. */
async function lintErrors(file: string, code: string): Promise<{ line: number; message: string }[]> {
  const child = spawn(
    process.execPath,
    [join(ROOT, 'node_modules/eslint/bin/eslint.js'), '--stdin', '--stdin-filename', join(ROOT, file), '--format=json'],
    { cwd: ROOT, env: cleanEnv(), stdio: ['pipe', 'pipe', 'inherit'] },
  );
  let output = '';
  child.stdout.on('data', (chunk) => (output += String(chunk)));
  child.stdin.end(code);
  await new Promise((resolve) => child.on('close', resolve));
  const [result] = JSON.parse(output) as { messages: { ruleId: string; line: number; message: string }[] }[];
  return result.messages.filter((message) => message.ruleId === 'no-restricted-syntax').map(({ line, message }) => ({ line, message }));
}

// One form on each line, checked together because starting ESLint takes seconds.
const FORMS = [
  'p.$transaction([]);',
  `p['$transaction']([]);`,
  'p[`$transaction`]([]);',
  'const { $transaction: open } = p; open([]);',
];

test('S6: every way to reach $transaction fails lint, except in TransactionRunner', async () => {
  const code = ['declare const p: any;', ...FORMS].join('\n');
  const [elsewhere, runner] = await Promise.all([
    lintErrors('apps/api/src/audit/audit.service.ts', code),
    lintErrors('apps/api/src/database/transaction-runner.ts', code),
  ]);
  const message = 'Use TransactionRunner.run instead of $transaction.';
  expect(elsewhere).toEqual(FORMS.map((_, i) => ({ line: i + 2, message })));
  expect(runner).toEqual([]);
});
