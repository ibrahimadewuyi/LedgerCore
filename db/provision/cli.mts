// Runs one provisioning operation with the psql inside the PostgreSQL image.
// It checks the configuration before connecting; the database logic is in ./sql.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const IMAGE = 'postgres:18.7';
const ENVIRONMENTS = ['development', 'ci', 'production'];
const ROTATABLE_ROLES = ['ledgercore_owner', 'ledgercore_api'];
const USAGE = `usage: cli.mts provision | apply | rotate-password <${ROTATABLE_ROLES.join(' | ')}>`;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) fail(`${name} is not set`);
  return value;
}

// Only the database knows whether a role must be created, so provision.sql reports a missing password.
function optional(name: string): Record<string, string> {
  const value = process.env[name];
  return value ? { [name]: value } : {};
}

// Every environment gets the same roles. The name must still be given, so nobody runs this by accident.
function requireEnvironment(): void {
  const value = required('LEDGERCORE_ENV');
  if (!ENVIRONMENTS.includes(value)) {
    fail(`LEDGERCORE_ENV must be one of ${ENVIRONMENTS.join(', ')}; got "${value}"`);
  }
}

// Values each SQL file reads with \getenv.
function operationInput(operation: string | undefined, args: string[]): Record<string, string> {
  requireEnvironment();
  if (operation === 'provision' && args.length === 0) {
    return {
      ...optional('LEDGERCORE_OWNER_PASSWORD'),
      ...optional('LEDGERCORE_API_PASSWORD'),
    };
  }
  if (operation === 'apply' && args.length === 0) return {};
  if (operation === 'rotate-password' && args.length === 1 && ROTATABLE_ROLES.includes(args[0])) {
    return {
      ROTATE_ROLE: args[0],
      LEDGERCORE_NEW_PASSWORD: required('LEDGERCORE_NEW_PASSWORD'),
    };
  }
  return fail(USAGE);
}

const [operation, ...args] = process.argv.slice(2);
const network = required('PROVISION_DOCKER_NETWORK');
const containerEnv: Record<string, string> = {
  ...operationInput(operation, args),
  PGHOST: required('PROVISION_HOST'),
  PGPORT: required('PROVISION_PORT'),
  PGUSER: required('POSTGRES_SUPERUSER'),
  PGPASSWORD: required('POSTGRES_SUPERUSER_PASSWORD'),
  // Advisory locks are per database, so every run must use this one.
  PGDATABASE: 'ledgercore',
  PGCONNECT_TIMEOUT: '10',
  // The server's 3s lock_timeout is for application queries; a second run may wait longer than that.
  // The fixed search_path stops objects in the owner's schemas from being used by the administrator.
  PGOPTIONS: '-c lock_timeout=60s -c statement_timeout=60s -c search_path=pg_catalog,pg_temp',
};

const result = spawnSync(
  'docker',
  [
    'run', '--rm', '--network', network,
    '--mount', `type=bind,src=${join(import.meta.dirname, 'sql')},dst=/provision,readonly`,
    // "--env NAME" copies the value from the environment, so it never appears in the arguments.
    ...Object.keys(containerEnv).flatMap((name) => ['--env', name]),
    IMAGE,
    'psql', '--no-psqlrc', '--no-password', '--quiet', '--tuples-only', '--no-align',
    '--set=ON_ERROR_STOP=1', '--set=VERBOSITY=terse', '--set=SHOW_CONTEXT=never',
    `--file=/provision/${operation}.sql`,
  ],
  { env: { ...process.env, ...containerEnv }, stdio: ['ignore', 'inherit', 'inherit'] },
);
if (result.error) fail(`could not run docker: ${result.error.message}`);
process.exit(result.status ?? 1);
