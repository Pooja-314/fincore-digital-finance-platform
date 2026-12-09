"""FinCore Assessment 05 — Deterministic Python Financial Calculations.

All monetary arithmetic uses `decimal.Decimal` exclusively. Binary floating-point
(`float`) inputs are explicitly rejected to prevent IEEE-754 representation drift.

Rounding Policy:
- Default rounding mode is `ROUND_HALF_EVEN` (banker's rounding) quantized to the
  explicit minor-unit precision of the currency (e.g., USD=2, EUR=2, JPY=0, KWD=3).
- Callers may pass an explicit supported rounding mode (`ROUND_HALF_EVEN`,
  `ROUND_HALF_UP`, `ROUND_DOWN`, `ROUND_UP`).
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import (
    Decimal,
    InvalidOperation,
    ROUND_DOWN,
    ROUND_HALF_EVEN,
    ROUND_HALF_UP,
    ROUND_UP,
)
from time import perf_counter
from typing import Iterable, Mapping, Sequence

CURRENCY_MINOR_UNITS: Mapping[str, int] = {
    "USD": 2,
    "EUR": 2,
    "GBP": 2,
    "INR": 2,
    "JPY": 0,
    "KWD": 3,
}

SUPPORTED_ROUNDING_MODES = frozenset({ROUND_HALF_EVEN, ROUND_HALF_UP, ROUND_DOWN, ROUND_UP})


class FinancialCalculationError(ValueError):
    """Raised when financial calculation inputs violate precision, range, or type rules."""


def get_currency_precision(currency_code: str, custom_precision: int | None = None) -> int:
    if custom_precision is not None:
        if not isinstance(custom_precision, int) or isinstance(custom_precision, bool):
            raise FinancialCalculationError("custom_precision must be an integer")
        if custom_precision < 0 or custom_precision > 6:
            raise FinancialCalculationError("custom_precision must be between 0 and 6")
        return custom_precision

    code = currency_code.strip().upper()
    if code not in CURRENCY_MINOR_UNITS:
        raise FinancialCalculationError(f"Unsupported currency code: {currency_code!r}")
    return CURRENCY_MINOR_UNITS[code]


def parse_decimal(
    value: Decimal | int | str,
    *,
    field_name: str = "value",
    allow_zero: bool = True,
    allow_negative: bool = False,
) -> Decimal:
    """Strictly parses a Decimal, int, or numeric string; rejects floats, bools, NaN, and Inf."""
    if isinstance(value, bool) or isinstance(value, float):
        raise FinancialCalculationError(
            f"{field_name} must be Decimal, int, or str (binary float/bool forbidden)"
        )
    if isinstance(value, Decimal):
        dec = value
    elif isinstance(value, (int, str)):
        if isinstance(value, str) and value.strip() == "":
            raise FinancialCalculationError(f"{field_name} cannot be an empty string")
        try:
            dec = Decimal(str(value).strip())
        except InvalidOperation as exc:
            raise FinancialCalculationError(f"Invalid decimal for {field_name}: {value!r}") from exc
    else:
        raise FinancialCalculationError(f"Unsupported type for {field_name}: {type(value).__name__}")

    if not dec.is_finite():
        raise FinancialCalculationError(f"{field_name} must be finite (NaN/Infinity forbidden)")
    if not allow_negative and dec < Decimal("0"):
        raise FinancialCalculationError(f"{field_name} must not be negative")
    if not allow_zero and dec == Decimal("0"):
        raise FinancialCalculationError(f"{field_name} must not be zero")
    return dec


def _validate_rounding(rounding: str) -> str:
    if rounding not in SUPPORTED_ROUNDING_MODES:
        raise FinancialCalculationError(f"Unsupported rounding mode: {rounding!r}")
    return rounding


def quantize_currency(
    amount: Decimal | int | str,
    currency_code: str,
    *,
    rounding: str = ROUND_HALF_EVEN,
    custom_precision: int | None = None,
    allow_negative: bool = True,
) -> Decimal:
    dec = parse_decimal(amount, field_name="amount", allow_zero=True, allow_negative=allow_negative)
    precision = get_currency_precision(currency_code, custom_precision)
    mode = _validate_rounding(rounding)
    quantum = Decimal("1") if precision == 0 else Decimal("1").scaleb(-precision)
    return dec.quantize(quantum, rounding=mode)


@dataclass(frozen=True)
class FeeResult:
    gross_amount: Decimal
    fee_amount: Decimal
    net_amount: Decimal
    currency_code: str


def calculate_fee(
    amount: Decimal | int | str,
    currency_code: str,
    *,
    percentage_rate: Decimal | int | str,
    fixed_fee: Decimal | int | str = Decimal("0"),
    min_fee: Decimal | int | str = Decimal("0"),
    max_fee: Decimal | int | str | None = None,
    rounding: str = ROUND_HALF_EVEN,
    custom_precision: int | None = None,
) -> FeeResult:
    """Calculates a configurable percentage + fixed fee with optional floor/cap."""
    gross = quantize_currency(
        parse_decimal(amount, field_name="amount", allow_zero=False, allow_negative=False),
        currency_code,
        rounding=rounding,
        custom_precision=custom_precision,
        allow_negative=False,
    )
    rate = parse_decimal(percentage_rate, field_name="percentage_rate", allow_zero=True, allow_negative=False)
    if rate > Decimal("1"):
        raise FinancialCalculationError("percentage_rate must be a decimal fraction <= 1 (e.g., 0.015 for 1.5%)")

    fixed = parse_decimal(fixed_fee, field_name="fixed_fee", allow_zero=True, allow_negative=False)
    floor = parse_decimal(min_fee, field_name="min_fee", allow_zero=True, allow_negative=False)
    cap = (
        parse_decimal(max_fee, field_name="max_fee", allow_zero=True, allow_negative=False)
        if max_fee is not None
        else None
    )
    if cap is not None and cap < floor:
        raise FinancialCalculationError("max_fee must be >= min_fee")

    raw_fee = (gross * rate) + fixed
    if raw_fee < floor:
        raw_fee = floor
    if cap is not None and raw_fee > cap:
        raw_fee = cap

    fee = quantize_currency(
        raw_fee,
        currency_code,
        rounding=rounding,
        custom_precision=custom_precision,
        allow_negative=False,
    )
    if fee > gross:
        raise FinancialCalculationError("Calculated fee cannot exceed gross amount")

    return FeeResult(
        gross_amount=gross,
        fee_amount=fee,
        net_amount=gross - fee,
        currency_code=currency_code.strip().upper(),
    )


@dataclass(frozen=True)
class InterestResult:
    principal: Decimal
    interest_amount: Decimal
    ending_balance: Decimal
    currency_code: str


def calculate_simple_interest(
    principal: Decimal | int | str,
    annual_rate: Decimal | int | str,
    days: int,
    currency_code: str,
    *,
    day_count_basis: int = 365,
    rounding: str = ROUND_HALF_EVEN,
    custom_precision: int | None = None,
) -> InterestResult:
    """Calculates simple interest using exact Decimal arithmetic (principal * rate * days / basis)."""
    if not isinstance(days, int) or isinstance(days, bool) or days < 0:
        raise FinancialCalculationError("days must be a non-negative integer")
    if not isinstance(day_count_basis, int) or isinstance(day_count_basis, bool) or day_count_basis <= 0:
        raise FinancialCalculationError("day_count_basis must be a positive integer")

    prin = quantize_currency(
        parse_decimal(principal, field_name="principal", allow_zero=True, allow_negative=False),
        currency_code,
        rounding=rounding,
        custom_precision=custom_precision,
        allow_negative=False,
    )
    rate = parse_decimal(annual_rate, field_name="annual_rate", allow_zero=True, allow_negative=False)
    if rate > Decimal("1"):
        raise FinancialCalculationError("annual_rate must be a decimal fraction <= 1 (e.g., 0.05 for 5%)")

    raw_interest = prin * rate * Decimal(days) / Decimal(day_count_basis)
    interest = quantize_currency(
        raw_interest,
        currency_code,
        rounding=rounding,
        custom_precision=custom_precision,
        allow_negative=False,
    )
    return InterestResult(
        principal=prin,
        interest_amount=interest,
        ending_balance=prin + interest,
        currency_code=currency_code.strip().upper(),
    )


def calculate_compound_interest(
    principal: Decimal | int | str,
    annual_rate: Decimal | int | str,
    periods_per_year: int,
    years: int,
    currency_code: str,
    *,
    rounding: str = ROUND_HALF_EVEN,
    custom_precision: int | None = None,
) -> InterestResult:
    """Calculates discrete compound interest: P * (1 + r/n)^(n*t) - P using exact Decimal."""
    if not isinstance(periods_per_year, int) or isinstance(periods_per_year, bool) or periods_per_year <= 0:
        raise FinancialCalculationError("periods_per_year must be a positive integer")
    if not isinstance(years, int) or isinstance(years, bool) or years < 0:
        raise FinancialCalculationError("years must be a non-negative integer")

    prin = quantize_currency(
        parse_decimal(principal, field_name="principal", allow_zero=True, allow_negative=False),
        currency_code,
        rounding=rounding,
        custom_precision=custom_precision,
        allow_negative=False,
    )
    rate = parse_decimal(annual_rate, field_name="annual_rate", allow_zero=True, allow_negative=False)
    if rate > Decimal("1"):
        raise FinancialCalculationError("annual_rate must be a decimal fraction <= 1")

    factor = (Decimal("1") + (rate / Decimal(periods_per_year))) ** (periods_per_year * years)
    ending = quantize_currency(
        prin * factor,
        currency_code,
        rounding=rounding,
        custom_precision=custom_precision,
        allow_negative=False,
    )
    return InterestResult(
        principal=prin,
        interest_amount=ending - prin,
        ending_balance=ending,
        currency_code=currency_code.strip().upper(),
    )


@dataclass(frozen=True)
class StatementEntry:
    direction: str  # "CREDIT" or "DEBIT"
    amount: Decimal | int | str
    currency_code: str


@dataclass(frozen=True)
class StatementSummary:
    currency_code: str
    opening_balance: Decimal
    total_credits: Decimal
    total_debits: Decimal
    net_change: Decimal
    closing_balance: Decimal
    transaction_count: int


def aggregate_statement(
    entries: Iterable[StatementEntry],
    currency_code: str,
    *,
    opening_balance: Decimal | int | str = Decimal("0"),
    rounding: str = ROUND_HALF_EVEN,
    custom_precision: int | None = None,
) -> StatementSummary:
    """Aggregates credit and debit entries into exact statement totals for a single currency."""
    target_currency = currency_code.strip().upper()
    get_currency_precision(target_currency, custom_precision)

    opening = quantize_currency(
        opening_balance, target_currency, rounding=rounding, custom_precision=custom_precision
    )
    zero = quantize_currency("0", target_currency, rounding=rounding, custom_precision=custom_precision)
    total_credits = zero
    total_debits = zero
    count = 0

    for entry in entries:
        if entry.currency_code.strip().upper() != target_currency:
            raise FinancialCalculationError(
                f"Entry currency {entry.currency_code!r} does not match statement currency {target_currency!r}"
            )
        amt = quantize_currency(
            parse_decimal(entry.amount, field_name="entry.amount", allow_zero=False, allow_negative=False),
            target_currency,
            rounding=rounding,
            custom_precision=custom_precision,
            allow_negative=False,
        )
        direction = entry.direction.strip().upper()
        if direction == "CREDIT":
            total_credits += amt
        elif direction == "DEBIT":
            total_debits += amt
        else:
            raise FinancialCalculationError(f"Invalid entry direction: {entry.direction!r}")
        count += 1

    net_change = total_credits - total_debits
    return StatementSummary(
        currency_code=target_currency,
        opening_balance=opening,
        total_credits=total_credits,
        total_debits=total_debits,
        net_change=net_change,
        closing_balance=opening + net_change,
        transaction_count=count,
    )


@dataclass(frozen=True)
class ReconciliationResult:
    currency_code: str
    expected_total: Decimal
    actual_total: Decimal
    discrepancy: Decimal
    is_reconciled: bool


def reconcile_totals(
    expected_total: Decimal | int | str,
    actual_total: Decimal | int | str,
    currency_code: str,
    *,
    tolerance: Decimal | int | str = Decimal("0"),
    rounding: str = ROUND_HALF_EVEN,
    custom_precision: int | None = None,
) -> ReconciliationResult:
    """Compares expected vs actual ledger/settlement totals in exact Decimal precision."""
    expected = quantize_currency(
        expected_total, currency_code, rounding=rounding, custom_precision=custom_precision
    )
    actual = quantize_currency(
        actual_total, currency_code, rounding=rounding, custom_precision=custom_precision
    )
    tol = quantize_currency(
        parse_decimal(tolerance, field_name="tolerance", allow_zero=True, allow_negative=False),
        currency_code,
        rounding=rounding,
        custom_precision=custom_precision,
        allow_negative=False,
    )
    discrepancy = actual - expected
    return ReconciliationResult(
        currency_code=currency_code.strip().upper(),
        expected_total=expected,
        actual_total=actual,
        discrepancy=discrepancy,
        is_reconciled=abs(discrepancy) <= tol,
    )


@dataclass(frozen=True)
class BenchmarkResult:
    iterations: int
    elapsed_seconds: float
    ops_per_second: float
    total_fees_computed: Decimal


def run_calculation_benchmark(iterations: int = 5000) -> BenchmarkResult:
    """Deterministic correctness & throughput benchmark over `calculate_fee`."""
    if iterations <= 0:
        raise FinancialCalculationError("iterations must be positive")
    start = perf_counter()
    running_fees = Decimal("0.00")
    for _ in range(iterations):
        res = calculate_fee("199.99", "USD", percentage_rate="0.015", fixed_fee="0.30")
        running_fees += res.fee_amount
    elapsed = max(perf_counter() - start, 1e-9)
    return BenchmarkResult(
        iterations=iterations,
        elapsed_seconds=elapsed,
        ops_per_second=iterations / elapsed,
        total_fees_computed=running_fees,
    )


SAMPLE_CALCULATION_VECTORS: Sequence[Mapping[str, str]] = (
    {
        "case": "usd_standard_fee",
        "amount": "250.00",
        "currency": "USD",
        "percentage_rate": "0.015",
        "fixed_fee": "0.30",
        "expected_fee": "4.05",
        "expected_net": "245.95",
    },
    {
        "case": "jpy_zero_decimal_fee",
        "amount": "10000",
        "currency": "JPY",
        "percentage_rate": "0.0125",
        "fixed_fee": "0",
        "expected_fee": "125",
        "expected_net": "9875",
    },
)
