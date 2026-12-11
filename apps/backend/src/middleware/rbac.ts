import { type NextFunction, type Request, type Response } from 'express';
import { type UserRole } from '@prisma/client';
import { ForbiddenError, UnauthorizedError } from '../lib/errors.js';

export const PRIVILEGED_READ_ROLES: readonly UserRole[] = ['ADMIN', 'SUPPORT', 'RISK_ANALYST'];

/**
 * Deny-by-default RBAC middleware.
 * Rejects unauthenticated callers (401) and any authenticated caller whose role
 * is not explicitly in `allowedRoles` (403).
 */
export function requireRoles(...allowedRoles: UserRole[]) {
  const allowed = new Set<UserRole>(allowedRoles);
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }
    if (!allowed.has(req.auth.role)) {
      next(new ForbiddenError('Insufficient role permissions for this resource'));
      return;
    }
    next();
  };
}

/**
 * Returns the customer a non-privileged caller may read. Fails closed: a login without a
 * linked customer record is denied instead of producing an unscoped (or null-scoped) query.
 */
export function requireLinkedCustomerId(auth: NonNullable<Request['auth']>): string {
  if (!auth.customerId) {
    throw new ForbiddenError('No customer profile linked to this user');
  }
  return auth.customerId;
}

/**
 * Verifies that the authenticated caller either holds a privileged staff role
 * or owns the target customerId (prevents horizontal privilege escalation / IDOR).
 */
export function assertCustomerOwnershipOrPrivileged(
  auth: NonNullable<Request['auth']>,
  targetCustomerId: string | null,
): void {
  if (PRIVILEGED_READ_ROLES.includes(auth.role)) {
    return;
  }
  if (!auth.customerId || !targetCustomerId || auth.customerId !== targetCustomerId) {
    throw new ForbiddenError('You are not authorized to access this customer resource');
  }
}
