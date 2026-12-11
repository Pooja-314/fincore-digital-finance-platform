# FinCore — Security Architecture & Trust Boundaries

## 1. Non-Negotiable Safety Policy

- **Synthetic Data Only:** No real customer PII, real payment card numbers (PAN/CVV), or live banking credentials may ever enter the repository, database, logs, or test suites.
- **Sandbox Integrations Only:** All external payment and notification gateways run in sandbox/simulated mode and are explicitly labeled as simulated.
- **Zero Secrets in Git:** `.env` files, private keys, API tokens, and local database dumps are excluded via `.gitignore` and verified before every commit and in CI.

## 2. Trust Boundaries

```text
[ Untrusted Internet / Browser ]
        │  CORS allowlist, Bearer JWT, login rate limit (no TLS: local only)
        ▼
[ Trust Boundary 1: @fincore/frontend (Next.js) ]
        │  No direct DB/Redis access; public env vars only (NEXT_PUBLIC_*)
        ▼
[ Trust Boundary 2: @fincore/backend (Express API) ]
        │  AuthN (JWT + refresh rotation), AuthZ (RBAC + resource ownership),
        │  Schema Validation, Idempotency, Parameterized Prisma Queries
        ├──────────────────────────────┐
        ▼                              ▼
[ Trust Boundary 3: Data Tier ]  [ Trust Boundary 4: Internal Analytics & AI ]
  PostgreSQL 16 + Redis (unused)   fincore-analytics-service (FastAPI)
  (Private network, auth enabled)  (INTERNAL_SERVICE_TOKEN, scoped context)
                                       │
                                       ▼
                                 [ Trust Boundary 5: External/Local LLM ]
                                   Untrusted model output — strictly validated
```

## 3. Application & Infrastructure Security Controls

1. **Identity & Authorization (Assessment 04)**
   - Password hashing via Node's memory-hard `scrypt` with a random per-user salt. Every failed login is recorded as an `AUTH_LOGIN_FAILED` audit event that omits the attempted email and password.
   - Short-lived signed JWT access tokens (`15m`) + revocable refresh tokens stored hashed in PostgreSQL.
   - Strict Role-Based Access Control (`CUSTOMER`, `SUPPORT`, `RISK_ANALYST`, `ADMIN`) plus object-level ownership checks (BOLA/IDOR prevention: a customer can only view or debit wallets they own).

2. **Input Validation & Injection Prevention**
   - All request bodies, path params, query params, and headers are validated at service boundaries (Zod in Express, Pydantic in FastAPI).
   - Prisma parameterized queries prevent SQL injection; strict output encoding prevents XSS.

3. **Webhook & Inter-Service Security**
   - Inbound sandbox payment webhooks require constant-time HMAC signature verification and replay-window enforcement.
   - The Analytics Service requires `INTERNAL_SERVICE_TOKEN`. The Backend does not call it yet. Compose publishes it on loopback only.

4. **Logging & Redaction**
   - Structured JSON logs include `correlationId`, `service`, and `event`. The Backend writes one `http_request` line per request with the method, route shape, status, duration, and internal user ID. It never logs headers, bodies, query strings, or resource IDs.
   - Passwords, JWTs, API keys, webhook secrets, and sensitive headers (`Authorization`, `Cookie`) are redacted centrally before log emission.

## 4. AI Security, Privacy & Responsible Access Controls

> **Design only, not implemented.** FinCore has no AI assistant, LLM calls, retrieval, AI tools, or approval workflow yet. This section describes the intended design.

1. **Tenant & Role Isolation in Retrieval**
   - Retrieval queries filter by the authenticated principal's `owner_id` and `role` **inside the database query** before documents reach the LLM context window—never via post-hoc prompt filtering.

2. **Prompt-Injection Defenses**
   - Untrusted user inputs, transaction memos, and retrieved documents are wrapped in explicit data delimiters and never concatenated into privileged system instructions.
   - Model outputs are treated as untrusted data: every tool call argument is validated against strict schemas and re-authorized against the caller's server-side permissions.

3. **Least-Privilege Tool Calling & MCP Governance**
   - AI tools are registered via an explicit allowlist with read-only defaults.
   - Direct ledger-write tools are prohibited for autonomous execution.

4. **Human-in-the-Loop Approval Gate**
   - Consequential actions (reversals, dispute resolutions, account holds, transfers above `AI_HUMAN_APPROVAL_THRESHOLD_MINOR_UNITS`) transition into a `PENDING_HUMAN_APPROVAL` state and require an authenticated human operator/customer confirmation before `@fincore/backend` executes the mutation.

5. **Budget, Timeout & Degradation Controls**
   - Strict token limits, request timeouts (`LLM_REQUEST_TIMEOUT_MS`), and bounded retries (`LLM_MAX_RETRIES`) prevent resource exhaustion and infinite agent loops.
   - Failure of the AI/LLM layer degrades gracefully without interrupting core financial APIs.
