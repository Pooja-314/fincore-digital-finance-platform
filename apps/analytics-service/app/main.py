"""FinCore FastAPI Risk Analytics & Operations Reporting Service (Assessment 06)."""

from __future__ import annotations

import hmac
import json
import logging
import os
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException
from fastapi.security import APIKeyHeader
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.risk import build_operations_report, evaluate_risk, get_synthetic_sample_dataset
from app.schemas import (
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

    return app


app = create_app()
