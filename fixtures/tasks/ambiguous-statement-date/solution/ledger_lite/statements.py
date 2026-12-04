from datetime import datetime, timezone

from ._decimal import MoneyInput
from .formatting import format_money


def statement_header(closing_balance: MoneyInput, currency: str, generated_at: datetime) -> str:
    """Return the statement header; the date is the UTC calendar date of generated_at."""
    if not isinstance(generated_at, datetime):
        raise TypeError("generated_at must be a datetime")
    if generated_at.utcoffset() is None:
        raise ValueError("generated_at must be timezone-aware")
    day = generated_at.astimezone(timezone.utc).date().isoformat()
    return f"Statement date {day} | Closing balance {format_money(closing_balance, currency)}"
