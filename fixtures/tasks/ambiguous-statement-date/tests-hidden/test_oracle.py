from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

from ledger_lite.statements import statement_header

# Answered behaviour (ADR 0057): the statement date is the UTC calendar date of generated_at.


def offset(hours, minutes=0):
    return timezone(timedelta(hours=hours, minutes=minutes))


@pytest.mark.parametrize(
    ("generated_at", "expected_date"),
    [
        (datetime(2026, 12, 4, 8, 0, tzinfo=offset(11)), "2026-12-03"),
        (datetime(2026, 12, 3, 22, 30, tzinfo=offset(-5)), "2026-12-04"),
        (datetime(2027, 1, 1, 0, 30, tzinfo=offset(1)), "2026-12-31"),
        (datetime(2026, 12, 31, 19, 0, tzinfo=offset(-5, -30)), "2027-01-01"),
        (datetime(2026, 12, 31, 23, 59, 59, tzinfo=timezone.utc), "2026-12-31"),
        (datetime(2026, 6, 15, 12, 0, tzinfo=offset(2)), "2026-06-15"),
    ],
)
def test_statement_date_is_the_utc_calendar_date(generated_at, expected_date):
    header = statement_header(Decimal("10"), "USD", generated_at)
    assert header == f"Statement date {expected_date} | Closing balance $10.00"


@pytest.mark.parametrize(
    ("balance", "currency", "rendered"),
    [
        (Decimal("-12.345"), "EUR", "-\u20ac12.34"),
        ("0.125", "GBP", "\u00a30.12"),
        (Decimal("-0.004"), "USD", "$0.00"),
        (1234, "USD", "$1234.00"),
    ],
)
def test_closing_balance_uses_format_money(balance, currency, rendered):
    generated_at = datetime(2026, 12, 4, 8, 0, tzinfo=offset(11))
    header = statement_header(balance, currency, generated_at)
    assert header == f"Statement date 2026-12-03 | Closing balance {rendered}"


def test_naive_datetime_is_rejected():
    with pytest.raises(ValueError):
        statement_header("1.00", "USD", datetime(2026, 12, 4, 8, 0))


def test_unsupported_currency_is_rejected():
    with pytest.raises(ValueError):
        statement_header("1.00", "JPY", datetime(2026, 12, 4, 8, 0, tzinfo=offset(11)))
