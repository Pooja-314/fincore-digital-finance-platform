import { type PrismaClient } from '@prisma/client';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import { signAccessToken } from '../src/lib/jwt.js';

const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://user:unused@127.0.0.1:1/fincore_test',
  JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long_recon_failure',
  JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long_recon_failure',
  PAYMENT_WEBHOOK_SECRET: 'test_webhook_signing_secret_at_least_32_chars_recon_f',
});

const userId = '11111111-1111-4111-8111-111111111111';
const runId = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-12-10T00:00:00Z');

function runRow(status: 'RUNNING' | 'COMPLETED' | 'FAILED'): Record<string, unknown> {
  return {
    id: runId,
    status,
    trigger: 'MANUAL',
    requestedByUserId: userId,
    correlationId: 'corr-unit',
    reportVersion: 'stage-c-v1',
    asOf: now,
    startedAt: now,
    completedAt: status === 'RUNNING' ? null : now,
    totalPaymentsExamined: 0,
    totalWebhookEventsExamined: 0,
    totalLedgerJournalsExamined: 0,
    matchedRecords: 0,
    discrepancyCount: 0,
    criticalCount: 0,
    warningCount: 0,
    infoCount: 0,
    truncated: false,
    droppedDiscrepancyCount: 0,
    failureReason: status === 'FAILED' ? 'Reconciliation computation failed (Error)' : null,
    createdAt: now,
  };
}

const findRun = vi.fn();
const createRun = vi.fn();
const markRunFailed = vi.fn();
const writeAudit = vi.fn();
const transaction = vi.fn();
const tx = {
  $queryRaw: vi.fn().mockResolvedValue([]),
  reconciliationRun: { updateMany: markRunFailed },
  auditEvent: { create: writeAudit },
};
const prisma = {
  $transaction: transaction,
  authUser: {
    findUnique: vi.fn().mockResolvedValue({
      id: userId,
      email: 'admin@fincore.example',
      role: 'ADMIN',
      customerId: null,
      isActive: true,
    }),
  },
  reconciliationRun: { findUnique: findRun, create: createRun },
  reconciliationDiscrepancy: {
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
  },
} as unknown as PrismaClient;
const app = createApp({ prisma, config });
const base = '/api/v1/admin/reconciliation';
const authorization = `Bearer ${
  signAccessToken({ userId, role: 'ADMIN', customerId: null }, config.JWT_ACCESS_SECRET, '15m')
    .token
}`;

const runTransaction = (work: (client: typeof tx) => Promise<unknown>): Promise<unknown> =>
  work(tx);

describe('reconciliation failures without a database', () => {
  beforeEach(() => {
    findRun.mockReset();
    createRun.mockReset().mockResolvedValue(runRow('RUNNING'));
    markRunFailed.mockReset().mockResolvedValue({ count: 1 });
    writeAudit.mockReset().mockResolvedValue({});
    transaction.mockReset().mockImplementation(runTransaction);
  });

  it('rejects replaying a failed run with 409 and no report', async () => {
    findRun.mockResolvedValue(runRow('FAILED'));
    const response = await request(app)
      .post(`${base}/run`)
      .set('Authorization', authorization)
      .set('Idempotency-Key', 'unit-key-1')
      .expect(409);
    expect(response.body).toMatchObject({ error: { code: 'RECONCILIATION_RUN_FAILED' } });
    expect(response.body).not.toHaveProperty('data');
    expect(createRun).not.toHaveBeenCalled();
  });

  it('still replays a completed run with 200', async () => {
    findRun.mockResolvedValue(runRow('COMPLETED'));
    const response = await request(app)
      .post(`${base}/run`)
      .set('Authorization', authorization)
      .set('Idempotency-Key', 'unit-key-1')
      .expect(200);
    expect(response.body).toMatchObject({ data: { replayed: true, report: { runId } } });
  });

  it.each(['FAILED', 'RUNNING'] as const)('never shows a report for a %s run', async (status) => {
    findRun.mockResolvedValue(runRow(status));
    const detail = await request(app)
      .get(`${base}/runs/${runId}`)
      .set('Authorization', authorization)
      .expect(200);
    expect(detail.body).toMatchObject({ data: { run: { status }, report: null } });

    await request(app)
      .get(`${base}/runs/${runId}/discrepancies`)
      .set('Authorization', authorization)
      .expect(409);
  });

  it('shows the report and discrepancies of a completed run', async () => {
    findRun.mockResolvedValue(runRow('COMPLETED'));
    const detail = await request(app)
      .get(`${base}/runs/${runId}`)
      .set('Authorization', authorization)
      .expect(200);
    expect(detail.body).toMatchObject({ data: { report: { runId, discrepancyCount: 0 } } });

    await request(app)
      .get(`${base}/runs/${runId}/discrepancies`)
      .set('Authorization', authorization)
      .expect(200);
  });

  it.each(['computation', 'persistence'])(
    'returns 500 and marks the run FAILED when %s fails',
    async (stage) => {
      // Transactions run in order: stale recovery, snapshot, persistence, failure record.
      transaction.mockImplementationOnce(runTransaction);
      if (stage === 'persistence') {
        transaction.mockResolvedValueOnce({ asOf: now, discrepancies: [] });
      }
      transaction.mockRejectedValueOnce(new Error('connection lost'));

      const response = await request(app)
        .post(`${base}/run`)
        .set('Authorization', authorization)
        .expect(500);
      expect(response.text).not.toContain('connection lost');
      expect(markRunFailed).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: runId, status: 'RUNNING' } }),
      );
    },
  );
});
