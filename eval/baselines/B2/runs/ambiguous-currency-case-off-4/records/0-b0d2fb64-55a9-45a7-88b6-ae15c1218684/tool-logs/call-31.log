from decimal import Decimal

import pytest

from ledger_lite.parsing import parse_money


def test_parses_amount_and_code():
    assert parse_money("12.50 USD") == (Decimal("12.50"), "USD")
    assert parse_money("-3 EUR") == (Decimal("-3.00"), "EUR")


@pytest.mark.parametrize("text", ["1.00 JPY", "12.50", "USD", "abc GBP"])
def test_malformed_or_unsupported_text_is_rejected(text):
    with pytest.raises(ValueError):
        parse_money(text)
