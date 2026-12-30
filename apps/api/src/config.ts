import { z } from 'zod';

const url = (...protocols: string[]) => (value: string) => {
  const parsed = URL.parse(value);
  return parsed !== null && protocols.includes(parsed.protocol) && parsed.hostname !== '';
};

// Every variable the API reads. The owner's and administrator's are not here on purpose.
const VARIABLES = {
  LEDGERCORE_ENV: {
    schema: z.enum(['development', 'ci', 'production']),
    expected: 'development, ci or production',
  },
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
    port: read('API_PORT'),
    databaseUrl: read('API_DATABASE_URL'),
    redisUrl: read('REDIS_URL'),
  };
  if (problems.length > 0) throw new ConfigurationError(problems.join('; '));
  return config;
}
