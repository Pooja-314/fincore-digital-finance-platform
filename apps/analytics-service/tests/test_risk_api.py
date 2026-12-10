"""Assessment 06 — Deterministic FastAPI Risk Analytics & Operations Reporting tests."""

from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.main import app


@pytest.fixture(autouse=True)
def configure_internal_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("INTERNAL_SERVICE_TOKEN", "test-internal-token")


client = TestClient(app, headers={"X-Internal-Service-Token": "test-internal-token"})


def test_analytics_routes_require_internal_service_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("INTERNAL_SERVICE_TOKEN", "test-internal-token")
    assert client.get(
        "/api/v1/risk/sample-dataset",
        headers={"X-Internal-Service-Token": ""},
    ).status_code == 401
    assert client.get(
        "/api/v1/risk/sample-dataset",
        headers={"X-Internal-Service-Token": "wrong-token"},
    ).status_code == 401
    assert client.get(
        "/api/v1/risk/sample-dataset",
        headers={"X-Internal-Service-Token": "test-internal-token"},
    ).status_code == 200
    monkeypatch.delenv("INTERNAL_SERVICE_TOKEN")
    unconfigured = client.get(
        "/api/v1/risk/sample-dataset",
        headers={"X-Internal-Service-Token": "test-internal-token"},
    )
    assert unconfigured.status_code == 503
    assert client.get("/health", headers={}).status_code == 200


def test_health_readiness_and_sample_dataset() -> None:
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["status"] == "ok"
    assert "X-Correlation-Id" in health.headers

    ready = client.get("/ready")
    assert ready.status_code == 200
    assert ready.json()["status"] == "ready"

    sample = client.get("/api/v1/risk/sample-dataset")
    assert sample.status_code == 200
    assert len(sample.json()) == 4


def test_normal_transactions_return_low_risk() -> None:
    base = datetime(2026, 12, 9, 10, 0, 0, tzinfo=timezone.utc)
    payload = {
        "transactions": [
            {
                "transaction_id": "TX-NORM-1",
                "account_id": "ACCT-1",
                "counterparty_id": "MERCH-1",
                "amount": "25.00",
                "currency_code": "USD",
                "status": "POSTED",
                "occurred_at": base.isoformat(),
            },
            {
                "transaction_id": "TX-NORM-2",
                "account_id": "ACCT-1",
                "counterparty_id": "MERCH-2",
                "amount": "40.00",
                "currency_code": "USD",
                "status": "POSTED",
                "occurred_at": (base + timedelta(hours=2)).isoformat(),
            },
        ]
    }
    res = client.post("/api/v1/risk/analyze", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["methodology"] == "RULE_BASED_HEURISTICS_V1"
    assert body["overall_risk_score"] == 0
    assert body["risk_band"] == "LOW_RISK"
    assert body["flags"] == []


def test_high_velocity_high_value_repeated_failures_and_pattern_detection() -> None:
    base = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    txs = []
    for i in range(5):
        txs.append(
            {
                "transaction_id": f"TX-VEL-{i + 1}",
                "account_id": "ACCT-RISKY",
                "counterparty_id": "MERCH-REPEAT",
                "amount": "6000.00",
                "currency_code": "USD",
                "status": "FAILED" if i < 3 else "POSTED",
                "occurred_at": (base + timedelta(minutes=i)).isoformat(),
            }
        )

    res = client.post("/api/v1/risk/analyze", json={"transactions": txs})
    assert res.status_code == 200
    body = res.json()
    codes = {flag["code"] for flag in body["flags"]}
    assert "HIGH_VELOCITY" in codes
    assert "HIGH_VALUE_TRANSACTION" in codes
    assert "REPEATED_FAILURES" in codes
    assert "REPEATED_PATTERN" in codes
    assert body["overall_risk_score"] == 100
    assert body["risk_band"] == "HIGH_RISK_ALERT"
    assert "NOT constitute proof of fraud" in body["disclaimer"]


def test_operations_reporting_and_invalid_request_rejection() -> None:
    sample_txs = client.get("/api/v1/risk/sample-dataset").json()
    report = client.post("/api/v1/reports/operations", json={"transactions": sample_txs})
    assert report.status_code == 200
    body = report.json()
    assert body["total_transactions"] == 4
    assert body["posted_count"] == 3
    assert body["failed_count"] == 1
    assert body["failure_rate_percent"] == "25.00"
    assert body["currency_volumes"][0]["posted_volume"] == "7665.50"

    # Reject binary float amount & empty transactions list with 422
    bad_float = client.post(
        "/api/v1/risk/analyze",
        json={
            "transactions": [
                {
                    "transaction_id": "TX-FLOAT",
                    "account_id": "ACCT-1",
                    "counterparty_id": "MERCH-1",
                    "amount": 12.34,
                    "currency_code": "USD",
                    "status": "POSTED",
                    "occurred_at": "2026-12-09T10:00:00Z",
                }
            ]
        },
    )
    assert bad_float.status_code == 422

    bad_empty = client.post("/api/v1/risk/analyze", json={"transactions": []})
    assert bad_empty.status_code == 422


def test_reversed_and_pending_transactions_are_counted_but_not_posted_volume() -> None:
    sample = client.get("/api/v1/risk/sample-dataset").json()[0]
    txs = [
        {**sample, "transaction_id": "TX-REV", "status": "REVERSED", "amount": "80.00"},
        {**sample, "transaction_id": "TX-PEND", "status": "PENDING", "amount": "50.00"},
        {**sample, "transaction_id": "TX-POST", "status": "POSTED", "amount": "20.00"},
    ]
    response = client.post("/api/v1/reports/operations", json={"transactions": txs})
    assert response.status_code == 200
    result = response.json()
    assert (result["reversed_count"], result["pending_count"], result["posted_count"]) == (1, 1, 1)
    assert result["currency_volumes"][0]["posted_volume"] == "20.00"
