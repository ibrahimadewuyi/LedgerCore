// Makes a registered user an admin, or undoes it. Runs as ledgercore_owner, because the API may not change a
// role. Design: docs/lld/access-control.md, section 5.
import { Client } from 'pg';

const OWNER = 'ledgercore_owner';
const USAGE = 'usage: npm run admin:grant -- <email> | npm run admin:revoke -- <email>';

type Operation = 'grant' | 'revoke';
const TARGET = { grant: 'ADMIN', revoke: 'CUSTOMER' } as const;

/** A reason not to run, or not to change this user. Its message is shown. */
class Refusal extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function readArguments([operation, email, ...rest]: string[]): { operation: Operation; email: string } {
  if ((operation !== 'grant' && operation !== 'revoke') || !email || rest.length > 0) throw new Refusal(USAGE, 2);
  // Emails are stored in lower case. Only ASCII, because JavaScript turns some other letters into ASCII ones.
  if (!/^[\x21-\x7e]+$/.test(email.trim())) throw new Refusal('this is not an email address', 2);
  return { operation, email: email.trim().toLowerCase() };
}

function databaseUrl(): string {
  const value = process.env.MIGRATION_DATABASE_URL;
  if (!value) throw new Refusal('MIGRATION_DATABASE_URL is not set', 2);
  if (!/^postgres(ql)?:$/.test(URL.parse(value)?.protocol ?? '')) {
    throw new Refusal('MIGRATION_DATABASE_URL is invalid: expected a postgresql:// URL', 2);
  }
  return value;
}

async function requireOwner(client: Client): Promise<void> {
  const { rows } = await client.query<Record<string, string>>(
    `SELECT session_user::text AS session_user, current_user::text AS current_user,
            current_setting('session_replication_role') AS replication`,
  );
  const { session_user, current_user, replication } = rows[0];
  if (session_user !== OWNER || current_user !== OWNER) {
    throw new Refusal(`MIGRATION_DATABASE_URL must connect as ${OWNER}; it is ${session_user}, acting as ${current_user}`, 2);
  }
  // Anything else switches off foreign keys.
  if (replication !== 'origin') throw new Refusal(`session_replication_role is ${replication}, expected origin`, 2);
}

/** Changes the role, ends the user's logins and records it. Returns what to tell the operator. */
async function changeRole(client: Client, operation: Operation, email: string): Promise<string> {
  const role = TARGET[operation];
  // The lock comes first. Opening an account takes the same one, so the reads below see every account.
  const { rows: found } = await client.query<{ id: string }>('SELECT id FROM users WHERE email = $1 FOR NO KEY UPDATE', [email]);
  if (found.length === 0) throw new Refusal('no user has this email; they must register first');
  const { id } = found[0];
  const { rows: [user] } = await client.query<{ role: string; status: string; has_account: boolean }>(
    `SELECT role::text, status::text, EXISTS (SELECT FROM accounts WHERE user_id = users.id) AS has_account
     FROM users WHERE id = $1`, [id],
  );
  if (operation === 'grant' && user.status !== 'ACTIVE') throw new Refusal('this user is disabled');
  if (user.role === role) return `nothing changed: this user already has the role ${role}`;
  // Admins may not transfer or withdraw, so money in their account would be stuck.
  if (operation === 'grant' && user.has_account) throw new Refusal('this user has an account; an admin needs a separate user');

  await client.query('UPDATE users SET role = $2, updated_at = now() WHERE id = $1', [id, role]);
  // So that a stolen customer session cannot become an admin session.
  await client.query('UPDATE refresh_tokens SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
  await client.query(
    `INSERT INTO audit_logs (actor_type, action, resource_type, resource_id, outcome) VALUES ('SYSTEM', $1, 'user', $2, 'SUCCESS')`,
    [`admin.${operation}`, id],
  );
  return `done: this user now has the role ${role} and must log in again`;
}

async function run(): Promise<string> {
  const { operation, email } = readArguments(process.argv.slice(2));
  const client = new Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 10_000 });
  client.on('error', () => undefined); // a lost connection also fails the running query
  try {
    await client.connect();
    await requireOwner(client);
    // The reads after the lock must see what its previous holder committed.
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const message = await changeRole(client, operation, email);
    await client.query('COMMIT');
    return message;
  } finally {
    await client.end().catch(() => undefined); // rolls back what was not committed
  }
}

try {
  console.log(await run());
} catch (error) {
  if (error instanceof Refusal) {
    console.error(error.message);
    process.exitCode = error.exitCode;
  } else {
    // Only the code: a message or a detail could hold a row's values.
    const { code } = error as { code?: string };
    console.error(`failed (${code ?? 'no code'}). Run the command again: repeating it is safe`);
    process.exitCode = 1;
  }
}
