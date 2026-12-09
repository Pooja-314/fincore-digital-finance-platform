/**
 * FinCore Backend Service Boundary (Milestone 0).
 *
 * Express.js application bootstrap, authentication/authorization middleware,
 * double-entry ledger services, payment orchestration, and AI gateway endpoints
 * will be implemented starting in Assessments 02–04.
 */
export const BACKEND_SERVICE_BOUNDARY = {
  service: '@fincore/backend',
  runtime: 'Node.js / Express.js / Prisma ORM',
  role: 'Primary Business API & System-of-Record Writer',
} as const;
