"""Assessment 05 — Deterministic pytest suite for Python Decimal financial calculations."""

from decimal import Decimal, ROUND_HALF_EVEN, ROUND_HALF_UP

import pytest

from app.calculations import (
    FinancialCalculationError,
    SAMPLE_CALCULATION_VECTORS,
    StatementEntry,
    aggregate_statement,
    calculate_compound_interest,
    calculate_fee,
    calculate_simple_interest,
    parse_decimal,
    quantize_currency,
    reconcile_totals,
    run_calculation_benchmark,
)


def test_exact_decimal_fee_and_sample_vectors() -> None:
    for vec in SAMPLE_CALCULATION_VECTORS:
        res = calculate_fee(
            vec["amount"],
            vec["currency"],
            percentage_rate=vec["percentage_rate"],
            fixed_fee=vec["fixed_fee"],
        )
        assert res.fee_amount == Decimal(vec["expected_fee"])
        assert res.net_amount == Decimal(vec["expected_net"])
        assert res.fee_amount + res.net_amount == res.gross_amount


def test_rounding_boundaries_half_even_vs_half_up() -> None:
    # 0.005 rounds to 0.00 under ROUND_HALF_EVEN (even) and 0.01 under ROUND_HALF_UP
    assert quantize_currency("0.005", "USD", rounding=ROUND_HALF_EVEN) == Decimal("0.00")
    assert quantize_currency("0.005", "USD", rounding=ROUND_HALF_UP) == Decimal("0.01")
    # 0.015 rounds to 0.02 under both ROUND_HALF_EVEN and ROUND_HALF_UP
    assert quantize_currency("0.015", "USD", rounding=ROUND_HALF_EVEN) == Decimal("0.02")
    assert quantize_currency("0.015", "USD", rounding=ROUND_HALF_UP) == Decimal("0.02")


def test_multi_currency_precision_and_very_small_and_large_values() -> None:
    # Zero-decimal JPY, 3-decimal KWD
    assert quantize_currency("1234.6", "JPY") == Decimal("1235")
    assert quantize_currency("10.1234", "KWD") == Decimal("10.123")

    # Very small value
    tiny_fee = calculate_fee("0.01", "USD", percentage_rate="0.01")
    assert tiny_fee.fee_amount == Decimal("0.00")
    assert tiny_fee.net_amount == Decimal("0.01")

    # Very large value (exact without IEEE-754 float precision loss)
    large_fee = calculate_fee("999999999999.99", "USD", percentage_rate="0.01", max_fee="500.00")
    assert large_fee.fee_amount == Decimal("500.00")
    assert large_fee.net_amount == Decimal("999999999499.99")


def test_rejects_floats_invalid_strings_nan_infinity_and_negative_inputs() -> None:
    with pytest.raises(FinancialCalculationError):
        parse_decimal(10.25)  # type: ignore[arg-type]

    with pytest.raises(FinancialCalculationError):
        parse_decimal("NaN")

    with pytest.raises(FinancialCalculationError):
        parse_decimal("Infinity")

    with pytest.raises(FinancialCalculationError):
        parse_decimal("not-a-number")

    with pytest.raises(FinancialCalculationError):
        calculate_fee("0", "USD", percentage_rate="0.01")

    with pytest.raises(FinancialCalculationError):
        calculate_fee("-10.00", "USD", percentage_rate="0.01")


def test_simple_and_compound_interest_calculations() -> None:
    simple = calculate_simple_interest("10000.00", "0.05", days=73, currency_code="USD")
    # 10000 * 0.05 * (73 / 365) = 100.00 exact
    assert simple.interest_amount == Decimal("100.00")
    assert simple.ending_balance == Decimal("10100.00")

    compound = calculate_compound_interest("1000.00", "0.12", periods_per_year=12, years=1, currency_code="USD")
    # 1000 * (1.01)^12 = 1126.82503... -> 1126.83
    assert compound.ending_balance == Decimal("1126.83")
    assert compound.interest_amount == Decimal("126.83")


def test_statement_aggregation_and_reconciliation() -> None:
    entries = [
        StatementEntry(direction="CREDIT", amount="500.00", currency_code="USD"),
        StatementEntry(direction="DEBIT", amount="125.75", currency_code="USD"),
        StatementEntry(direction="DEBIT", amount="24.25", currency_code="USD"),
    ]
    summary = aggregate_statement(entries, "USD", opening_balance="100.00")
    assert summary.total_credits == Decimal("500.00")
    assert summary.total_debits == Decimal("150.00")
    assert summary.net_change == Decimal("350.00")
    assert summary.closing_balance == Decimal("450.00")
    assert summary.transaction_count == 3

    matched = reconcile_totals("450.00", summary.closing_balance, "USD")
    assert matched.is_reconciled is True
    assert matched.discrepancy == Decimal("0.00")

    mismatched = reconcile_totals("450.00", "449.99", "USD")
    assert mismatched.is_reconciled is False
    assert mismatched.discrepancy == Decimal("-0.01")


def test_custom_precision_validation_and_reconciliation_tolerance() -> None:
    assert quantize_currency("1.23456", "USD", custom_precision=4) == Decimal("1.2346")
    with pytest.raises(FinancialCalculationError):
        quantize_currency("1", "USD", custom_precision=True)
    with pytest.raises(FinancialCalculationError):
        quantize_currency("1", "USD", custom_precision=7)

    within_tolerance = reconcile_totals("10.00", "10.03", "USD", tolerance="0.03")
    outside_tolerance = reconcile_totals("10.00", "10.04", "USD", tolerance="0.03")
    assert within_tolerance.is_reconciled is True
    assert within_tolerance.discrepancy == Decimal("0.03")
    assert outside_tolerance.is_reconciled is False


def test_statement_rejects_currency_mismatch_and_invalid_direction() -> None:
    with pytest.raises(FinancialCalculationError, match="does not match"):
        aggregate_statement([StatementEntry("CREDIT", "1.00", "EUR")], "USD")
    with pytest.raises(FinancialCalculationError, match="Invalid entry direction"):
        aggregate_statement([StatementEntry("TRANSFER", "1.00", "USD")], "USD")


def test_deterministic_calculation_benchmark() -> None:
    bench = run_calculation_benchmark(iterations=1000)
    assert bench.iterations == 1000
    assert bench.ops_per_second > 0
    # 199.99 * 0.015 + 0.30 = 3.29985 -> 3.30 per iteration * 1000 = 3300.00 exact
    assert bench.total_fees_computed == Decimal("3300.00")
