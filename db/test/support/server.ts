// A temporary PostgreSQL server for one test file, started from the project's Compose file under a
// unique project name. Roles are shared across a whole server, so tests never use the developer's.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';

const ROOT = join(__dirname, '../../..');
const ADMIN = 'test_admin';

export interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
}

export function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr.on('data', (chunk) => (stderr += String(chunk)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** Runs the provisioning command directly, so the developer's .env is never read. */
export function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<Result> {
  return run(process.execPath, [join(ROOT, 'db/provision/cli.mts'), ...args], env);
}

/** The current environment without any variable that could point at the developer's own setup. */
export function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(LEDGERCORE_|POSTGRES_|REDIS_|PROVISION_|COMPOSE_|PG)/.test(name),
    ),
  );
}

/** Resolves to the SQLSTATE of a statement or connection that must be refused. */
export async function sqlstate(attempt: Promise<unknown>): Promise<string | undefined> {
  try {
    await attempt;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  throw new Error('expected PostgreSQL to refuse this, but it succeeded');
}

export class TestServer {
  readonly project = `lc-test-${randomBytes(6).toString('hex')}`;
  readonly passwords: Record<string, string> = {
    [ADMIN]: randomBytes(16).toString('hex'),
    ledgercore_owner: randomBytes(16).toString('hex'),
    ledgercore_api: randomBytes(16).toString('hex'),
  };
  readonly env: NodeJS.ProcessEnv = {
    ...cleanEnv(),
    POSTGRES_SUPERUSER: ADMIN,
    POSTGRES_SUPERUSER_PASSWORD: this.passwords[ADMIN],
    POSTGRES_HOST_PORT: '0', // any free port
    REDIS_HOST_PORT: '0',
    REDIS_PASSWORD: randomBytes(16).toString('hex'),
    LEDGERCORE_ENV: 'ci',
    LEDGERCORE_OWNER_PASSWORD: this.passwords.ledgercore_owner,
    LEDGERCORE_API_PASSWORD: this.passwords.ledgercore_api,
    PROVISION_DOCKER_NETWORK: `${this.project}_default`,
    PROVISION_HOST: 'postgres',
    PROVISION_PORT: '5432',
  };
  private port: number | undefined;
  private readonly clients: Client[] = [];

  async compose(...args: string[]): Promise<string> {
    const file = join(ROOT, 'infra/docker-compose.yml');
    const result = await run(
      'docker',
      ['compose', '--env-file', '/dev/null', '-p', this.project, '-f', file, ...args],
      this.env,
    );
    if (result.code !== 0) throw new Error(`docker compose ${args[0]} failed: ${result.stderr}`);
    return result.stdout;
  }

  async start(): Promise<void> {
    await this.compose('up', '-d', '--wait', 'postgres');
    this.port = Number((await this.compose('port', 'postgres', '5432')).trim().split(':').pop());
  }

  /** Removes the container but keeps its volume. */
  async stop(): Promise<void> {
    await Promise.all(this.clients.splice(0).map((client) => client.end()));
    this.port = undefined; // the next start gets a new one
    await this.compose('down');
  }

  async destroy(): Promise<void> {
    await Promise.all(this.clients.splice(0).map((client) => client.end()));
    await this.compose('down', '--volumes');
  }

  /** Connects from the host, where a password is always required. */
  async connect(role = ADMIN, password = this.passwords[role]): Promise<Client> {
    // pg replaces a missing or zero port with 5432, where an unrelated PostgreSQL may listen.
    if (!this.port) throw new Error('this test server has no assigned port; is it started?');
    const client = new Client({
      host: '127.0.0.1',
      port: this.port,
      database: 'ledgercore',
      user: role,
      password,
    });
    await client.connect();
    this.clients.push(client);
    const { rows } = await client.query<{ server_version: string }>('SHOW server_version');
    if (!/^18\.7\b/.test(rows[0].server_version)) {
      throw new Error(`expected PostgreSQL 18.7, reached ${rows[0].server_version}`);
    }
    return client;
  }

  cli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Result> {
    return runCli(args, { ...this.env, ...env });
  }

  /** Runs an operation that must succeed. */
  async cliOk(args: string[], env: NodeJS.ProcessEnv = {}): Promise<Result> {
    const result = await this.cli(args, env);
    if (result.code !== 0) throw new Error(`${args.join(' ')} failed: ${result.stderr}`);
    return result;
  }
}

const OUR_ROLES = `('ledgercore_owner', 'ledgercore_api', 'ledgercore_recon')`;

/** Everything Provision manages, including password hashes and row versions (xmin). */
export async function roleState(admin: Client) {
  const roles = await admin.query<Record<string, unknown>>(
    `SELECT *, xmin::text FROM pg_authid WHERE rolname IN ${OUR_ROLES} ORDER BY rolname`,
  );
  const memberships = await admin.query<Record<string, unknown>>(
    `SELECT roleid::regrole::text AS role, member::regrole::text AS member FROM pg_auth_members
     WHERE roleid::regrole::text IN ${OUR_ROLES} OR member::regrole::text IN ${OUR_ROLES}
     ORDER BY 1, 2`,
  );
  const database = await admin.query<Record<string, unknown>>(
    `SELECT datdba::regrole::text AS owner, datacl::text FROM pg_database WHERE datname = 'ledgercore'`,
  );
  const defaults = await admin.query<Record<string, unknown>>(
    `SELECT defaclrole::regrole::text AS role, defaclnamespace, defaclobjtype, defaclacl::text
     FROM pg_default_acl ORDER BY 1, 2, 3`,
  );
  const settings = await admin.query<Record<string, unknown>>(
    'SELECT * FROM pg_db_role_setting ORDER BY setdatabase, setrole',
  );
  return {
    settings: settings.rows,
    roles: roles.rows,
    memberships: memberships.rows,
    database: database.rows,
    defaults: defaults.rows,
  };
}
