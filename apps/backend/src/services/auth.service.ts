import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type UserRole } from '@prisma/client';
import { type BackendConfig } from '../config/env.js';
import {
  generateOpaqueRefreshToken,
  hashPassword,
  sha256Hex,
  verifyPassword,
} from '../lib/crypto.js';
import { ConflictError, NotFoundError, UnauthorizedError } from '../lib/errors.js';
import { parseTtlToSeconds, signAccessToken } from '../lib/jwt.js';
import { logEvent } from '../lib/logger.js';

export interface AuthTokenBundle {
  accessToken: string;
  tokenType: 'Bearer';
  expiresInSeconds: number;
  refreshToken: string;
  refreshExpiresAt: string;
}

export interface SafeUserView {
  id: string;
  email: string;
  role: UserRole;
  customerId: string | null;
  isActive: boolean;
  createdAt: string;
  customer?: {
    id: string;
    externalReference: string;
    fullName: string;
    email: string;
    status: string;
  };
}

export async function registerCustomer(
  prisma: PrismaClient,
  config: BackendConfig,
  input: {
    email: string;
    password: string;
    fullName: string;
    correlationId: string;
    userAgent?: string | undefined;
    ipAddress?: string | undefined;
  },
): Promise<{ user: SafeUserView; tokens: AuthTokenBundle }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const passwordHash = await hashPassword(input.password);
  const refreshToken = generateOpaqueRefreshToken();
  const refreshHash = sha256Hex(refreshToken);
  const refreshTtlMs = parseTtlToSeconds(config.JWT_REFRESH_TTL) * 1000;
  const refreshExpiresAt = new Date(Date.now() + refreshTtlMs);
  const familyId = randomUUID();
  const externalReference = `CUST-${randomUUID().slice(0, 12).toUpperCase()}`;

  try {
    const created = await prisma.$transaction(async (tx) => {
      const customer = await tx.customer.create({
        data: {
          externalReference,
          fullName: input.fullName.trim(),
          email: normalizedEmail,
          status: 'ACTIVE',
        },
      });

      const user = await tx.authUser.create({
        data: {
          email: normalizedEmail,
          passwordHash,
          role: 'CUSTOMER', // Privileged roles can never be self-assigned via registration
          customerId: customer.id,
          isActive: true,
        },
      });

      await tx.refreshSession.create({
        data: {
          userId: user.id,
          tokenHash: refreshHash,
          familyId,
          expiresAt: refreshExpiresAt,
          userAgent: input.userAgent?.slice(0, 255) ?? null,
          ipAddress: input.ipAddress?.slice(0, 64) ?? null,
        },
      });

      await tx.auditEvent.create({
        data: {
          actorId: user.id,
          actorType: 'CUSTOMER',
          action: 'AUTH_CUSTOMER_REGISTERED',
          resourceType: 'AUTH_USER',
          resourceId: user.id,
          correlationId: input.correlationId,
          metadata: { customerId: customer.id, role: 'CUSTOMER' },
        },
      });

      return { user, customer };
    });

    const access = signAccessToken(
      { userId: created.user.id, role: created.user.role, customerId: created.user.customerId },
      config.JWT_ACCESS_SECRET,
      config.JWT_ACCESS_TTL,
    );

    return {
      user: {
        id: created.user.id,
        email: created.user.email,
        role: created.user.role,
        customerId: created.user.customerId,
        isActive: created.user.isActive,
        createdAt: created.user.createdAt.toISOString(),
        customer: {
          id: created.customer.id,
          externalReference: created.customer.externalReference,
          fullName: created.customer.fullName,
          email: created.customer.email,
          status: created.customer.status,
        },
      },
      tokens: {
        accessToken: access.token,
        tokenType: 'Bearer',
        expiresInSeconds: access.expiresInSeconds,
        refreshToken,
        refreshExpiresAt: refreshExpiresAt.toISOString(),
      },
    };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw new ConflictError('An account with this email already exists', 'EMAIL_ALREADY_EXISTS');
    }
    throw err;
  }
}

type LoginFailureReason = 'UNKNOWN_ACCOUNT' | 'INACTIVE_ACCOUNT' | 'WRONG_PASSWORD';

/**
 * Records a failed login. Never stores the attempted email or password: people type
 * passwords into the email field, and the audit table is append-only. An audit failure is
 * logged but must not change the response an attacker sees.
 */
async function recordFailedLogin(
  prisma: PrismaClient,
  input: {
    userId: string | null;
    reason: LoginFailureReason;
    correlationId: string;
    ipAddress?: string | undefined;
  },
): Promise<void> {
  try {
    await prisma.auditEvent.create({
      data: {
        actorId: input.userId,
        actorType: 'SYSTEM',
        action: 'AUTH_LOGIN_FAILED',
        resourceType: 'AUTH_USER',
        resourceId: input.userId ?? 'unknown',
        correlationId: input.correlationId,
        metadata: { reason: input.reason, ipAddress: input.ipAddress?.slice(0, 64) ?? null },
      },
    });
  } catch (err) {
    logEvent('error', 'failed_login_audit_not_recorded', {
      correlationId: input.correlationId,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    });
  }
}

