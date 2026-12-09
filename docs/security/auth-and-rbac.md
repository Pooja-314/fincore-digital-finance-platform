# FinCore — Authentication, Authorization & RBAC Design (Milestone 2)

## 1. Identity & Credential Storage

- **Password Hashing:** Uses Node's built-in memory-hard `scrypt` (`node:crypto`) with a 16-byte cryptographically random per-user salt (`scrypt:<saltHex>:<derivedKeyHex>`) and constant-time `timingSafeEqual` verification. Plaintext passwords are never stored or logged.
- **Password Policy:** Minimum 12 characters, maximum 128 characters, requiring uppercase, lowercase, digit, and special character.
- **Self-Registration Hardening:** `POST /api/v1/auth/register` uses a `.strict()` Zod schema and always persists `role = 'CUSTOMER'`. Supplying `role` or `isActive` is rejected with `400 VALIDATION_ERROR`.
- **Startup Configuration Validation:** `loadConfig()` fails fast at startup if `DATABASE_URL`, `JWT_ACCESS_SECRET` (min 32 chars), or `JWT_REFRESH_SECRET` (min 32 chars, distinct from access secret) are missing or invalid.

## 2. JWT Access Tokens & Refresh Sessions

- **Access Tokens:** Short-lived HS256 JWTs signed with `JWT_ACCESS_SECRET` carrying `sub`, `role`, `customerId`, `type: 'access'`, `jti`, `iss: 'fincore-backend'`, and `aud: 'fincore-api'`.
- **Refresh Sessions (`refresh_sessions`):** Cryptographically random 48-byte opaque tokens (`base64url`). Only the **SHA-256 hex digest** (`token_hash`) is persisted in PostgreSQL.
- **Rotation & Reuse Detection:** `POST /api/v1/auth/refresh` atomically creates a replacement session in the same `family_id` and revokes the old session. Presenting an already-revoked refresh token revokes the entire `family_id` and returns `401 SESSION_REVOKED`.
- **Logout:** `POST /api/v1/auth/logout` revokes the refresh session and records an append-only `AUTH_LOGOUT` audit event.

## 3. Role-Based Access Control (Deny-by-Default)

| Role           | Scope                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CUSTOMER`     | Own profile (`GET`/`PATCH /api/v1/customers/me`), own accounts, own ledger entries, own transaction journals. Denied access to other customers' resources (`403`) and admin routes (`403`). |
| `SUPPORT`      | Privileged read access to customer accounts, ledger entries, and transaction history for support triage. Denied `ADMIN`-only routes.                                                        |
| `RISK_ANALYST` | Privileged read access to accounts, ledger entries, and transactions for risk investigation. Denied `ADMIN`-only routes.                                                                    |
| `ADMIN`        | Full administrative read access including `GET /api/v1/admin/customers`.                                                                                                                    |

- **IDOR / Horizontal Privilege Escalation Prevention:** Every account, ledger-entry, and transaction query enforces `assertCustomerOwnershipOrPrivileged()` at the API/service layer before returning data.

## 4. Reusable Idempotency Infrastructure

- `createIdempotencyMiddleware()` uses PostgreSQL `idempotency_keys` scoped by `(actor:METHOD:path, key)` with canonical SHA-256 `request_hash`.
- Replaying the same `Idempotency-Key` with the identical payload returns the stored status/body with `X-Idempotency-Replayed: true`.
- Replaying the same `Idempotency-Key` with a different payload returns `409 IDEMPOTENCY_CONFLICT`.
- _Scope note:_ Financial transfer idempotency is **not** claimed complete until Milestone 3 implements and tests the actual transfer workflow.

## 5. Known Security Limitations (Deferred to Subsequent Milestones)

- Redis-backed login rate limiting / account lockout and MFA are deferred to Assessment 04 hardening / subsequent milestones.
- AI security, retrieval authorization endpoints, and LLM-backed API routes belong to subsequent milestones.
