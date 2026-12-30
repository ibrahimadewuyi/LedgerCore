import { createPublicKey, type KeyObject, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import type { UserRole } from '../../../../generated/prisma/client.ts';
import type { Config } from '../config.ts';
import { CONFIG } from '../tokens.ts';

export const ACCESS_TOKEN_SECONDS = 15 * 60;
const ALGORITHM = 'EdDSA'; // Ed25519, because that is the only key the configuration accepts

/** Who is calling, according to the token. ADR-022 says where that is enough. */
export interface Caller {
  userId: string;
  role: UserRole;
}

const CLAIMS = z.object({ sub: z.uuid(), role: z.enum(['CUSTOMER', 'ADMIN']) });

@Injectable()
export class AccessTokens {
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  private readonly issuer: string;
  private readonly audience: string;

  constructor(@Inject(CONFIG) { jwt }: Config) {
    this.privateKey = jwt.privateKey;
    this.publicKey = createPublicKey(jwt.privateKey);
    this.issuer = jwt.issuer;
    this.audience = jwt.audience;
  }

  sign({ userId, role }: Caller): Promise<string> {
    const issuedAt = Math.floor(Date.now() / 1_000);
    return new SignJWT({ role })
      .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(this.issuer)
      .setAudience(this.audience)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + ACCESS_TOKEN_SECONDS)
      .setJti(randomUUID())
      .sign(this.privateKey);
  }

  /** Undefined if the token is not one of ours or has expired. */
  async verify(token: string): Promise<Caller | undefined> {
    try {
      const { payload } = await jwtVerify(token, this.publicKey, {
        algorithms: [ALGORITHM],
        issuer: this.issuer,
        audience: this.audience,
        requiredClaims: ['sub', 'exp', 'iat', 'jti'], // jose checks exp only if it is present
      });
      const claims = CLAIMS.safeParse(payload);
      return claims.success ? { userId: claims.data.sub, role: claims.data.role } : undefined;
    } catch (error) {
      if (error instanceof errors.JOSEError) return undefined;
      throw error;
    }
  }
}
