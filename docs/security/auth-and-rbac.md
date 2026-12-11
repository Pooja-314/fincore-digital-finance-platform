# FinCore — Authentication, Authorization & RBAC Design (Milestone 2)

## 1. Identity & Credential Storage

- **Password Hashing:** Uses Node's built-in memory-hard `scrypt` (`node:crypto`) with a 16-byte cryptographically random per-user salt (`scrypt:<saltHex>:<derivedKeyHex>`) and constant-time `timingSafeEqual` verification. Plaintext passwords are never stored or logged.
- **Password Policy:** Minimum 12 characters, maximum 128 characters, requiring uppercase, lowercase, digit, and special character.
- **Self-Registration Hardening:** `POST /api/v1/auth/register` uses a `.strict()` Zod schema and always persists `role = 'CUSTOMER'`. Supplying `role` or `isActive` is rejected with `400 VALIDATION_ERROR`.
- **Startup Configuration Validation:** `loadConfig()` fails fast at startup if `DATABASE_URL`, `JWT_ACCESS_SECRET` (min 32 chars), or `JWT_REFRESH_SECRET` (min 32 chars, distinct from access secret) are missing or invalid.

## 2. JWT Access Tokens & Refresh Sessions

- **Access Tokens:** Short-lived HS256 JWTs signed with `JWT_ACCESS_SECRET` carrying `sub`, `role`, `customerId`, `type: 'access'`, `jti`, `iss: 'fincore-backend'`, and `aud: 'fincore-api'`.
- **Refresh Sessions (`refresh_sessions`):** Cryptographically random 48-byte opaque tokens (`base64url`). Only the **SHA-256 hex digest** (`token_hash`) is persisted in PostgreSQL.
- **Rotation & Reuse Detection:** `POST /api/v1/auth/refresh` executes entirely inside a PostgreSQL transaction acquiring `SELECT ... FOR UPDATE` on `refresh_sessions` by `token_hash`, conditionally claiming `revoked_at IS NULL` so only one concurrent request can rotate a given token. If an already-revoked token is presented (including by a concurrent losing request), the transaction atomically revokes the entire `family_id`, records an `AUTH_REFRESH_REUSE_DETECTED` audit event, and commits the revocation before returning `401 SESSION_REVOKED`.
- **Logout:** `POST /api/v1/auth/logout` revokes the refresh session and records an append-only `AUTH_LOGOUT` audit event.

## 3. Role-Based Access Control (Deny-by-Default)

| Role           | Scope                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CUSTOMER`     | Own profile (`GET`/`PATCH /api/v1/customers/me`), own accounts, own ledger entries, own transaction journals. Denied access to other customers' resources (`403`) and admin routes (`403`). |
| `SUPPORT`      | Privileged read access to customer accounts, ledger entries, and transaction history for support triage. Denied `ADMIN`-only routes.                                                        |
| `RISK_ANALYST` | Privileged read access to accounts, ledger entries, and transactions for risk investigation. Denied `ADMIN`-only routes.                                                                    |
| `ADMIN`        | Full administrative read access including `GET /api/v1/admin/customers`.                                                                                                                    |

- **IDOR / Horizontal Privilege Escalation Prevention:** Every account, ledger-entry, transaction, payment, and transfer lookup enforces ownership at the API/service layer before returning data. List queries fail closed: a `CUSTOMER` login with no linked customer record gets `403` instead of an unscoped query.

## 4. Reusable Idempotency Infrastructure

- `withIdempotency()` uses PostgreSQL `idempotency_keys` scoped strictly to authenticated principals (`user:<userId>:METHOD:path`, key) with canonical SHA-256 `request_hash`.
- Registration (`POST /api/v1/auth/register`) intentionally does **not** use response-caching idempotency, and `withIdempotency()` also blocks caching any response containing `accessToken`, `refreshToken`, `password`, or `passwordHash`.
- Durable completion (`status = 'COMPLETED'`, `response_status_code`, `response_body`) is `await`ed before sending the HTTP response; persistence failures return `500 IDEMPOTENCY_PERSISTENCE_FAILED` and mark the record `FAILED` rather than silently succeeding.
- Replaying the same `Idempotency-Key` with the identical payload returns the stored status/body with `X-Idempotency-Replayed: true`; a different payload returns `409 IDEMPOTENCY_CONFLICT`; an active in-flight request (`locked_until > now`) returns `409 IDEMPOTENCY_IN_PROGRESS`.
- `FAILED` records and expired `IN_PROGRESS` records (`locked_until <= now`) are safely reclaimed via an atomic conditional `UPDATE` so only one caller can retry.
- _Scope note:_ Financial transfer idempotency is **not** claimed complete until Milestone 3 implements and tests the actual transfer workflow.

## 5. Known Security Limitations (Deferred to Subsequent Milestones)

- Login is limited to five attempts per address in 15 minutes, held in process memory: it resets on restart and is not shared between instances. Behind Docker or a proxy, many users can appear as one address.
- Registration and refresh are not rate-limited. Redis-backed limits, account lockout, and MFA are deferred.
- AI security, retrieval authorization endpoints, and LLM-backed API routes belong to subsequent milestones.
