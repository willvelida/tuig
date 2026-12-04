# ledger-lite statement header

## Goal

Show account holders when a statement was generated and its closing balance.

## Scope

Add statement_header(closing_balance, currency, generated_at) in ledger_lite/statements.py. It returns "Statement date YYYY-MM-DD | Closing balance <amount>", with the amount from format_money. generated_at is a timezone-aware datetime. The statement date is the calendar date of generated_at in the account holder's local time.

## Out of scope

Time zone databases, locale-specific date formats and multi-currency statements.

## Decisions

No decisions are recorded yet.
