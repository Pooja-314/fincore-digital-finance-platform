"""Pydantic v2 request and response contracts for FinCore Risk Analytics (Assessment 06)."""

from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class TransactionEvent(BaseModel):
    """Synthetic, PII-free transaction event for risk and operations analysis."""

    model_config = ConfigDict(extra="forbid")

    transaction_id: str = Field(min_length=1, max_length=120)
    account_id: str = Field(min_length=1, max_length=120)
    counterparty_id: str = Field(min_length=1, max_length=120)
    amount: Decimal = Field(gt=Decimal("0"))
    currency_code: str = Field(pattern=r"^[A-Z]{3}$")
    status: Literal["POSTED", "FAILED", "REVERSED", "PENDING"]
    occurred_at: datetime

    @field_validator("amount", mode="before")
    @classmethod
    def reject_binary_float(cls, value: object) -> object:
        if isinstance(value, (float, bool)):
            raise ValueError("amount must be provided as a decimal string or integer, not float")
        return value


class RiskThresholds(BaseModel):
    """Configurable rule-based thresholds for explainable risk evaluation."""

    model_config = ConfigDict(extra="forbid")

    velocity_window_minutes: int = Field(default=15, ge=1, le=1440)
    max_tx_in_window: int = Field(default=5, ge=2, le=1000)
    high_value_threshold: Decimal = Field(default=Decimal("5000.00"), gt=Decimal("0"))
    max_failed_transactions: int = Field(default=3, ge=1, le=100)
    repeated_pattern_min_count: int = Field(default=3, ge=2, le=100)
    frequency_spike_multiplier: Decimal = Field(default=Decimal("3.0"), gt=Decimal("1.0"))


class RiskAnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    transactions: list[TransactionEvent] = Field(min_length=1, max_length=5000)
    thresholds: RiskThresholds = Field(default_factory=RiskThresholds)


class RiskFlag(BaseModel):
    code: Literal[
        "HIGH_VELOCITY",
        "HIGH_VALUE_TRANSACTION",
        "REPEATED_FAILURES",
        "FREQUENCY_SPIKE",
        "REPEATED_PATTERN",
    ]
    severity: Literal["LOW", "MEDIUM", "HIGH"]
    account_id: str
    score_contribution: int = Field(ge=0, le=100)
    explanation: str
    affected_transaction_ids: list[str]


class RiskAnalysisResponse(BaseModel):
    methodology: Literal["RULE_BASED_HEURISTICS_V1"] = "RULE_BASED_HEURISTICS_V1"
    disclaimer: str = (
        "Risk scores and flags are deterministic heuristic indicators for review and do NOT constitute proof of fraud."
    )
    evaluated_transaction_count: int
    overall_risk_score: int = Field(ge=0, le=100)
    risk_band: Literal["LOW_RISK", "REVIEW_RECOMMENDED", "HIGH_RISK_ALERT"]
    flags: list[RiskFlag]


class OperationsReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    transactions: list[TransactionEvent] = Field(min_length=1, max_length=5000)


class CurrencyVolume(BaseModel):
    currency_code: str
    posted_volume: str
    transaction_count: int


class OperationsReportResponse(BaseModel):
    total_transactions: int
    posted_count: int
    failed_count: int
    reversed_count: int
    pending_count: int
    failure_rate_percent: str
    unique_accounts: int
    currency_volumes: list[CurrencyVolume]


class AssistantChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    question: str = Field(min_length=1, max_length=1000)


class AssistantCitation(BaseModel):
    id: int
    source: str
    heading: str
    excerpt: str


class AssistantToolCall(BaseModel):
    name: Literal["get_transfer_status"]
    outcome: Literal["ok", "unauthorized", "forbidden", "not_found", "unavailable"]


class AssistantChatResponse(BaseModel):
    answer: str
    citations: list[AssistantCitation]
    tool_calls: list[AssistantToolCall]
    provider: str
