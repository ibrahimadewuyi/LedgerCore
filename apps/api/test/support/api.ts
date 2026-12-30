// Starts the API: inside the test with extra controllers, or as the real compiled process.
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication, ModuleMetadata } from '@nestjs/common';
import { cleanEnv, ROOT } from '../../../../db/test/support/server.ts';
import { AppModule } from '../../src/app.module.ts';
import { AuditModule } from '../../src/audit/audit.module.ts';
import { createApp } from '../../src/create-app.ts';
import { DatabaseModule } from '../../src/database/database.module.ts';
import { createLogger } from '../../src/logging/logger.ts';

/** Nothing listens on port 1, so Redis is down unless a test starts one. */
export const NO_REDIS = 'redis://127.0.0.1:1';

export type LogLine = Record<string, unknown> & { level: string; msg: string };
const parse = (text: string) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as LogLine);

export interface Reply {
  status: number;
  requestId: string | null;
  body: Record<string, unknown>;
  text: string;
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

  async request(path: string, options: { body?: unknown; requestId?: string; raw?: string } = {}): Promise<Reply> {
    const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    const response = await fetch(this.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(options.requestId !== undefined && { 'X-Request-Id': options.requestId }),
      },
      body,
    });
    const text = await response.text();
    return {
      status: response.status, requestId: response.headers.get('x-request-id'), text,
      body: JSON.parse(text) as Record<string, unknown>,
    };
  }

  /**
   * After this, the Redis client's last retry timer can still run for about two seconds. The real process
   * just exits; here Jest would report a leak, so wait for it.
   */
  async close(): Promise<void> {
    await this.app.close();
    await new Promise((resolve) => setTimeout(resolve, 2_300));
  }
}

export async function startApi(
  databaseUrl: string,
  extra: Pick<ModuleMetadata, 'controllers' | 'providers'> = {},
  redisUrl = NO_REDIS,
): Promise<RunningApi> {
  const output: string[] = [];
  const logger = createLogger({ write: (line) => void output.push(line) });
  const config = { environment: 'ci' as const, host: '127.0.0.1', port: 0, databaseUrl, redisUrl };
  class TestModule {}
  const app = await createApp(
    { module: TestModule, imports: [AppModule.register(config, logger), DatabaseModule, AuditModule], ...extra },
    logger,
  );
  await app.listen(config.port, config.host);
  return new RunningApi(app, output);
}

/**
 * Runs the compiled API as `npm run api:start` does, with only these variables of ours.
 *
 * Its output comes through a pipe, so a line can arrive after the HTTP reply that followed it, and even after
 * the process has exited. Wait for a line with `logged`; claim that something is absent only after `ended`.
 */
export function spawnApi(variables: Record<string, string | undefined>) {
  const child = spawn(process.execPath, [join(ROOT, 'apps/api/dist/apps/api/src/main.js')], {
    env: { ...cleanEnv(), ...variables },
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

/** Repeats until the condition holds, or fails after the deadline. */
export async function eventually(what: string, condition: () => Promise<boolean> | boolean, milliseconds = 20_000) {
  const deadline = Date.now() + milliseconds;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
