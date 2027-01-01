import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.ts';
import { countedAddress } from '../client-address.ts';
import { constraintOf, sqlstateOf } from '../database/database-error.ts';
import { PrismaService } from '../database/prisma.service.ts';
import { TransactionRunner } from '../database/transaction-runner.ts';
import type { Logger } from '../logging/logger.ts';
import { LIMITS } from '../rate-limit/limits.ts';
import { RateLimiter } from '../rate-limit/rate-limiter.ts';
import { currentIpAddress } from '../request-context.ts';
import { LOGGER } from '../tokens.ts';
import { AccessTokens } from './access-tokens.ts';
import {
  EmailTakenError, InvalidCredentialsError, InvalidRefreshTokenError, RefreshAlreadyUsedError,
} from './auth-errors.ts';
import type { Credentials } from './credentials.ts';
import { PasswordHasher } from './password-hasher.ts';
import { type IssuedRefreshToken, type LockedUser, RefreshTokens } from './refresh-tokens.ts';

export interface Session {
  accessToken: string;
  refresh: IssuedRefreshToken;
}

type LoginRefusal = 'UNKNOWN_EMAIL' | 'WRONG_PASSWORD' | 'USER_DISABLED' | 'PASSWORD_CHANGED';
type LoginResult =
  | { refused: LoginRefusal; userId?: string }
  | { refused?: undefined; user: LockedUser; refresh: IssuedRefreshToken };

// The read after the lock must see what the previous holder committed.
const READ_COMMITTED = { isolationLevel: 'ReadCommitted' } as const;

/**
 * A refusal decided inside a transaction is returned from it and thrown after COMMIT. Throwing inside would
 * also undo a revocation (ADR-021).
 */
