// Starts the API: inside the test with extra controllers, or as the real compiled process.
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import type { INestApplication, ModuleMetadata } from '@nestjs/common';
import { cleanEnv, ROOT } from '../../../../db/test/support/server.ts';
import { AccessControlModule } from '../../src/access-control/access-control.module.ts';
import { AppModule } from '../../src/app.module.ts';
import { AuditModule } from '../../src/audit/audit.module.ts';
import type { Config } from '../../src/config.ts';
import { createApp } from '../../src/create-app.ts';
import { DatabaseModule } from '../../src/database/database.module.ts';
import { createLogger } from '../../src/logging/logger.ts';

/** Nothing listens on port 1, so Redis is down unless a test starts one. */
export const NO_REDIS = 'redis://127.0.0.1:1';

/**
 * The tests connect from here, and the API trusts it as a proxy. So a test can be many clients with an address
 * each, as in production, and the limits stay as they are.
 */
export const LOCAL = '127.0.0.1';

const { privateKey } = generateKeyPairSync('ed25519');
/** Signs the tokens of every API this file starts. */
export const JWT = { privateKey, issuer: 'test-issuer', audience: 'test-audience' };
export const JWT_VARIABLES = {
  JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  JWT_ISSUER: JWT.issuer,
  JWT_AUDIENCE: JWT.audience,
};

export type LogLine = Record<string, unknown> & { level: string; msg: string };
const parse = (text: string) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogLine);

export interface Reply {
  status: number;
  headers: Headers;
  requestId: string | null;
  body: Record<string, unknown>;
  text: string;
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  requestId?: string;
  raw?: string;
  headers?: Record<string, string>;
}

export class RunningApi {
  readonly url: string;

  constructor(readonly app: INestApplication, private readonly output: string[]) {
    const { port } = (app.getHttpServer() as { address(): AddressInfo }).address();
    this.url = `http://127.0.0.1:${port}`;
  }

  /** Everything logged so far, as written. */
  logText = () => this.output.join('');
  logs = (msg?: string) => parse(this.logText()).filter((line) => msg === undefined || line.msg === msg);

  request(path: string, options: RequestOptions = {}): Promise<Reply> {
    return send(this.url + path, options);
  }

  close = () => closeApp(this.app);
}

/**
 * After this, the Redis client's last retry timer can still run for about two seconds. The real process
 * just exits; here Jest would report a leak, so wait for it.
 */
async function closeApp(app: INestApplication): Promise<void> {
  await app.close();
  await new Promise((resolve) => setTimeout(resolve, 2_300));
}

export async function send(url: string, options: RequestOptions = {}): Promise<Reply> {
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const response = await fetch(url, {
    method: options.method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...options.headers,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(options.requestId !== undefined && { 'X-Request-Id': options.requestId }),
    },
    body,
  });
  const text = await response.text();
  return {
    status: response.status, headers: response.headers, requestId: response.headers.get('x-request-id'), text,
    body: (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>,
  };
}

export async function startApi(
  databaseUrl: string,
  extra: Pick<ModuleMetadata, 'controllers' | 'providers'> = {},
  redisUrl = NO_REDIS,
  trustedProxies = [LOCAL],
  environment: Config['environment'] = 'ci',
): Promise<RunningApi> {
  const output: string[] = [];
  const logger = createLogger({ write: (line) => void output.push(line) });
  const config = { environment, host: '127.0.0.1', port: 0, databaseUrl, redisUrl, trustedProxies, jwt: JWT };
  class TestModule {}
  const app = await createApp(
    { module: TestModule, imports: [AppModule.register(config, logger), DatabaseModule, AuditModule, AccessControlModule], ...extra },
    config,
    logger,
  );
  try {
    await app.listen(config.port, config.host);
  } catch (error) {
    await closeApp(app); // it did not start, but its clients are open
    throw error;
  }
  return new RunningApi(app, output);
}

/**
 * Runs the compiled API as `npm run api:start` does, with only these variables of ours.
 *
 * Its output comes through a pipe, so a line can arrive after the HTTP reply that followed it, and even after
 * the process has exited. Wait for a line with `logged`; claim that something is absent only after `ended`.
 */
export function spawnApi(variables: Record<string, string | undefined>, root = ROOT) {
  const child = spawn(process.execPath, [join(root, 'apps/api/dist/apps/api/src/main.js')], {
    env: { ...cleanEnv(), ...JWT_VARIABLES, TRUSTED_PROXIES: LOCAL, ...variables },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const text = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8').on('data', (chunk) => (text.stdout += String(chunk)));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (text.stderr += String(chunk)));
  let closed: { code: number | null } | undefined;
  child.on('close', (code) => (closed = { code })); // unlike "exit", this waits for the end of both streams

  // While the process runs, the last line can be incomplete. Afterwards everything must be a log line.
  const lines = (stream: string) => parse(closed ? stream : stream.slice(0, stream.lastIndexOf('\n') + 1));
  const logs = (msg?: string) =>
    [...lines(text.stdout), ...lines(text.stderr)].filter((line) => msg === undefined || line.msg === msg);
  return {
    child,
    output: () => text.stdout + text.stderr,
    logs,
    /** Waits for this message, and returns every line that has it. */
    async logged(msg: string): Promise<LogLine[]> {
      await eventually(`"${msg}" is logged`, () => logs(msg).length > 0 || closed !== undefined);
      return logs(msg);
    },
    /** Waits until the process has exited and all its output has arrived, and returns the exit code. */
    async ended(): Promise<number | null> {
      await eventually('the API exits', () => closed !== undefined);
      return closed!.code;
    },
  };
}

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.on('listening', resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Repeats until the condition holds, or fails after the deadline. */
export async function eventually(what: string, condition: () => Promise<boolean> | boolean, milliseconds = 20_000) {
  const deadline = Date.now() + milliseconds;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
