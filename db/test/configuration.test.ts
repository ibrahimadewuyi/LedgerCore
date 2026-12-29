import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanEnv, runCli, TestServer } from './support/server';

// The command reaches PostgreSQL only through docker, so a stand-in docker that records its
// arguments proves whether a connection was attempted and what `ps` would show.
let directory: string;
let log: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ledgercore-'));
  log = join(directory, 'docker-calls');
  const docker = join(directory, 'docker');
  writeFileSync(docker, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$DOCKER_CALLS"\n');
  chmodSync(docker, 0o755);
  env = {
    ...cleanEnv(),
    PATH: `${directory}:${process.env.PATH}`,
    DOCKER_CALLS: log,
    LEDGERCORE_ENV: 'ci',
    POSTGRES_SUPERUSER: 'test_admin',
    POSTGRES_SUPERUSER_PASSWORD: 'secret-admin',
    LEDGERCORE_OWNER_PASSWORD: 'secret-owner',
    LEDGERCORE_API_PASSWORD: 'secret-api',
    LEDGERCORE_NEW_PASSWORD: 'secret-new',
    PROVISION_DOCKER_NETWORK: 'none',
    PROVISION_HOST: 'postgres',
    PROVISION_PORT: '5432',
  };
});
afterEach(() => rmSync(directory, { recursive: true }));

test.each([
  ['LEDGERCORE_ENV', undefined],
  ['LEDGERCORE_ENV', ''],
  ['LEDGERCORE_ENV', 'staging'],
  ['POSTGRES_SUPERUSER_PASSWORD', undefined],
])('T9: %s=%s fails without connecting and names the variable', async (name, value) => {
  for (const args of [['provision'], ['apply'], ['rotate-password', 'ledgercore_api']]) {
    const result = await runCli(args, { ...env, [name]: value });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(name);
    expect(existsSync(log)).toBe(false);
  }
});

test.each([[[]], [['drop']], [['rotate-password']], [['rotate-password', 'postgres']]])(
  'arguments %j are refused without connecting',
  async (args) => {
    const result = await runCli(args, env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('usage:');
    expect(existsSync(log)).toBe(false);
  },
);

// Also the control for T9: with complete configuration, docker is called.
test.each([[['provision']], [['rotate-password', 'ledgercore_api']]])(
  'T11: %j passes no secret as a process argument',
  async (args) => {
    expect((await runCli(args, env)).code).toBe(0);
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('psql');
    expect(calls).not.toContain('secret-');
  },
);

test('a test server that is not started refuses to connect instead of trying port 5432', async () => {
  await expect(new TestServer().connect()).rejects.toThrow('no assigned port');
});
