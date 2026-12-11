import { Router } from 'express';
import { type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { type BackendConfig } from '../config/env.js';
import { asyncHandler } from '../lib/async-handler.js';
import { AppError } from '../lib/errors.js';
import { createRequireAuth } from '../middleware/auth.js';

const chatSchema = z.object({ question: z.string().trim().min(1).max(1000) }).strict();

const assistantAnswerSchema = z.object({
  answer: z.string(),
  provider: z.string(),
  citations: z.array(
    z.object({ id: z.number(), source: z.string(), heading: z.string(), excerpt: z.string() }),
  ),
  tool_calls: z.array(z.object({ name: z.string(), outcome: z.string() })),
});

/**
 * FinCore AI Assistant proxy. Read-only: it forwards a question to the analytics service and
 * passes along the caller's own bearer token, so any transfer lookup the assistant makes is
 * authorized by the existing transfers API exactly as if the user had called it directly.
 */
export function createAssistantRouter(prisma: PrismaClient, config: BackendConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(prisma, config);

  router.post(
    '/chat',
    requireAuth,
    asyncHandler(async (req, res) => {
      const { question } = chatSchema.parse(req.body);
      const baseUrl = config.ANALYTICS_SERVICE_URL;
      const token = config.INTERNAL_SERVICE_TOKEN;
      if (!baseUrl || !token) {
        throw new AppError(503, 'ASSISTANT_NOT_CONFIGURED', 'The AI Assistant is not configured');
      }

      let upstream: Response;
      try {
        upstream = await fetch(`${baseUrl.replace(/\/$/, '')}/api/v1/assistant/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Service-Token': token,
            'X-User-Authorization': req.header('authorization') ?? '',
            'X-Correlation-Id': req.correlationId,
          },
          body: JSON.stringify({ question }),
          signal: AbortSignal.timeout(config.ASSISTANT_TIMEOUT_MS),
        });
      } catch {
        throw new AppError(502, 'ASSISTANT_UNAVAILABLE', 'The AI Assistant is unavailable');
      }
      const parsed = upstream.ok
        ? assistantAnswerSchema.safeParse(await upstream.json().catch(() => null))
        : null;
      if (!parsed?.success) {
        throw new AppError(502, 'ASSISTANT_UNAVAILABLE', 'The AI Assistant is unavailable');
      }
      res.status(200).json({ data: parsed.data });
    }),
  );

  return router;
}