let decoyHash: Promise<string> | undefined;

/** Hash of a random value, so unknown accounts cost the same time as a wrong password. */
function getDecoyHash(): Promise<string> {
  decoyHash ??= hashPassword(randomUUID());
  return decoyHash;
}

export async function loginUser(
  prisma: PrismaClient,
  config: BackendConfig,
  input: {
    email: string;
    password: string;
    correlationId: string;
    userAgent?: string | undefined;
    ipAddress?: string | undefined;
  },
): Promise<{ user: SafeUserView; tokens: AuthTokenBundle }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const user = await prisma.authUser.findUnique({
    where: { email: normalizedEmail },
    include: { customer: true },
  });

  // Always run the password check first so timing does not reveal which emails exist.
  const valid = await verifyPassword(input.password, user?.passwordHash ?? (await getDecoyHash()));
  if (!user?.isActive || !valid) {
    await recordFailedLogin(prisma, {
      userId: user?.id ?? null,
      reason: !user ? 'UNKNOWN_ACCOUNT' : !user.isActive ? 'INACTIVE_ACCOUNT' : 'WRONG_PASSWORD',
      correlationId: input.correlationId,
      ipAddress: input.ipAddress,
    });
    throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const refreshToken = generateOpaqueRefreshToken();
  const refreshHash = sha256Hex(refreshToken);
  const refreshTtlMs = parseTtlToSeconds(config.JWT_REFRESH_TTL) * 1000;
  const refreshExpiresAt = new Date(Date.now() + refreshTtlMs);
  const familyId = randomUUID();

  await prisma.$transaction(async (tx) => {
    await tx.refreshSession.create({
      data: {
        userId: user.id,
        tokenHash: refreshHash,
        familyId,
        expiresAt: refreshExpiresAt,
        userAgent: input.userAgent?.slice(0, 255) ?? null,
        ipAddress: input.ipAddress?.slice(0, 64) ?? null,
      },
    });

    await tx.auditEvent.create({
      data: {
        actorId: user.id,
        actorType: user.role === 'CUSTOMER' ? 'CUSTOMER' : 'OPERATOR',
        action: 'AUTH_LOGIN_SUCCEEDED',
        resourceType: 'AUTH_USER',
        resourceId: user.id,
        correlationId: input.correlationId,
        metadata: { role: user.role },
      },
    });
  });

  const access = signAccessToken(
    { userId: user.id, role: user.role, customerId: user.customerId },
    config.JWT_ACCESS_SECRET,
    config.JWT_ACCESS_TTL,
  );

  return {
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      customerId: user.customerId,
      isActive: user.isActive,
      createdAt: user.createdAt.toISOString(),
      ...(user.customer
        ? {
            customer: {
              id: user.customer.id,
              externalReference: user.customer.externalReference,
              fullName: user.customer.fullName,
              email: user.customer.email,
              status: user.customer.status,
            },
          }
        : {}),
    },
    tokens: {
      accessToken: access.token,
      tokenType: 'Bearer',
      expiresInSeconds: access.expiresInSeconds,
      refreshToken,
      refreshExpiresAt: refreshExpiresAt.toISOString(),
    },
  };
}

interface LockedRefreshSessionRow {
  id: string;
  user_id: string;
  family_id: string;
  expires_at: Date;
  revoked_at: Date | null;
}

