"""FinCore FastAPI Risk Analytics & Operations Reporting Service (Assessment 06)."""

from __future__ import annotations

import hmac
import json
import logging
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from uuid import uuid4

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.security import APIKeyHeader
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.assistant.knowledge import KnowledgeIndex, default_docs_dir, load_chunks
from app.assistant.llm import LLMProvider, LLMProviderError, provider_from_env
from app.assistant.service import answer_question
from app.assistant.tools import TransferStatusTool, transfer_tool_from_env
from app.risk import build_operations_report, evaluate_risk, get_synthetic_sample_dataset
from app.schemas import (
    AssistantChatRequest,
    AssistantChatResponse,
    OperationsReportRequest,
    OperationsReportResponse,
    RiskAnalysisRequest,
    RiskAnalysisResponse,
    TransactionEvent,
)

logger = logging.getLogger("fincore.analytics")
if not logger.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(handler)
logger.setLevel(logging.INFO)

internal_service_token = APIKeyHeader(name="X-Internal-Service-Token", auto_error=False)


class StructuredLoggingMiddleware:
    """Pure ASGI middleware avoids BaseHTTPMiddleware call_next task-group stalls."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request_headers = dict(scope.get("headers", []))
        correlation_id = request_headers.get(b"x-correlation-id") or str(uuid4()).encode()
        status_code = 500

        async def send_with_correlation(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
                headers = list(message.get("headers", []))
                if not any(name.lower() == b"x-correlation-id" for name, _ in headers):
                    headers.append((b"x-correlation-id", correlation_id))
                message = {**message, "headers": headers}
            await send(message)

        try:
            await self.app(scope, receive, send_with_correlation)
        finally:
            logger.info(
                json.dumps(
                    {
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                        "service": "fincore-analytics-service",
                        "event": "http_request",
                        "method": scope.get("method", ""),
                        "path": scope.get("path", ""),
                        "status_code": status_code,
                        "correlation_id": correlation_id.decode("utf-8", errors="replace"),
                    }
                )
            )


def require_internal_service_token(token: str | None = Depends(internal_service_token)) -> None:
    expected_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
    if not expected_token:
        raise HTTPException(status_code=503, detail="Internal service authentication is not configured")
    if not token or not hmac.compare_digest(token, expected_token):
        raise HTTPException(
            status_code=401,
            detail="Invalid or missing internal service token",
            headers={"WWW-Authenticate": "InternalServiceToken"},
        )


@lru_cache(maxsize=4)
def _index_for(docs_dir: str) -> KnowledgeIndex:
    return KnowledgeIndex(load_chunks(Path(docs_dir)))


@dataclass
class AssistantDeps:
    index: KnowledgeIndex
    provider: LLMProvider
    tool: TransferStatusTool


def get_assistant_deps() -> AssistantDeps:
    try:
        provider = provider_from_env()
    except LLMProviderError as exc:
        raise HTTPException(status_code=503, detail="Assistant language model is not configured") from exc
    return AssistantDeps(_index_for(str(default_docs_dir())), provider, transfer_tool_from_env())


def create_app() -> FastAPI:
    app = FastAPI(
        title="FinCore Risk Analytics Service",
        version="0.3.0",
        description=(
            "Bounded FastAPI service for deterministic rule-based transaction risk analysis "
            "and operations reporting on synthetic financial datasets."
        ),
    )

    app.add_middleware(StructuredLoggingMiddleware)

    @app.get("/health")
    def health() -> dict[str, str]:
        return {
            "status": "ok",
            "service": "fincore-analytics-service",
            "timestamp": datetime.now(timezone.utc).isoformat(),
        }

    @app.get("/ready")
    def ready() -> dict[str, object]:
        return {
            "status": "ready",
            "service": "fincore-analytics-service",
            "mode": "rule_based_analytics",
        }

    @app.get(
        "/api/v1/risk/sample-dataset",
        response_model=list[TransactionEvent],
        dependencies=[Depends(require_internal_service_token)],
    )
    def sample_dataset() -> list[TransactionEvent]:
        return get_synthetic_sample_dataset()

    @app.post(
        "/api/v1/risk/analyze",
        response_model=RiskAnalysisResponse,
        dependencies=[Depends(require_internal_service_token)],
    )
    def analyze_risk(payload: RiskAnalysisRequest) -> RiskAnalysisResponse:
        return evaluate_risk(payload)

    @app.post(
        "/api/v1/reports/operations",
        response_model=OperationsReportResponse,
        dependencies=[Depends(require_internal_service_token)],
    )
    def operations_report(payload: OperationsReportRequest) -> OperationsReportResponse:
        return build_operations_report(payload.transactions)

    @app.post(
        "/api/v1/assistant/chat",
        response_model=AssistantChatResponse,
        dependencies=[Depends(require_internal_service_token)],
    )
    def assistant_chat(
        payload: AssistantChatRequest,
        deps: AssistantDeps = Depends(get_assistant_deps),
        x_user_authorization: str | None = Header(default=None),
    ) -> AssistantChatResponse:
        try:
            result = answer_question(
                payload.question, x_user_authorization, deps.index, deps.provider, deps.tool
            )
        except LLMProviderError as exc:
            logger.warning(json.dumps({"event": "assistant_llm_failure", "provider": deps.provider.name}))
            raise HTTPException(status_code=502, detail="Assistant language model is unavailable") from exc
        return AssistantChatResponse(
            answer=result.answer,
            citations=result.citations,  # type: ignore[arg-type]
            tool_calls=result.tool_calls,  # type: ignore[arg-type]
            provider=deps.provider.name,
        )

    return app


app = create_app()
