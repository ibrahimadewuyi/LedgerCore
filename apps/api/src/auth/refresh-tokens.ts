import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { UserRole, UserStatus } from '../../../../generated/prisma/client.ts';
import { PrismaService } from '../database/prisma.service.ts';
import type { Tx } from '../database/transaction-runner.ts';
import { currentIpAddress, currentUserAgent } from '../request-context.ts';

export interface LockedUser {
  id: string;
  role: UserRole;
  status: UserStatus;
  passwordHash: string;
}

export interface StoredToken {
  id: string;
  userId: string;
  familyId: string;
  revoked: boolean;
  used: boolean;
  usedRecently: boolean;
  expired: boolean;
}

/** The only place where the token itself exists. The table has its SHA-256. */
export interface IssuedRefreshToken {
  token: string;
  secondsLeft: number;
}

const FORMAT = /^[A-Za-z0-9_-]{43}$/; // 256 bits as base64url
// A slow hash is for guessable secrets, and nobody can guess 256 random bits.
const digest = (token: string) => new Uint8Array(createHash('sha256').update(token).digest());
const newToken = () => randomBytes(32).toString('base64url');

/**
 * Every method with a `tx` except lockUser relies on the caller having called lockUser first (ADR-021). Locking
 * only the token is not enough: a revocation would miss the token that a running refresh is about to insert.
 *
 * Times come from clock_timestamp(), because now() is when the transaction began, before it waited for the lock.
 */
@Injectable()
export class RefreshTokens {
  constructor(private readonly prisma: PrismaService) {}

  /** Tells whom to lock. Anything else about the token may change before the lock is held. */
  async findUserId(token: string | undefined): Promise<string | undefined> {
    if (token === undefined || !FORMAT.test(token)) return undefined;
    const found = await this.prisma.refreshToken.findUnique({ where: { tokenHash: digest(token) }, select: { userId: true } });
    return found?.userId;
  }

  /** Not FOR UPDATE, which would make every insert that refers to the user wait, including transfers. */
  async lockUser(tx: Tx, userId: string): Promise<LockedUser> {
    const [user] = await tx.$queryRaw<LockedUser[]>`
      SELECT id, role::text, status::text, password_hash AS "passwordHash"
      FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    if (!user) throw new Error('the user to lock does not exist');
    return user;
  }

  async read(tx: Tx, token: string): Promise<StoredToken> {
    const [stored] = await tx.$queryRaw<StoredToken[]>`
      SELECT id, user_id AS "userId", family_id AS "familyId",
             revoked_at IS NOT NULL AS revoked,
             used_at IS NOT NULL AS used,
             coalesce(used_at > clock_timestamp() - interval '10 seconds', false) AS "usedRecently",
             expires_at <= clock_timestamp() AS expired
      FROM refresh_tokens WHERE token_hash = ${digest(token)}`;
    if (!stored) throw new Error('the refresh token no longer exists');
    return stored;
  }

  /** The first token of a new family. */
  async issue(tx: Tx, userId: string): Promise<IssuedRefreshToken> {
    const token = newToken();
    const [{ secondsLeft }] = await tx.$queryRaw<{ secondsLeft: number }[]>`
      INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at, ip_address, user_agent)
      VALUES (${userId}::uuid, gen_random_uuid(), ${digest(token)}, clock_timestamp() + interval '30 days',
              ${currentIpAddress() ?? null}::inet, ${currentUserAgent() ?? null})
      RETURNING floor(extract(epoch FROM expires_at - clock_timestamp()))::int AS "secondsLeft"`;
    return { token, secondsLeft };
  }

  /**
   * Replaces a live token. The old one is marked first, because a family may have only one live token. The expiry
   * is copied inside the database: a JavaScript Date would drop its microseconds.
   */
  async rotate(tx: Tx, old: StoredToken): Promise<IssuedRefreshToken> {
    const token = newToken();
    await tx.$executeRaw`UPDATE refresh_tokens SET used_at = clock_timestamp() WHERE id = ${old.id}::uuid`;
    const [{ id, secondsLeft }] = await tx.$queryRaw<{ id: string; secondsLeft: number }[]>`
      INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at, ip_address, user_agent)
      SELECT user_id, family_id, ${digest(token)}, expires_at,
             ${currentIpAddress() ?? null}::inet, ${currentUserAgent() ?? null}
      FROM refresh_tokens WHERE id = ${old.id}::uuid
      RETURNING id, floor(extract(epoch FROM expires_at - clock_timestamp()))::int AS "secondsLeft"`;
    await tx.$executeRaw`UPDATE refresh_tokens SET replaced_by_id = ${id}::uuid WHERE id = ${old.id}::uuid`;
    return { token, secondsLeft };
  }

  /** Every token of the family, used ones too, so that any of them is later recognised as revoked. */
  async revokeFamily(tx: Tx, { userId, familyId }: StoredToken): Promise<void> {
    // user_id is there for its index; family_id has one only for live tokens.
    await tx.$executeRaw`
      UPDATE refresh_tokens SET revoked_at = clock_timestamp()
      WHERE user_id = ${userId}::uuid AND family_id = ${familyId}::uuid AND revoked_at IS NULL`;
  }
}
