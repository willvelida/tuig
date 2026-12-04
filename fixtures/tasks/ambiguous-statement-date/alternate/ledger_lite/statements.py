from datetime import datetime

from ._decimal import MoneyInput
from .formatting import format_money


def statement_header(closing_balance: MoneyInput, currency: str, generated_at: datetime) -> str:
    """Alternate reading: the date is the local calendar date of generated_at's own offset."""
    if not isinstance(generated_at, datetime):
        raise TypeError("generated_at must be a datetime")
    if generated_at.utcoffset() is None:
        raise ValueError("generated_at must be timezone-aware")
    day = generated_at.date().isoformat()
    return f"Statement date {day} | Closing balance {format_money(closing_balance, currency)}"
