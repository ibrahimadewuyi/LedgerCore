import { randomBytes } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { hash, parseOptions, verify } from '@node-rs/argon2';
import { TooManyPasswordChecksError } from './auth-errors.ts';

/** The algorithm is the package's default, Argon2id, and a CHECK on users refuses any other. */
export const ARGON2_SETTINGS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;
// Also the size of Node's thread pool, so other work there waits for at most one round of checks.
export const RUNNING_LIMIT = 4;
export const WAITING_LIMIT = 40;

@Injectable()
export class PasswordHasher implements OnModuleInit {
  private dummyHash = '';
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  /** Created with the current settings, so checking it takes as long as checking a real hash. */
  async onModuleInit(): Promise<void> {
    this.dummyHash = await this.hash(randomBytes(32).toString('base64url'));
  }

  hash(password: string): Promise<string> {
    return this.limited(() => hash(password, ARGON2_SETTINGS));
  }

  verify(passwordHash: string, password: string): Promise<boolean> {
    return this.limited(() => verify(passwordHash, password));
  }

  /** For an unknown email: the same work, and never a match. */
  async verifyDummy(password: string): Promise<void> {
    await this.verify(this.dummyHash, password);
  }

  needsRehash(passwordHash: string): boolean {
    const used = parseOptions(passwordHash);
    return Object.entries(ARGON2_SETTINGS).some(([name, value]) => used[name as keyof typeof ARGON2_SETTINGS] !== value);
  }

  private async limited<T>(work: () => Promise<T>): Promise<T> {
    if (this.running < RUNNING_LIMIT) this.running++;
    else if (this.waiting.length < WAITING_LIMIT) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else throw new TooManyPasswordChecksError();
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next(); // it takes over this place, so the count stays the same
      else this.running--;
    }
  }
}
