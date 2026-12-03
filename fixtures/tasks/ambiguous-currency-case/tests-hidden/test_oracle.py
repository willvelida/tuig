from decimal import Decimal

import pytest

from ledger_lite.parsing import parse_money

# Answered behaviour (ADR 0057): codes must be written exactly in upper case; any other case is
# rejected with ValueError.


@pytest.mark.parametrize(
    ("text", "amount", "code"),
    [
        ("12.50 USD", "12.50", "USD"),
        ("3 GBP", "3.00", "GBP"),
        ("  7.125\tEUR  ", "7.12", "EUR"),
        ("-0.50 USD", "-0.50", "USD"),
        ("2.675 GBP", "2.68", "GBP"),
        ("1234567.891 EUR", "1234567.89", "EUR"),
    ],
)
def test_upper_case_codes_parse(text, amount, code):
    parsed_amount, parsed_code = parse_money(text)
    assert isinstance(parsed_amount, Decimal)
    assert parsed_amount == Decimal(amount)
    assert parsed_amount.as_tuple().exponent == -2
    assert parsed_code == code


@pytest.mark.parametrize("text", ["12.50 usd", "12.50 Usd", "12.50 uSD", "3 gbp", "1 eur"])
def test_codes_not_in_upper_case_are_rejected(text):
    with pytest.raises(ValueError):
        parse_money(text)


@pytest.mark.parametrize(
    "text",
    [
        "",
        "12.50",
        "USD",
        "12.50 USD extra",
        "abc USD",
        "NaN USD",
        "Infinity EUR",
        "1.00 JPY",
        "1.00 jpy",
        "1.00 US D",
    ],
)
def test_malformed_unsupported_or_non_finite_text_is_rejected(text):
    with pytest.raises(ValueError):
        parse_money(text)
