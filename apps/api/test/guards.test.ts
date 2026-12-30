// S6: the mistakes that the compiler and the linter must refuse.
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
