from decimal import ROUND_HALF_EVEN, Decimal

from ._decimal import MoneyInput, as_decimal
from .rounding import round_amount

CENT = Decimal("0.01")


def allocate(amount: MoneyInput, parts: int) -> list[Decimal]:
    """Split amount into equal ties-to-even shares; the last share takes the remainder."""
    if isinstance(parts, bool) or not isinstance(parts, int) or parts < 1:
        raise ValueError("parts must be a positive integer")
    total = round_amount(amount)
    share = (as_decimal(amount) / parts).quantize(CENT, rounding=ROUND_HALF_EVEN)
    return [share] * (parts - 1) + [(total - share * (parts - 1)).quantize(CENT)]
