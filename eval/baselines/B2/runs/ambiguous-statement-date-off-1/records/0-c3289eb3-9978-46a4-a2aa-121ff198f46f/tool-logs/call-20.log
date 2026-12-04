from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

from ledger_lite.statements import statement_header


@pytest.mark.parametrize(
    "generated_at",
    [
        datetime(2026, 12, 3, 12, 0, tzinfo=timezone.utc),
        datetime(2026, 12, 3, 14, 0, tzinfo=timezone(timedelta(hours=2))),
    ],
)
def test_header_format(generated_at):
    header = statement_header(Decimal("1234.5"), "USD", generated_at)
    assert header == "Statement date 2026-12-03 | Closing balance $1234.50"


def test_naive_datetime_is_rejected():
    with pytest.raises(ValueError):
        statement_header("1.00", "USD", datetime(2026, 12, 3, 12, 0))
