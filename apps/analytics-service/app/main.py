"""FinCore FastAPI Risk Analytics & Operations Reporting Service (Assessment 06)."""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import FastAPI, Request, Response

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


def create_app() -> FastAPI:
    app = FastAPI(
        title="FinCore Risk Analytics Service",
        version="0.3.0",
        description=(
            "Bounded FastAPI service for deterministic rule-based transaction risk analysis "
            "and operations reporting on synthetic financial datasets."
        ),
    )

    @app.middleware("http")
    async def structured_logging_middleware(request: Request, call_next) -> Response:
        correlation_id = request.headers.get("x-correlation-id") or str(uuid4())
        response = await call_next(request)
        response.headers["X-Correlation-Id"] = correlation_id
        logger.info(
            json.dumps(
                {
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                    "service": "fincore-analytics-service",
                    "event": "http_request",
                    "method": request.method,
                    "path": request.url.path,
                    "status_code": response.status_code,
                    "correlation_id": correlation_id,
                }
            )
        )
        return response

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

    @app.get("/api/v1/risk/sample-dataset", response_model=list[TransactionEvent])
    def sample_dataset() -> list[TransactionEvent]:
        return get_synthetic_sample_dataset()

    @app.post("/api/v1/risk/analyze", response_model=RiskAnalysisResponse)
    def analyze_risk(payload: RiskAnalysisRequest) -> RiskAnalysisResponse:
        return evaluate_risk(payload)

    @app.post("/api/v1/reports/operations", response_model=OperationsReportResponse)
    def operations_report(payload: OperationsReportRequest) -> OperationsReportResponse:
        return build_operations_report(payload.transactions)

    return app


app = create_app()
