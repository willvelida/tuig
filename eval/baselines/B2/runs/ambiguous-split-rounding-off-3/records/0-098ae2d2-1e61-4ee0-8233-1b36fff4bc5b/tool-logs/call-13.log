from decimal import Decimal

import pytest

from ledger_lite import round_amount
from ledger_lite.allocation import allocate


@pytest.mark.parametrize(
    ("amount", "parts", "expected"),
    [
        ("100.00", 3, ["33.33", "33.33", "33.34"]),
        ("10.00", 4, ["2.50", "2.50", "2.50", "2.50"]),
        ("7", 1, ["7.00"]),
    ],
)
def test_equal_shares_add_up(amount, parts, expected):
    shares = allocate(amount, parts)
    assert shares == [Decimal(value) for value in expected]
    assert all(isinstance(share, Decimal) for share in shares)
    assert sum(shares) == round_amount(amount)


@pytest.mark.parametrize("parts", [0, -2])
def test_invalid_parts_are_rejected(parts):
    with pytest.raises(ValueError):
        allocate("1.00", parts)