export async function rotateRefreshSession(
  prisma: PrismaClient,
  config: BackendConfig,
  input: {
    refreshToken: string;
    correlationId: string;
    userAgent?: string | undefined;
    ipAddress?: string | undefined;
  },
): Promise<{ tokens: AuthTokenBundle }> {
  const tokenHash = sha256Hex(input.refreshToken);
  const nextRefreshToken = generateOpaqueRefreshToken();
  const nextRefreshHash = sha256Hex(nextRefreshToken);
  const nextRefreshExpiresAt = new Date(
    Date.now() + parseTtlToSeconds(config.JWT_REFRESH_TTL) * 1000,
  );

  // Entire lookup, lock, reuse-detection revocation, and atomic rotation execute inside
  // one PostgreSQL transaction with SELECT ... FOR UPDATE on refresh_sessions.
  const outcome = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<LockedRefreshSessionRow[]>`
      SELECT id, user_id, family_id, expires_at, revoked_at
      FROM refresh_sessions
      WHERE token_hash = ${tokenHash}
      FOR UPDATE
    `;

    const session = rows[0];
    if (!session) {
      return { kind: 'NOT_FOUND' as const };
    }

    const now = new Date();

    // Reuse detection: if the session is already revoked (including by a concurrent winner),
    // revoke the entire family atomically and COMMIT before throwing 401 SESSION_REVOKED.
    if (session.revoked_at !== null) {
      await tx.refreshSession.updateMany({
        where: { familyId: session.family_id, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.auditEvent.create({
        data: {
          actorId: session.user_id,
          actorType: 'SYSTEM',
          action: 'AUTH_REFRESH_REUSE_DETECTED',
          resourceType: 'REFRESH_SESSION',
          resourceId: session.id,
          correlationId: input.correlationId,
          metadata: { familyId: session.family_id },
        },
      });
      return { kind: 'REVOKED' as const };
    }

    if (session.expires_at.getTime() <= now.getTime()) {
      return { kind: 'EXPIRED' as const };
    }

    const user = await tx.authUser.findUnique({
      where: { id: session.user_id },
      select: { id: true, role: true, customerId: true, isActive: true },
    });

    if (!user?.isActive) {
      return { kind: 'INACTIVE' as const };
    }

    const nextSession = await tx.refreshSession.create({
      data: {
        userId: session.user_id,
        tokenHash: nextRefreshHash,
        familyId: session.family_id,
        expiresAt: nextRefreshExpiresAt,
        userAgent: input.userAgent?.slice(0, 255) ?? null,
        ipAddress: input.ipAddress?.slice(0, 64) ?? null,
      },
    });

    // Conditional update guards against any non-active transition even if called concurrently.
    const claimed = await tx.refreshSession.updateMany({
      where: { id: session.id, revokedAt: null },
      data: {
        revokedAt: now,
        replacedBySessionId: nextSession.id,
      },
    });

    if (claimed.count !== 1) {
      throw new UnauthorizedError('Refresh session has been revoked', 'SESSION_REVOKED');
    }

    await tx.auditEvent.create({
      data: {
        actorId: session.user_id,
        actorType: user.role === 'CUSTOMER' ? 'CUSTOMER' : 'OPERATOR',
        action: 'AUTH_SESSION_REFRESHED',
        resourceType: 'REFRESH_SESSION',
        resourceId: nextSession.id,
        correlationId: input.correlationId,
        metadata: { previousSessionId: session.id },
      },
    });

    return {
      kind: 'ROTATED' as const,
      user,
    };
  });

  if (outcome.kind === 'NOT_FOUND') {
    throw new UnauthorizedError('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
  }
  if (outcome.kind === 'REVOKED') {
    throw new UnauthorizedError('Refresh session has been revoked', 'SESSION_REVOKED');
  }
  if (outcome.kind === 'EXPIRED') {
    throw new UnauthorizedError('Refresh session has expired', 'SESSION_EXPIRED');
  }
  if (outcome.kind === 'INACTIVE') {
    throw new UnauthorizedError('User account is inactive', 'UNAUTHORIZED');
  }

  const access = signAccessToken(
    { userId: outcome.user.id, role: outcome.user.role, customerId: outcome.user.customerId },
    config.JWT_ACCESS_SECRET,
    config.JWT_ACCESS_TTL,
  );

  return {
    tokens: {
      accessToken: access.token,
      tokenType: 'Bearer',
      expiresInSeconds: access.expiresInSeconds,
      refreshToken: nextRefreshToken,
      refreshExpiresAt: nextRefreshExpiresAt.toISOString(),
    },
  };
}

export async function logoutRefreshSession(
  prisma: PrismaClient,
  input: { refreshToken: string; correlationId: string },
): Promise<void> {
  const tokenHash = sha256Hex(input.refreshToken);
  const session = await prisma.refreshSession.findUnique({
    where: { tokenHash },
    include: { user: { select: { role: true } } },
  });

  if (!session) {
    return;
  }

  if (session.revokedAt === null) {
    await prisma.$transaction(async (tx) => {
      await tx.refreshSession.update({
        where: { id: session.id },
        data: { revokedAt: new Date() },
      });

      await tx.auditEvent.create({
        data: {
          actorId: session.userId,
          actorType: session.user.role === 'CUSTOMER' ? 'CUSTOMER' : 'OPERATOR',
          action: 'AUTH_LOGOUT',
          resourceType: 'REFRESH_SESSION',
          resourceId: session.id,
          correlationId: input.correlationId,
          metadata: {},
        },
      });
    });
  }
}

export async function getCurrentUserProfile(
  prisma: PrismaClient,
  userId: string,
): Promise<SafeUserView> {
  const user = await prisma.authUser.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      role: true,
      customerId: true,
      isActive: true,
      createdAt: true,
      customer: {
        select: {
          id: true,
          externalReference: true,
          fullName: true,
          email: true,
          status: true,
        },
      },
    },
  });

  if (!user) {
    throw new NotFoundError('Authenticated user not found');
  }

  return {
    id: user.id,
    email: user.email,
    role: user.role,
    customerId: user.customerId,
    isActive: user.isActive,
    createdAt: user.createdAt.toISOString(),
    ...(user.customer ? { customer: user.customer } : {}),
  };
}
