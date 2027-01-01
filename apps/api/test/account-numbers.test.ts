// B24: a file of its own, because the mock replaces node:crypto for everything imported after it.
import * as crypto from 'node:crypto';
import { jest } from '@jest/globals';

test('B24: an account number is exactly what crypto.randomInt returns for all 10-digit numbers', async () => {
  const randomInt = jest.fn<(min: number, max: number) => number>(() => 1_234_567_890);
  jest.unstable_mockModule('node:crypto', () => ({ ...crypto, randomInt }));
  const { AccountNumbers } = await import('../src/accounts/account-numbers.ts');
  expect(new AccountNumbers().next()).toBe('1234567890');
  expect(randomInt.mock.calls).toEqual([[1_000_000_000, 10_000_000_000]]);
});
