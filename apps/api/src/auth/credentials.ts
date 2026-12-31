import { z } from 'zod';
import { ValidationError } from '../errors/api-error.ts';

// Checked before lowercasing: JavaScript turns some other letters, such as the Kelvin sign, into ASCII ones.
const email = z.string().trim().max(254).regex(/^[\x21-\x7e]+$/).toLowerCase().pipe(z.email());

// Counts characters, not UTF-16 units. A lone half of a pair is refused: Argon2 would see all of them as the same.
const password = (minimum: number) => z.string().regex(new RegExp(`^\\P{Surrogate}{${minimum},128}$`, 'u'));

export const REGISTRATION = z.strictObject({ email, password: password(12) });
/** Without the minimum, so that raising it later locks nobody out. */
export const LOGIN = z.strictObject({ email, password: password(1) });
export type Credentials = z.output<typeof LOGIN>;

/** Names the bad fields, never their values. An unknown property's name is the caller's text, so not that either. */
export function parseCredentials(schema: typeof REGISTRATION | typeof LOGIN, body: unknown): Credentials {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const { issues } = result.error;
  const fields = ['email', 'password'].filter((field) => issues.some((issue) => issue.path[0] === field));
  const problems = [
    ...fields.map((field) => `${field} is missing or invalid`),
    ...(issues.some((issue) => issue.code === 'unrecognized_keys') ? ['only email and password are allowed'] : []),
  ];
  throw new ValidationError(`${problems.join('; ') || 'the body must be a JSON object'}.`);
}
