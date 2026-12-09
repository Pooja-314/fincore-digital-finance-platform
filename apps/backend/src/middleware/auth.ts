import { type RequestHandler } from 'express';
import { type PrismaClient } from '@prisma/client';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { UnauthorizedError } from '../lib/errors.js';
import { verifyAccessToken } from '../lib/jwt.js';

export function createRequireAuth(prisma: PrismaClient, config: BackendConfig): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const authHeader = req.header('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing or malformed Authorization header', 'UNAUTHORIZED');
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (token.length === 0) {
      throw new UnauthorizedError('Missing bearer token', 'UNAUTHORIZED');
    }

    const payload = verifyAccessToken(token, config.JWT_ACCESS_SECRET);

    const user = await prisma.authUser.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true, customerId: true, isActive: true },
    });

    if (!user?.isActive) {
      throw new UnauthorizedError('User account is inactive or does not exist', 'UNAUTHORIZED');
    }

    req.auth = {
      userId: user.id,
      email: user.email,
      role: user.role,
      customerId: user.customerId,
    };
    next();
  });
}
