import { ReconciliationIssueType } from '@prisma/client';
import { severityFor } from './discrepancies.js';
import { type ScanContext } from './scan-context.js';

/** Duplicate successful webhook events (SQL aggregate, bounded pages). */
export async function scanDuplicateProviderEvents(context: ScanContext): Promise<void> {
  const { tx, batchSize, collector } = context;
  let duplicateOffset = 0;
  for (;;) {
    const duplicates = await tx.$queryRaw<
      {
        provider_name: string;
        provider_reference: string;
        duplicate_count: number;
        webhook_event_id: string;
        payment_id: string | null;
      }[]
    >`
    SELECT
      "provider_name",
      "provider_reference",
      COUNT(*)::int AS "duplicate_count",
      MIN("id"::text) AS "webhook_event_id",
      MIN("payment_id"::text) AS "payment_id"
    FROM "webhook_events"
    WHERE "event_type" = 'payment.succeeded'
      AND "provider_reference" IS NOT NULL
    GROUP BY "provider_name", "provider_reference"
    HAVING COUNT(*) > 1
    ORDER BY "provider_name", "provider_reference"
    LIMIT ${batchSize} OFFSET ${duplicateOffset}
  `;
    if (duplicates.length === 0) {
      break;
    }

    for (const duplicate of duplicates) {
      collector.add({
        type: ReconciliationIssueType.DUPLICATE_PROVIDER_REFERENCE,
        severity: severityFor(ReconciliationIssueType.DUPLICATE_PROVIDER_REFERENCE),
        paymentId: duplicate.payment_id,
        webhookEventId: duplicate.webhook_event_id,
        providerReference: duplicate.provider_reference,
        details: `Multiple payment.succeeded webhook events (${String(duplicate.duplicate_count)}) observed for ${duplicate.provider_name}:${duplicate.provider_reference}`,
        evidence: {
          providerName: duplicate.provider_name,
          duplicateCount: duplicate.duplicate_count,
        },
      });
    }

    duplicateOffset += duplicates.length;
    if (duplicates.length < batchSize) {
      break;
    }
  }
}

/** SUCCEEDED payments without a matching successful webhook event. */
export async function scanMissingProviderEvents(context: ScanContext): Promise<void> {
  const { tx, batchSize, collector } = context;
  let missingProviderOffset = 0;
  for (;;) {
    const missing = await tx.$queryRaw<
      {
        id: string;
        reference_id: string;
        provider_name: string;
        provider_reference: string | null;
      }[]
    >`
    SELECT
      p."id",
      p."reference_id",
      p."provider_name",
      p."provider_reference"
    FROM "payments" p
    WHERE p."status" = 'SUCCEEDED'
      AND NOT EXISTS (
        SELECT 1
        FROM "webhook_events" w
        WHERE w."provider_name" = p."provider_name"
          AND w."provider_reference" = p."provider_reference"
          AND w."event_type" = 'payment.succeeded'
      )
    ORDER BY p."id"
    LIMIT ${batchSize} OFFSET ${missingProviderOffset}
  `;
    if (missing.length === 0) {
      break;
    }

    for (const payment of missing) {
      collector.add({
        type: ReconciliationIssueType.MISSING_PROVIDER_EVENT,
        severity: severityFor(ReconciliationIssueType.MISSING_PROVIDER_EVENT),
        paymentId: payment.id,
        providerReference: payment.provider_reference,
        details: `SUCCEEDED payment ${payment.reference_id} has no payment.succeeded webhook event`,
        evidence: {
          referenceId: payment.reference_id,
          providerName: payment.provider_name,
        },
      });
    }

    missingProviderOffset += missing.length;
    if (missing.length < batchSize) {
      break;
    }
  }
}
