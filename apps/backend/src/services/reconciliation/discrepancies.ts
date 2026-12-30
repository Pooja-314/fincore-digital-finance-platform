import { type Prisma, type ReconciliationIssueType, ReconciliationSeverity } from '@prisma/client';
import { sha256Hex } from '../../lib/crypto.js';
import { type ReconciliationDiscrepancy } from './types.js';

/**
 * Bounded FIFO cache used to deduplicate findings observed after the retained
 * discrepancy cap has been reached. Memory stays constant regardless of how many
 * source records are scanned.
 */
export const RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE = 4096;

/**
 * Collects discrepancies with bounded memory.
 *
 * Retained findings are deduplicated exactly by a Set that can never exceed
 * `maxDiscrepancies`, because a fingerprint is only added to it when the finding
 * is stored. Findings observed after the cap are deduplicated by a fixed-size FIFO
 * cache, so memory does not grow with the number of scanned source records.
 *
 * `droppedDiscrepancyCount` is therefore precisely defined as the number of
 * post-cap findings accepted by the bounded FIFO cache. A duplicate of an older
 * dropped finding that has fallen out of the cache can be counted again; the
 * counter is a deterministic bounded-memory count of omitted findings, not an
 * exact count of every unique omitted fingerprint.
 */
export class DiscrepancyCollector {
  private readonly items: ReconciliationDiscrepancy[] = [];
  private readonly retainedFingerprints = new Set<string>();
  private readonly droppedFingerprints = new Set<string>();
  private readonly droppedFingerprintRing = new Array<string | undefined>(
    RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE,
  ).fill(undefined);
  private droppedRingIndex = 0;
  private droppedRingFilled = 0;
  private acceptedFindings = 0;
  private dropped = 0;

  public constructor(private readonly maxDiscrepancies: number) {}

  public add(input: {
    type: ReconciliationIssueType;
    severity: ReconciliationSeverity;
    paymentId?: string | null;
    webhookEventId?: string | null;
    accountId?: string | null;
    journalId?: string | null;
    providerReference?: string | null;
    details: string;
    evidence?: Prisma.InputJsonValue;
  }): void {
    const details = input.details.slice(0, 1000);
    const paymentId = input.paymentId ?? null;
    const webhookEventId = input.webhookEventId ?? null;
    const accountId = input.accountId ?? null;
    const journalId = input.journalId ?? null;
    const providerReference = input.providerReference ?? null;
    const fingerprint = sha256Hex(
      [
        input.type,
        input.severity,
        paymentId ?? '',
        webhookEventId ?? '',
        accountId ?? '',
        journalId ?? '',
        providerReference ?? '',
        details,
      ].join('|'),
    );

    if (this.retainedFingerprints.has(fingerprint)) {
      return;
    }

    if (this.items.length >= this.maxDiscrepancies) {
      if (this.droppedFingerprints.has(fingerprint)) {
        return;
      }
      this.rememberDroppedFingerprint(fingerprint);
      this.acceptedFindings += 1;
      this.dropped += 1;
      return;
    }

    this.retainedFingerprints.add(fingerprint);
    this.acceptedFindings += 1;
    this.items.push({
      type: input.type,
      severity: input.severity,
      paymentId,
      webhookEventId,
      accountId,
      journalId,
      providerReference,
      details,
      evidence: input.evidence ?? {},
      fingerprint,
    });
  }

  private rememberDroppedFingerprint(fingerprint: string): void {
    if (this.droppedRingFilled === RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE) {
      const evicted = this.droppedFingerprintRing[this.droppedRingIndex];
      if (evicted !== undefined) {
        this.droppedFingerprints.delete(evicted);
      }
    } else {
      this.droppedRingFilled += 1;
    }

    this.droppedFingerprintRing[this.droppedRingIndex] = fingerprint;
    this.droppedRingIndex = (this.droppedRingIndex + 1) % RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE;
    this.droppedFingerprints.add(fingerprint);
  }

  public get totalFindings(): number {
    return this.acceptedFindings;
  }

  public get droppedCount(): number {
    return this.dropped;
  }

  public get findings(): ReconciliationDiscrepancy[] {
    return this.items;
  }
}

export function severityFor(type: ReconciliationIssueType): ReconciliationSeverity {
  switch (type) {
    case 'MISSING_LEDGER_POSTING':
    case 'AMOUNT_MISMATCH':
    case 'CURRENCY_MISMATCH':
    case 'ORPHAN_PROVIDER_EVENT':
    case 'WEBHOOK_PAYMENT_LINK_MISMATCH':
    case 'LEDGER_BALANCE_MISMATCH':
    case 'INCOMPLETE_TERMINAL_PAYMENT':
      return ReconciliationSeverity.CRITICAL;
    case 'DUPLICATE_PROVIDER_REFERENCE':
    case 'FAILED_OR_INCOMPLETE_PROCESSING':
    case 'STALE_WEBHOOK':
    case 'MISSING_PROVIDER_EVENT':
    case 'JOURNAL_SHAPE_MISMATCH':
      return ReconciliationSeverity.WARNING;
    default:
      return ReconciliationSeverity.WARNING;
  }
}
