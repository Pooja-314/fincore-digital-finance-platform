# `@fincore/frontend`

Customer wallet web application built with Next.js App Router, React, TypeScript, and TanStack Query.

## Run locally

Set `NEXT_PUBLIC_FINCORE_API_URL` to the backend origin if it is not `http://localhost:4000`, then run:

```bash
npm install
npm run dev --workspace @fincore/frontend
```

The backend must be reachable at that origin and allow the frontend origin through `CORS_ALLOWED_ORIGINS`. Customer accounts must already exist in the backend; the frontend uses the backend's existing login flow.

## Implemented customer flows

- Login, access-token refresh, and refresh-session logout through `/api/v1/auth/*`.
- Account listing and ledger-derived balance reads through `/api/v1/accounts`.
- Paginated posted transaction history through `/api/v1/transactions`.
- Atomic transfer creation through `POST /api/v1/transfers` with a stable `Idempotency-Key` for retries.
- Synthetic-data notice, validation, loading, error, empty, and success states.

Amounts are parsed and formatted as integer minor units according to the currency precision returned by the backend. The transfer form requires the recipient account UUID because that is the identifier accepted by the current transfer contract.

The backend does not currently expose a transfer lookup endpoint. The UI displays the authoritative transfer result returned by transfer creation; later activity comes from the transaction-history endpoint.

Access and refresh tokens are held in browser `sessionStorage` because the current backend returns token JSON and does not set an HttpOnly cookie. This keeps the session scoped to the browser tab, but JavaScript can read the tokens. The frontend never connects directly to PostgreSQL or Redis and contains no backend secrets.

## Contract references

- Backend route and response implementations: `apps/backend/src/routes/` and `apps/backend/src/services/auth.service.ts` / `transfer.service.ts`.
- Published API contract: `docs/contracts/openapi.yaml`.
