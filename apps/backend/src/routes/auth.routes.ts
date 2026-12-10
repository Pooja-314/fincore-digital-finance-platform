import { Router } from 'express';
import { type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { createRequireAuth } from '../middleware/auth.js';
import { createLoginRateLimit } from '../middleware/auth-rate-limit.js';
import {
  getCurrentUserProfile,
  loginUser,
  logoutRefreshSession,
  registerCustomer,
  rotateRefreshSession,
} from '../services/auth.service.js';

const strongPasswordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters long')
  .max(128, 'Password must not exceed 128 characters')
  .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
  .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
  .regex(/[0-9]/, 'Password must contain at least one digit')
  .regex(/[^A-Za-z0-9]/, 'Password must contain at least one special character');

// Strict schema rejects any attempt to pass privileged fields such as `role` or `isActive`.
const registerSchema = z
  .object({
    email: z.string().email().max(255),
    password: strongPasswordSchema,
    fullName: z.string().trim().min(2).max(200),
  })
  .strict();

const loginSchema = z
  .object({
    email: z.string().email().max(255),
    password: z.string().min(1).max(128),
  })
  .strict();

const refreshSchema = z
  .object({
    refreshToken: z.string().min(16).max(512),
  })
  .strict();

export function createAuthRouter(prisma: PrismaClient, config: BackendConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);
  const loginRateLimit = createLoginRateLimit();

  // Registration intentionally does NOT use response-caching idempotency so plaintext
  // accessToken / refreshToken credentials are never persisted in idempotency_keys.
  // Duplicate registrations are handled deterministically via UNIQUE(email) -> 409.
  router.post(
    '/register',
    asyncHandler(async (req, res) => {
      const body = registerSchema.parse(req.body);
      const result = await registerCustomer(prisma, config, {
        ...body,
        correlationId: req.correlationId,
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
      });
      res.status(201).json({ data: result });
    }),
  );

  router.post(
    '/login',
    loginRateLimit,
    asyncHandler(async (req, res) => {
      const body = loginSchema.parse(req.body);
      const result = await loginUser(prisma, config, {
        ...body,
        correlationId: req.correlationId,
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
      });
      res.status(200).json({ data: result });
    }),
  );

  router.post(
    '/refresh',
    asyncHandler(async (req, res) => {
      const body = refreshSchema.parse(req.body);
      const result = await rotateRefreshSession(prisma, config, {
        refreshToken: body.refreshToken,
        correlationId: req.correlationId,
        userAgent: req.header('user-agent'),
        ipAddress: req.ip,
      });
      res.status(200).json({ data: result });
    }),
  );

  router.post(
    '/logout',
    asyncHandler(async (req, res) => {
      const body = refreshSchema.parse(req.body);
      await logoutRefreshSession(prisma, {
        refreshToken: body.refreshToken,
        correlationId: req.correlationId,
      });
      res.status(200).json({ data: { loggedOut: true } });
    }),
  );

  router.get(
    '/me',
    requireAuth,
    asyncHandler(async (req, res) => {
      const auth = req.auth;
      if (!auth) {
        return;
      }
      const user = await getCurrentUserProfile(prisma, auth.userId);
      res.status(200).json({ data: { user } });
    }),
  );

  return router;
}
