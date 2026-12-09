# `@fincore/frontend`

Customer and operator web interface for FinCore.

- **Technology Baseline:** Next.js App Router, React, TypeScript, Tailwind CSS, TanStack Query.
- **Boundary Rule:** Communicates exclusively with `@fincore/backend` over versioned REST APIs (`/api/v1`). Never connects directly to PostgreSQL, Redis, or internal provider credentials.
- **Milestone 0 Scope:** Package boundary and strict TypeScript configuration only. UI screens and AI-assisted UX features begin in Assessment 01.
