import { createPrivateKey, type KeyObject } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';
import { isProxy } from './client-address.ts';

const url = (...protocols: string[]) => (value: string) => {
  const parsed = URL.parse(value);
  return parsed !== null && protocols.includes(parsed.protocol) && parsed.hostname !== '';
};

const LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
function isHost(value: string): boolean {
  if (isIP(value) !== 0) return true;
  const labels = value.split('.');
  // A name cannot end in a number, so 127.0.0.256 is a mistyped address and not a name.
  return value.length <= 253 && labels.every((label) => LABEL.test(label)) && !/^\d+$/.test(labels.at(-1)!);
}

/** One line of base64, because a PEM file's line breaks do not survive every way of setting a variable. */
function signingKey(value: string): KeyObject | undefined {
  try {
    const key = createPrivateKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'pkcs8' });
    return key.asymmetricKeyType === 'ed25519' ? key : undefined;
  } catch {
    return undefined; // the reason could describe the value
  }
}

const tokenName = { schema: z.string().regex(/^[\x21-\x7e]{1,200}$/), expected: 'up to 200 ASCII characters without spaces' };

// Every variable the API reads. The owner's and administrator's are not here on purpose.
const VARIABLES = {
  LEDGERCORE_ENV: {
    schema: z.enum(['development', 'ci', 'production']),
    expected: 'development, ci or production',
  },
  API_HOST: { schema: z.string().refine(isHost), expected: 'an IP address or a host name' },
  API_PORT: {
    schema: z.string().regex(/^\d{1,5}$/).transform(Number).refine((port) => port >= 1 && port <= 65535),
    expected: 'a port from 1 to 65535',
  },
  API_DATABASE_URL: {
    schema: z.string().refine(url('postgresql:', 'postgres:')),
    expected: 'a postgresql:// URL',
  },
  REDIS_URL: { schema: z.string().refine(url('redis:', 'rediss:')), expected: 'a redis:// URL' },
  TRUSTED_PROXIES: {
    schema: z.string()
      .transform((value) => (value.trim() === 'none' ? [] : value.split(',').map((entry) => entry.trim())))
      .refine((entries) => entries.every(isProxy)),
    expected: 'none, or IP addresses and networks separated by commas, without a network that covers every address',
  },
  JWT_PRIVATE_KEY: {
    schema: z.string().transform((value, context) => {
      const key = signingKey(value);
      if (!key) context.addIssue('invalid');
      return key as KeyObject;
    }),
    expected: 'an Ed25519 key from npm run api:generate-key',
  },
  JWT_ISSUER: tokenName,
  JWT_AUDIENCE: tokenName,
} as const;

export interface Config {
  environment: 'development' | 'ci' | 'production';
  /** The address to listen on. */
  host: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  /** Only these may tell us the caller's address in X-Forwarded-For. Empty if there are none. */
  trustedProxies: string[];
  /** Signs and checks access tokens. */
  jwt: { privateKey: KeyObject; issuer: string; audience: string };
}

export class ConfigurationError extends Error {
  override name = 'ConfigurationError';
}

/** Reads every setting once. The error names each bad variable and never contains a value. */
export function loadConfig(environment: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  function read<Name extends keyof typeof VARIABLES>(name: Name) {
    const value = environment[name];
    const { schema, expected } = VARIABLES[name];
    if (value === undefined || value === '') problems.push(`${name} is not set`);
    const result = schema.safeParse(value);
    if (!result.success && value) problems.push(`${name} is invalid: expected ${expected}`);
    return result.data as z.output<(typeof VARIABLES)[Name]['schema']>;
  }
  const config = {
    environment: read('LEDGERCORE_ENV'),
    host: read('API_HOST'),
    port: read('API_PORT'),
    databaseUrl: read('API_DATABASE_URL'),
    redisUrl: read('REDIS_URL'),
    trustedProxies: read('TRUSTED_PROXIES'),
    jwt: { privateKey: read('JWT_PRIVATE_KEY'), issuer: read('JWT_ISSUER'), audience: read('JWT_AUDIENCE') },
  };
  if (problems.length > 0) throw new ConfigurationError(problems.join('; '));
  return config;
}
