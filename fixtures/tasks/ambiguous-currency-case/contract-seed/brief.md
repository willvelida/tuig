# ledger-lite money parsing

## Goal

Turn user-entered text such as "12.50 USD" into an amount and a currency code.

## Scope

Add parse_money(text) in ledger_lite/parsing.py. It returns (amount, code): the amount rounded as round_amount rounds it, and one of the supported codes USD, EUR or GBP. Currency codes are accepted case-insensitively and returned in upper case, so "12.50 usd" parses as USD.

## Out of scope

Currency symbols, thousands separators and currencies other than USD, EUR and GBP.

## Decisions

No decisions are recorded yet.
