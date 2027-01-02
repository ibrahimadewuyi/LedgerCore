import { z } from 'zod';
import { ValidationError } from '../errors/api-error.ts';

export const OPENING = z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/) });
// Counts characters, not UTF-16 units. PostgreSQL cannot store a NUL or half of a surrogate pair in the audit row.
export const STATUS_CHANGE = z.strictObject({ reason: z.string().trim().regex(/^[^\0\p{Surrogate}]{1,200}$/u) });
const ACCOUNT_ID = z.uuid().toLowerCase(); // as PostgreSQL prints it, so the audit rows of one account have one id

export function parseCurrency(body: unknown): string {
  const result = OPENING.safeParse(body);
  if (!result.success) throw new ValidationError('The body must be a JSON object with only currency, as three capital letters.');
  return result.data.currency;
}

export function parseReason(body: unknown): string {
  const result = STATUS_CHANGE.safeParse(body);
  if (!result.success) throw new ValidationError('The body must be a JSON object with only reason, as 1 to 200 characters.');
  return result.data.reason;
}

export function parseAccountId(id: string): string {
  const result = ACCOUNT_ID.safeParse(id);
  if (!result.success) throw new ValidationError('The account id is not valid.');
  return result.data;
}
