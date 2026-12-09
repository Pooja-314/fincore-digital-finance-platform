import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { type UserRole } from '@prisma/client';
import { UnauthorizedError } from './errors.js';

export interface AccessTokenPayload {
  sub: string;
  role: UserRole;
  customerId: string | null;
  type: 'access';
  jti: string;
}

export function parseTtlToSeconds(ttl: string): number {
  const match = /^(\d+)([smhd])$/.exec(ttl);
  if (!match) {
    throw new Error(`Invalid TTL format: ${ttl}`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  switch (unit) {
    case 's':
      return amount;
    case 'm':
      return amount * 60;
    case 'h':
      return amount * 3600;
    case 'd':
      return amount * 86400;
    default:
      throw new Error(`Unsupported TTL unit: ${String(unit)}`);
  }
}

export function signAccessToken(
  params: { userId: string; role: UserRole; customerId: string | null },
  secret: string,
  ttl: string,
): { token: string; expiresInSeconds: number } {
  const expiresInSeconds = parseTtlToSeconds(ttl);
  const payload: AccessTokenPayload = {
    sub: params.userId,
    role: params.role,
    customerId: params.customerId,
    type: 'access',
    jti: randomUUID(),
  };

  const token = jwt.sign(payload, secret, {
    algorithm: 'HS256',
    expiresIn: expiresInSeconds,
    issuer: 'fincore-backend',
    audience: 'fincore-api',
  });

  return { token, expiresInSeconds };
}

export function verifyAccessToken(token: string, secret: string): AccessTokenPayload {
  try {
    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      issuer: 'fincore-backend',
      audience: 'fincore-api',
    });

    if (typeof decoded === 'string' || decoded.type !== 'access') {
      throw new UnauthorizedError('Invalid access token', 'INVALID_TOKEN');
    }

    const sub = decoded.sub;
    const role = decoded.role as UserRole | undefined;
    const customerId = (decoded.customerId as string | null | undefined) ?? null;
    const jti = decoded.jti;

    if (!sub || !role || !jti) {
      throw new UnauthorizedError('Malformed access token claims', 'INVALID_TOKEN');
    }

    return { sub, role, customerId, type: 'access', jti };
  } catch (err) {
    if (err instanceof UnauthorizedError) {
      throw err;
    }
    if (err instanceof jwt.TokenExpiredError) {
      throw new UnauthorizedError('Access token has expired', 'TOKEN_EXPIRED');
    }
    throw new UnauthorizedError('Invalid access token', 'INVALID_TOKEN');
  }
}
