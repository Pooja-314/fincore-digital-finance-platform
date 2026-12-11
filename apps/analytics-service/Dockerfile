FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /app

COPY apps/analytics-service/pyproject.toml apps/analytics-service/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY apps/analytics-service/app ./app
# Documentation the AI Assistant answers from (read-only, no credentials-bearing folders).
COPY docs/architecture ./docs/architecture
COPY docs/security ./docs/security
COPY docs/ops ./docs/ops
ENV PATH="/opt/venv/bin:$PATH"
RUN groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid app --create-home app \
    && chown -R app:app /opt/venv

EXPOSE 8000
USER app
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
