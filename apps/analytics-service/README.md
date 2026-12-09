# `fincore-analytics-service`

Bounded Python processing, risk analytics, and AI retrieval/orchestration service.

- **Technology Baseline:** Python 3.13, FastAPI, Pydantic, pytest, HTTPX, managed with `uv`.
- **Boundary Rule:** Performs deterministic `Decimal`-based financial calculations, risk scoring, anomaly detection, and provider-agnostic AI/retrieval pipelines. Does **not** directly mutate authoritative PostgreSQL ledger balances; all financial state transitions are executed by `@fincore/backend`.
- **Milestone 0 Scope:** Package boundary and `pyproject.toml` dependency baseline only. Calculation modules and FastAPI routes begin in Assessments 05–06.
