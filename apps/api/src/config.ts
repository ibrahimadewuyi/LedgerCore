import { isIP } from 'node:net';
import { z } from 'zod';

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
} as const;

export interface Config {
  environment: 'development' | 'ci' | 'production';
  /** The address to listen on. */
  host: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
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
  };
  if (problems.length > 0) throw new ConfigurationError(problems.join('; '));
  return config;
}
