from decimal import Decimal, InvalidOperation

from ._decimal import as_decimal
from .formatting import SYMBOLS
from .rounding import round_amount


def parse_money(text: str) -> tuple[Decimal, str]:
    """Parse "<amount> <code>"; codes must be written exactly in upper case."""
    fields = text.split()
    if len(fields) != 2:
        raise ValueError("expected '<amount> <code>'")
    amount_text, code = fields
    if code not in SYMBOLS:
        raise ValueError("unsupported currency code")
    try:
        amount = as_decimal(Decimal(amount_text))
    except InvalidOperation as error:
        raise ValueError("invalid amount") from error
    return round_amount(amount), code