@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionRunner,
    private readonly audit: AuditService,
    private readonly passwords: PasswordHasher,
    private readonly refreshTokens: RefreshTokens,
    private readonly accessTokens: AccessTokens,
    private readonly limiter: RateLimiter,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  async register({ email, password }: Credentials): Promise<{ id: string; email: string }> {
    await this.limiter.take(LIMITS.registrationByAddress, countedAddress(currentIpAddress()));
    const passwordHash = await this.passwords.hash(password);
    try {
      return await this.transactions.run(async (tx) => {
        const user = await tx.user.create({ data: { email, passwordHash }, select: { id: true, email: true } });
        await this.audit.recordSuccess(tx, byUser(user.id, 'auth.register'));
        return user;
      });
    } catch (error) {
      if (sqlstateOf(error) === '23505' && constraintOf(error) === 'users_email_key') throw new EmailTakenError();
      throw error;
    }
  }

  /**
   * If the hash changes while the login waits for the lock, another login may only have stored the same password
   * with newer settings. So it starts again once, and only the final outcome is recorded.
   */
  async login(credentials: Credentials): Promise<Session> {
    await this.limitLogin(credentials.email); // once, also when the login starts again
    let result = await this.attemptLogin(credentials);
    if (result.refused === 'PASSWORD_CHANGED') result = await this.attemptLogin(credentials);
    if (result.refused) return this.refuseLogin(result.refused, result.userId);
    return this.session(result.user, result.refresh);
  }

  /**
   * Stops at the first refusal, and the email comes last. If a refused attempt still counted against the email,
   * one IP address could lock its owner out alone.
   */
  private async limitLogin(email: string): Promise<void> {
    const address = countedAddress(currentIpAddress());
    const hashedEmail = createHash('sha256').update(email).digest('hex'); // the typed text may be a password
    await this.limiter.take(LIMITS.loginByAddress, address);
    await this.limiter.take(LIMITS.loginByAddressAndEmail, `${address}:${hashedEmail}`);
    await this.limiter.take(LIMITS.loginByEmail, hashedEmail);
  }

  private async attemptLogin({ email, password }: Credentials): Promise<LoginResult> {
    const found = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, status: true, passwordHash: true },
    });
    // Exactly one Argon2id check in every case, and before the transaction, so it holds no lock or connection.
    if (!found) {
      await this.passwords.verifyDummy(password);
      return { refused: 'UNKNOWN_EMAIL' };
    }
    const userId = found.id;
    if (!(await this.passwords.verify(found.passwordHash, password))) return { refused: 'WRONG_PASSWORD', userId };
    if (found.status !== 'ACTIVE') return { refused: 'USER_DISABLED', userId };
    const newHash = this.passwords.needsRehash(found.passwordHash) ? await this.passwords.hash(password) : undefined;

    return this.transactions.run(async (tx): Promise<LoginResult> => {
      const user = await this.refreshTokens.lockUser(tx, userId);
      if (user.status !== 'ACTIVE') return { refused: 'USER_DISABLED', userId };
      if (user.passwordHash !== found.passwordHash) return { refused: 'PASSWORD_CHANGED', userId };
      if (newHash !== undefined) {
        await tx.user.update({ where: { id: userId }, data: { passwordHash: newHash }, select: { id: true } });
      }
      const refresh = await this.refreshTokens.issue(tx, userId);
      await this.audit.recordSuccess(tx, byUser(userId, 'auth.login'));
      return { user, refresh };
    }, READ_COMMITTED);
  }

  async refresh(token: string | undefined): Promise<Session> {
    const userId = await this.refreshTokens.findUserId(token);
    if (token === undefined || userId === undefined) {
      this.logger.info({ reason: 'unknown' }, 'refresh refused');
      throw new InvalidRefreshTokenError();
    }
    await this.limiter.take(LIMITS.refreshByUser, userId);

    const result = await this.transactions.run(async (tx) => {
      const user = await this.refreshTokens.lockUser(tx, userId);
      const stored = await this.refreshTokens.read(tx, token);
      const { familyId } = stored;
      if (stored.revoked) return { familyId, refused: 'revoked' } as const;
      // Before the expiry: an old token that comes back is reuse, however old it is.
      if (stored.usedRecently) return { familyId, refused: 'used recently' } as const;
      if (stored.used) {
        await this.refreshTokens.revokeFamily(tx, stored);
        await this.audit.recordSuccess(tx, {
          actorType: 'SYSTEM', // whoever sent the token may not be the user
          action: 'auth.refresh_family_revoked',
          resourceType: 'refresh_token_family',
          resourceId: familyId,
          metadata: { reason: 'TOKEN_REUSED', userId },
        });
        return { familyId, refused: 'reused' } as const;
      }
      if (stored.expired) return { familyId, refused: 'expired' } as const;
      if (user.status !== 'ACTIVE') return { familyId, refused: 'user disabled' } as const;
      return { familyId, user, refresh: await this.refreshTokens.rotate(tx, stored) };
    }, READ_COMMITTED);

    const { familyId } = result;
    if (result.refused) {
      this.logger.info({ userId, familyId, reason: result.refused }, 'refresh refused');
      throw result.refused === 'used recently' ? new RefreshAlreadyUsedError() : new InvalidRefreshTokenError();
    }
    this.logger.info({ userId, familyId }, 'refresh token rotated');
    return this.session(result.user, result.refresh);
  }

  /** Ends this login only. A used token also counts: its successor may have been issued a moment ago. */
  async logout(token: string | undefined): Promise<void> {
    const userId = await this.refreshTokens.findUserId(token);
    if (token === undefined || userId === undefined) return;
    await this.transactions.run(async (tx) => {
      await this.refreshTokens.lockUser(tx, userId);
      const stored = await this.refreshTokens.read(tx, token);
      if (stored.revoked) return;
      await this.refreshTokens.revokeFamily(tx, stored);
      await this.audit.recordSuccess(tx, { ...byUser(userId, 'auth.logout'), metadata: { familyId: stored.familyId } });
    }, READ_COMMITTED);
  }

  private async session({ id, role }: LockedUser, refresh: IssuedRefreshToken): Promise<Session> {
    return { accessToken: await this.accessTokens.sign({ userId: id, role }), refresh };
  }

  /** For an unknown email the typed text is not recorded, because it may be a password. */
  private async refuseLogin(reason: LoginRefusal, userId?: string): Promise<never> {
    await this.audit.recordRefusal({
      actorType: 'ANONYMOUS', action: 'auth.login', resourceType: 'user', resourceId: userId, outcome: 'DENIED', metadata: { reason },
    });
    throw new InvalidCredentialsError();
  }
}

const byUser = (id: string, action: string) =>
  ({ actorType: 'USER', actorId: id, action, resourceType: 'user', resourceId: id }) as const;
