/** Public surface of payment reconciliation. The implementation lives in ./reconciliation. */
export {
  RECONCILIATION_REPORT_VERSION,
  RECONCILIATION_DEFAULT_BATCH_SIZE,
  RECONCILIATION_DEFAULT_MAX_DISCREPANCIES,
  RECONCILIATION_MAX_PAGE_SIZE,
  type ReconciliationDiscrepancy,
  type ReconciliationReport,
  type ReconciliationRunSummary,
  type ReconciliationEngineOptions,
  type PersistReconciliationInput,
  type PersistReconciliationResult,
  type JournalIntegrityEntry,
  type JournalIntegrityResult,
} from './reconciliation/types.js';
export {
  RECONCILIATION_DROPPED_DEDUP_CACHE_SIZE,
  DiscrepancyCollector,
} from './reconciliation/discrepancies.js';
export { evaluateJournalIntegrity } from './reconciliation/journal-integrity.js';
export {
  runPaymentReconciliation,
  collectReconciliationSnapshot,
} from './reconciliation/engine.js';
export {
  recoverStaleReconciliationRuns,
  runAndPersistReconciliation,
} from './reconciliation/runs.js';
export {
  getReconciliationRun,
  listReconciliationRuns,
  listReconciliationDiscrepancies,
} from './reconciliation/queries.js';
