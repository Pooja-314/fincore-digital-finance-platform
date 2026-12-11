# `@fincore/frontend`

The FinCore web application: a wallet for customers and an operations console for staff. Built with Next.js App Router, React, TypeScript, Tailwind CSS, TanStack Query, React Hook Form, Zod, Recharts, and Lucide icons.

FinCore is an educational financial simulation. No real money or banking services are involved.

## Run locally

The backend must be running and must allow this origin through `CORS_ALLOWED_ORIGINS`, which by default means port 3000. If it is not at `http://localhost:4000`, set `NEXT_PUBLIC_FINCORE_API_URL` **before building**, because it is compiled into the pages.

```bash
npm install
npm run dev --workspace @fincore/frontend
```

## Screens

| Path                       | Who              | What                                                                  |
| -------------------------- | ---------------- | --------------------------------------------------------------------- |
| `/login`, `/register`      | Anyone           | Sign in, or create a customer account (which starts without a wallet) |
| `/dashboard`               | Customer         | Balance, money in and out, recent activity                            |
| `/accounts`, `/accounts/…` | Customer         | Wallets, balances, and ledger entries                                 |
| `/transfers`               | Customer         | Send money: form, confirmation, receipt                               |
| `/payments`                | Customer         | Simulated deposits and their status                                   |
| `/transactions`            | Customer         | All activity, with filters                                            |
| `/ops`                     | Staff            | Service status, discrepancies, recent runs                            |
| `/ops/reconciliation`      | Analysts, admins | Live report, saved runs, and running a new one                        |
| `/ops/activity`            | Staff            | Every ledger posting and payment                                      |
| `/ops/notifications`       | Staff            | Notifications that could not be delivered                             |

## How it fits together

- `src/lib/api.ts` is the only code that calls the API. It attaches and refreshes tokens.
- `src/lib/session.tsx` holds who is signed in, and `src/lib/queries.ts` holds every read.
- `src/lib/finance.ts` derives the dashboard figures. Nothing is estimated: amounts stay in integer minor units, currencies are never added together, and charts use only records the API returned.
- `src/components/ui/` is the design system. Colors and type are defined in `src/app/globals.css`.

## Security

- **The backend decides access.** Hiding a page from the wrong role is only a convenience.
- **Duplicate submissions:** every transfer, deposit, and reconciliation run has an `Idempotency-Key`. Retrying an unchanged request reuses it.
- **Tokens** are kept in `sessionStorage`, because the API returns them as JSON rather than in an HttpOnly cookie. They last only as long as the tab, but a script running on the page could read them.
- **Saved recipients** (a name and an account ID) stay in the browser's `localStorage`.

## Tests

```bash
node --test "apps/frontend/tests/*.test.mjs"
```

`e2e/` holds browser tests that run against a mock API with invented data. They show how the screens behave and prove nothing about the backend. Instructions are in `e2e/run.mjs`.

## Known limits

- A recipient is chosen by account ID, because the API has no recipient directory.
- The API has no list of transfers, so "Recent transfers" comes from ledger transactions.
- Search covers only the page of activity being shown.
- A deposit stays pending until a signed sandbox webhook confirms it.
- There is no AI assistant.
