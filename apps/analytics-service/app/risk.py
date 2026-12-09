"""FinCore Assessment 06 — Rule-Based Risk Analytics & Operations Reporting.

Scoring Methodology (RULE_BASED_HEURISTICS_V1):
- Purely deterministic, configurable rule-based heuristics (NOT a trained ML model).
- Evaluates five independent signals per account:
  1. HIGH_VELOCITY (+30): >= `max_tx_in_window` transactions within `velocity_window_minutes`.
  2. HIGH_VALUE_TRANSACTION (+25): one or more transactions >= `high_value_threshold`.
  3. REPEATED_FAILURES (+25): >= `max_failed_transactions` FAILED transactions.
  4. FREQUENCY_SPIKE (+20): recent half of observed window has >= `frequency_spike_multiplier`
     times the transaction count of the earlier baseline half (with at least 3 recent txns).
  5. REPEATED_PATTERN (+20): >= `repeated_pattern_min_count` transactions sharing the exact
     `(account_id, counterparty_id, amount, currency_code)` tuple.
- Overall risk score is capped at 100.
  - 0..24  -> LOW_RISK
  - 25..59 -> REVIEW_RECOMMENDED
  - 60..100 -> HIGH_RISK_ALERT
- Risk scores are indicators for human/operator review and NEVER proof of fraud.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_EVEN

from app.schemas import (
    CurrencyVolume,
    OperationsReportResponse,
    RiskAnalysisRequest,
    RiskAnalysisResponse,
    RiskFlag,
    TransactionEvent,
)


def evaluate_risk(request: RiskAnalysisRequest) -> RiskAnalysisResponse:
    thresholds = request.thresholds
    by_account: dict[str, list[TransactionEvent]] = defaultdict(list)
    for tx in request.transactions:
        by_account[tx.account_id].append(tx)

    flags: list[RiskFlag] = []
    total_score = 0

    for account_id, events in sorted(by_account.items()):
        ordered = sorted(events, key=lambda e: e.occurred_at)

        # 1. High-velocity sliding window check
        window = timedelta(minutes=thresholds.velocity_window_minutes)
        best_window_ids: list[str] = []
        left = 0
        for right in range(len(ordered)):
            while ordered[right].occurred_at - ordered[left].occurred_at > window:
                left += 1
            if right - left + 1 >= thresholds.max_tx_in_window and (right - left + 1) > len(best_window_ids):
                best_window_ids = [e.transaction_id for e in ordered[left : right + 1]]

        if best_window_ids:
            flags.append(
                RiskFlag(
                    code="HIGH_VELOCITY",
                    severity="HIGH",
                    account_id=account_id,
                    score_contribution=30,
                    explanation=(
                        f"Account executed {len(best_window_ids)} transactions within "
                        f"{thresholds.velocity_window_minutes} minutes (threshold: {thresholds.max_tx_in_window})."
                    ),
                    affected_transaction_ids=best_window_ids,
                )
            )
            total_score += 30

        # 2. High-value transaction check
        high_val = [e for e in ordered if e.amount >= thresholds.high_value_threshold]
        if high_val:
            flags.append(
                RiskFlag(
                    code="HIGH_VALUE_TRANSACTION",
                    severity="MEDIUM",
                    account_id=account_id,
                    score_contribution=25,
                    explanation=(
                        f"{len(high_val)} transaction(s) met or exceeded high-value threshold "
                        f"{thresholds.high_value_threshold}."
                    ),
                    affected_transaction_ids=[e.transaction_id for e in high_val],
                )
            )
            total_score += 25

        # 3. Repeated failed transactions check
        failed = [e for e in ordered if e.status == "FAILED"]
        if len(failed) >= thresholds.max_failed_transactions:
            flags.append(
                RiskFlag(
                    code="REPEATED_FAILURES",
                    severity="HIGH",
                    account_id=account_id,
                    score_contribution=25,
                    explanation=(
                        f"Account recorded {len(failed)} FAILED transactions "
                        f"(threshold: {thresholds.max_failed_transactions})."
                    ),
                    affected_transaction_ids=[e.transaction_id for e in failed],
                )
            )
            total_score += 25

        # 4. Rapid frequency spike check (second half vs first half of observed time span)
        if len(ordered) >= 4:
            span = ordered[-1].occurred_at - ordered[0].occurred_at
            if span > timedelta(0):
                midpoint = ordered[0].occurred_at + (span / 2)
                early = [e for e in ordered if e.occurred_at < midpoint]
                recent = [e for e in ordered if e.occurred_at >= midpoint]
                if len(early) >= 1 and len(recent) >= 3:
                    ratio = Decimal(len(recent)) / Decimal(len(early))
                    if ratio >= thresholds.frequency_spike_multiplier:
                        flags.append(
                            RiskFlag(
                                code="FREQUENCY_SPIKE",
                                severity="MEDIUM",
                                account_id=account_id,
                                score_contribution=20,
                                explanation=(
                                    f"Recent transaction count ({len(recent)}) is {ratio.quantize(Decimal('0.01'))}x "
                                    f"the earlier baseline ({len(early)})."
                                ),
                                affected_transaction_ids=[e.transaction_id for e in recent],
                            )
                        )
                        total_score += 20

        # 5. Repeated identical-pattern check
        pattern_groups: dict[tuple[str, Decimal, str], list[str]] = defaultdict(list)
        for e in ordered:
            pattern_groups[(e.counterparty_id, e.amount, e.currency_code)].append(e.transaction_id)
        for (counterparty_id, amount, currency), tx_ids in pattern_groups.items():
            if len(tx_ids) >= thresholds.repeated_pattern_min_count:
                flags.append(
                    RiskFlag(
                        code="REPEATED_PATTERN",
                        severity="MEDIUM",
                        account_id=account_id,
                        score_contribution=20,
                        explanation=(
                            f"Repeated identical transfer pattern ({len(tx_ids)}x {amount} {currency} "
                            f"to counterparty {counterparty_id})."
                        ),
                        affected_transaction_ids=tx_ids,
                    )
                )
                total_score += 20

    capped_score = min(total_score, 100)
    if capped_score >= 60:
        band = "HIGH_RISK_ALERT"
    elif capped_score >= 25:
        band = "REVIEW_RECOMMENDED"
    else:
        band = "LOW_RISK"

    return RiskAnalysisResponse(
        evaluated_transaction_count=len(request.transactions),
        overall_risk_score=capped_score,
        risk_band=band,
        flags=flags,
    )


def build_operations_report(transactions: list[TransactionEvent]) -> OperationsReportResponse:
    posted_count = sum(1 for t in transactions if t.status == "POSTED")
    failed_count = sum(1 for t in transactions if t.status == "FAILED")
    reversed_count = sum(1 for t in transactions if t.status == "REVERSED")
    pending_count = sum(1 for t in transactions if t.status == "PENDING")

    failure_rate = (
        (Decimal(failed_count) * Decimal("100") / Decimal(len(transactions))).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_EVEN
        )
        if transactions
        else Decimal("0.00")
    )

    by_currency: dict[str, tuple[Decimal, int]] = {}
    for t in transactions:
        prev_vol, prev_cnt = by_currency.get(t.currency_code, (Decimal("0"), 0))
        add_vol = t.amount if t.status == "POSTED" else Decimal("0")
        by_currency[t.currency_code] = (prev_vol + add_vol, prev_cnt + 1)

    volumes = [
        CurrencyVolume(
            currency_code=code,
            posted_volume=str(vol),
            transaction_count=cnt,
        )
        for code, (vol, cnt) in sorted(by_currency.items())
    ]

    return OperationsReportResponse(
        total_transactions=len(transactions),
        posted_count=posted_count,
        failed_count=failed_count,
        reversed_count=reversed_count,
        pending_count=pending_count,
        failure_rate_percent=str(failure_rate),
        unique_accounts=len({t.account_id for t in transactions}),
        currency_volumes=volumes,
    )


def get_synthetic_sample_dataset() -> list[TransactionEvent]:
    """Deterministic, PII-free synthetic dataset for local testing and reviewer inspection."""
    base = datetime(2026, 12, 9, 10, 0, 0, tzinfo=timezone.utc)
    return [
        TransactionEvent(
            transaction_id="SYN-TX-001",
            account_id="ACCT-SYN-A",
            counterparty_id="MERCH-SYN-01",
            amount=Decimal("45.00"),
            currency_code="USD",
            status="POSTED",
            occurred_at=base,
        ),
        TransactionEvent(
            transaction_id="SYN-TX-002",
            account_id="ACCT-SYN-A",
            counterparty_id="MERCH-SYN-02",
            amount=Decimal("120.50"),
            currency_code="USD",
            status="POSTED",
            occurred_at=base + timedelta(minutes=30),
        ),
        TransactionEvent(
            transaction_id="SYN-TX-003",
            account_id="ACCT-SYN-B",
            counterparty_id="MERCH-SYN-99",
            amount=Decimal("7500.00"),
            currency_code="USD",
            status="POSTED",
            occurred_at=base + timedelta(minutes=35),
        ),
        TransactionEvent(
            transaction_id="SYN-TX-004",
            account_id="ACCT-SYN-B",
            counterparty_id="MERCH-SYN-99",
            amount=Decimal("500.00"),
            currency_code="USD",
            status="FAILED",
            occurred_at=base + timedelta(minutes=36),
        ),
    ]
