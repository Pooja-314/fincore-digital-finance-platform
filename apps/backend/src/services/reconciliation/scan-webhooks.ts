import { type Prisma, ReconciliationIssueType } from '@prisma/client';
import { severityFor } from './discrepancies.js';
import { type ScanContext } from './scan-context.js';
import { type PaymentLinkView } from './types.js';

/** Webhook events: processing state, linkage and payment matching. */
export async function scanWebhookEvents(
  context: ScanContext,
  staleWebhookSeconds: number,
): Promise<{ examined: number; matched: number }> {
  const { tx, asOf, batchSize, collector } = context;
  const staleWebhookCutoff = new Date(asOf.getTime() - staleWebhookSeconds * 1000);
  let totalWebhookEventsExamined = 0;
  const matchedRecords = 0;
  let webhookCursor: string | undefined;
  for (;;) {
    const webhookEvents = await tx.webhookEvent.findMany({
      ...(webhookCursor !== undefined ? { where: { id: { gt: webhookCursor } } } : {}),
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    if (webhookEvents.length === 0) {
      break;
    }

    const references = [
      ...new Set(
        webhookEvents
          .map((event) => event.providerReference)
          .filter((reference): reference is string => reference !== null),
      ),
    ];
    const paymentIds = [
      ...new Set(
        webhookEvents
          .map((event) => event.paymentId)
          .filter((paymentId): paymentId is string => paymentId !== null),
      ),
    ];

    const linkFilters: Prisma.PaymentWhereInput[] = [];
    if (references.length > 0) {
      linkFilters.push({ providerReference: { in: references } });
    }
    if (paymentIds.length > 0) {
      linkFilters.push({ id: { in: paymentIds } });
    }

    const linkedPayments =
      linkFilters.length > 0
        ? await tx.payment.findMany({
            where: { OR: linkFilters },
            select: {
              id: true,
              providerName: true,
              providerReference: true,
              amountMinor: true,
              currencyCode: true,
              status: true,
            },
          })
        : [];

    const byProviderReference = new Map<string, PaymentLinkView>();
    const byId = new Map<string, PaymentLinkView>();
    for (const linked of linkedPayments) {
      byId.set(linked.id, linked);
      if (linked.providerReference !== null) {
        byProviderReference.set(`${linked.providerName}:${linked.providerReference}`, linked);
      }
    }

    for (const event of webhookEvents) {
      totalWebhookEventsExamined += 1;
      const key =
        event.providerReference !== null
          ? `${event.providerName}:${event.providerReference}`
          : null;
      const linked = key !== null ? byProviderReference.get(key) : undefined;
      const linkedById = event.paymentId !== null ? byId.get(event.paymentId) : undefined;

      if (event.processingStatus === 'FAILED') {
        collector.add({
          type: ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING,
          severity: severityFor(ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING),
          paymentId: event.paymentId,
          webhookEventId: event.id,
          providerReference: event.providerReference,
          details: `Webhook event ${event.externalEventId} failed processing: ${(event.lastError ?? 'unknown error').slice(0, 200)}`,
          evidence: {
            externalEventId: event.externalEventId,
            eventType: event.eventType,
            processingStatus: event.processingStatus,
            attemptCount: event.attemptCount,
          },
        });
      }

      if (
        event.processingStatus === 'RECEIVED' &&
        event.createdAt.getTime() < staleWebhookCutoff.getTime()
      ) {
        collector.add({
          type: ReconciliationIssueType.STALE_WEBHOOK,
          severity: severityFor(ReconciliationIssueType.STALE_WEBHOOK),
          paymentId: event.paymentId,
          webhookEventId: event.id,
          providerReference: event.providerReference,
          details: `Webhook event ${event.externalEventId} has remained RECEIVED since ${event.createdAt.toISOString()}`,
          evidence: {
            externalEventId: event.externalEventId,
            eventType: event.eventType,
            createdAt: event.createdAt.toISOString(),
            staleAfterSeconds: staleWebhookSeconds,
          },
        });
      }

      if (event.paymentId !== null && linkedById === undefined) {
        collector.add({
          type: ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH,
          severity: severityFor(ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH),
          paymentId: event.paymentId,
          webhookEventId: event.id,
          providerReference: event.providerReference,
          details: `Webhook event ${event.externalEventId} references missing payment ${event.paymentId}`,
          evidence: {
            externalEventId: event.externalEventId,
            linkedPaymentId: event.paymentId,
          },
        });
      } else if (
        linked !== undefined &&
        event.paymentId !== null &&
        event.paymentId !== linked.id
      ) {
        collector.add({
          type: ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH,
          severity: severityFor(ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH),
          paymentId: linked.id,
          webhookEventId: event.id,
          providerReference: event.providerReference,
          details: `Webhook event ${event.externalEventId} is linked to payment ${event.paymentId} but its provider reference belongs to payment ${linked.id}`,
          evidence: {
            externalEventId: event.externalEventId,
            linkedPaymentId: event.paymentId,
            providerReferencePaymentId: linked.id,
          },
        });
      } else if (
        linkedById !== undefined &&
        event.providerReference !== null &&
        linkedById.providerReference !== event.providerReference
      ) {
        collector.add({
          type: ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH,
          severity: severityFor(ReconciliationIssueType.WEBHOOK_PAYMENT_LINK_MISMATCH),
          paymentId: linkedById.id,
          webhookEventId: event.id,
          providerReference: event.providerReference,
          details: `Webhook event ${event.externalEventId} references payment ${linkedById.id} with a different provider reference`,
          evidence: {
            externalEventId: event.externalEventId,
            webhookProviderReference: event.providerReference,
            paymentProviderReference: linkedById.providerReference,
          },
        });
      }

      if (linked === undefined && event.eventType === 'payment.succeeded') {
        collector.add({
          type: ReconciliationIssueType.ORPHAN_PROVIDER_EVENT,
          severity: severityFor(ReconciliationIssueType.ORPHAN_PROVIDER_EVENT),
          paymentId: event.paymentId,
          webhookEventId: event.id,
          providerReference: event.providerReference,
          details: `Succeeded webhook event ${event.externalEventId} has no matching internal payment`,
          evidence: {
            externalEventId: event.externalEventId,
            providerName: event.providerName,
            providerReference: event.providerReference,
          },
        });
      }

      if (linked !== undefined) {
        if (event.amountMinor !== null && event.amountMinor !== linked.amountMinor) {
          collector.add({
            type: ReconciliationIssueType.AMOUNT_MISMATCH,
            severity: severityFor(ReconciliationIssueType.AMOUNT_MISMATCH),
            paymentId: linked.id,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Webhook amount (${event.amountMinor.toString()}) differs from payment amount (${linked.amountMinor.toString()})`,
            evidence: {
              externalEventId: event.externalEventId,
              webhookAmountMinor: event.amountMinor.toString(),
              paymentAmountMinor: linked.amountMinor.toString(),
            },
          });
        }
        if (event.currencyCode !== null && event.currencyCode !== linked.currencyCode) {
          collector.add({
            type: ReconciliationIssueType.CURRENCY_MISMATCH,
            severity: severityFor(ReconciliationIssueType.CURRENCY_MISMATCH),
            paymentId: linked.id,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Webhook currency (${event.currencyCode}) differs from payment currency (${linked.currencyCode})`,
            evidence: {
              externalEventId: event.externalEventId,
              webhookCurrency: event.currencyCode,
              paymentCurrency: linked.currencyCode,
            },
          });
        }
        if (
          event.eventType === 'payment.succeeded' &&
          (linked.status === 'FAILED' || linked.status === 'CANCELLED')
        ) {
          collector.add({
            type: ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING,
            severity: severityFor(ReconciliationIssueType.FAILED_OR_INCOMPLETE_PROCESSING),
            paymentId: linked.id,
            webhookEventId: event.id,
            providerReference: event.providerReference,
            details: `Succeeded webhook ${event.externalEventId} is linked to payment in terminal ${linked.status} state`,
            evidence: {
              externalEventId: event.externalEventId,
              paymentStatus: linked.status,
            },
          });
        }
      }
    }

    const lastWebhook = webhookEvents[webhookEvents.length - 1];
    webhookCursor = lastWebhook?.id;
    if (webhookEvents.length < batchSize || webhookCursor === undefined) {
      break;
    }
  }

  return { examined: totalWebhookEventsExamined, matched: matchedRecords };
}
