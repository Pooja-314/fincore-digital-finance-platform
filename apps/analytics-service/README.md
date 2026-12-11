# `fincore-analytics-service`

Bounded Python processing, risk analytics, and AI retrieval/orchestration service.

- **Technology Baseline:** Python 3.13, FastAPI, Pydantic, pytest, HTTPX, managed with `uv`.
- **Boundary Rule:** Performs deterministic `Decimal`-based financial calculations, risk scoring, anomaly detection, and provider-agnostic AI/retrieval pipelines. Does **not** directly mutate authoritative PostgreSQL ledger balances; all financial state transitions are executed by `@fincore/backend`.
- **Milestone 0 Scope:** Package boundary and `pyproject.toml` dependency baseline only. Calculation modules and FastAPI routes begin in Assessments 05–06.

## FinCore AI Assistant

`POST /api/v1/assistant/chat` (internal token). The backend exposes it to signed-in users as
`POST /api/v1/assistant/chat` and the frontend as the **Assistant** page (`/assistant`,
`/ops/assistant`).

- **Retrieval:** BM25 keyword search over `docs/architecture`, `docs/security` and `docs/ops`,
  split by heading. Code blocks and lines that look like credentials are not indexed.
  Hand-off notes, Postman files and incident evidence are excluded.
- **Citations:** answers cite sources as `[n]`. Citations that match no retrieved source are
  removed, and an answer with no valid citation is replaced by "I could not find this in the
  FinCore documentation."
- **Tool:** a question naming a transfer ID runs one read-only `GET /api/v1/transfers/{id}`
  on the backend with the end user's own bearer token. The backend's role and ownership
  rules decide access. The assistant cannot create, change or reverse anything.
- **Providers** (`ASSISTANT_LLM_PROVIDER`):
  - `mock` (default): deterministic and offline. It quotes the best-matching sentence from
    each source. Used by the tests.
  - `openai`: any OpenAI-compatible Chat Completions API. Set `ASSISTANT_LLM_BASE_URL`,
    `ASSISTANT_LLM_MODEL` and, if needed, `ASSISTANT_LLM_API_KEY`. A free local option is
    Ollama (`http://localhost:11434/v1`).
- **Failures:** misconfigured provider → 503; provider error → 502; transfer service down →
  "unavailable" answer. The backend returns 503 when the assistant is not configured.

Tests: `tests/test_assistant.py`. Backend proxy tests: `apps/backend/tests/assistant.unit.test.ts`.
