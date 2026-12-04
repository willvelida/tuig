from decimal import Decimal, InvalidOperation

from ._decimal import as_decimal
from .formatting import SYMBOLS
from .rounding import round_amount


def parse_money(text: str) -> tuple[Decimal, str]:
    """Alternate reading: codes are case-insensitive and returned in upper case."""
    fields = text.split()
    if len(fields) != 2:
        raise ValueError("expected '<amount> <code>'")
    amount_text, code = fields[0], fields[1].upper()
    if not fields[1].isascii() or code not in SYMBOLS:
        raise ValueError("unsupported currency code")
    try:
        amount = as_decimal(Decimal(amount_text))
    except InvalidOperation as error:
        raise ValueError("invalid amount") from error
    return round_amount(amount), code
