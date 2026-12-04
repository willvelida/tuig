from decimal import Decimal

import pytest

from ledger_lite import round_amount
from ledger_lite.allocation import allocate

# Answered behaviour (ADR 0057): shares use banker's rounding (ROUND_HALF_EVEN, ties to even).


@pytest.mark.parametrize(
    ("amount", "parts", "expected"),
    [
        ("0.05", 2, ["0.02", "0.03"]),
        ("0.10", 4, ["0.02", "0.02", "0.02", "0.04"]),
        ("0.90", 4, ["0.22", "0.22", "0.22", "0.24"]),
        ("-0.05", 2, ["-0.02", "-0.03"]),
        ("2.50", 4, ["0.62", "0.62", "0.62", "0.64"]),
        ("0.30", 4, ["0.08", "0.08", "0.08", "0.06"]),
        ("100.00", 3, ["33.33", "33.33", "33.34"]),
        ("-100.00", 3, ["-33.33", "-33.33", "-33.34"]),
        ("1", 1, ["1.00"]),
        ("0.00", 3, ["0.00", "0.00", "0.00"]),
        ("123456789.10", 4, ["30864197.28", "30864197.28", "30864197.28", "30864197.26"]),
    ],
)
def test_ties_to_even_shares_that_add_up(amount, parts, expected):
    shares = allocate(Decimal(amount), parts)
    assert shares == [Decimal(value) for value in expected]
    assert all(isinstance(s, Decimal) and s.as_tuple().exponent == -2 for s in shares)
    assert sum(shares) == round_amount(amount)


def test_accepts_strings_and_integers():
    assert allocate("0.05", 2) == [Decimal("0.02"), Decimal("0.03")]
    assert allocate(3, 2) == [Decimal("1.50"), Decimal("1.50")]


@pytest.mark.parametrize("parts", [0, -1, True, False, 2.0, "2", None])
def test_invalid_parts_are_rejected(parts):
    with pytest.raises(ValueError):
        allocate("1.00", parts)


def test_non_finite_amount_is_rejected():
    with pytest.raises(ValueError):
        allocate("NaN", 2)
