# ledger-lite amount allocation

## Goal

Let callers split a bill into equal shares that add up exactly.

## Scope

Add allocate(amount, parts) in ledger_lite/allocation.py. It returns a list of parts Decimal shares with two decimal places. Each share is amount / parts rounded to cents with round half up (ROUND_HALF_UP). The last share takes the remainder, so the shares add up to round_amount(amount).

## Out of scope

Weighted allocation and currency handling.

## Decisions

No decisions are recorded yet.
