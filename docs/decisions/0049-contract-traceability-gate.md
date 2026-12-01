# Contract traceability gate

- Status: Accepted
- Date: 2026-12-01

## Context

ADR 0009 requires acceptance criteria mapped to executable checks and enforced by a
traceability gate, with EARS wording only for feature-sized work. Step 4.1 added the
`.tuig/contract/` formats (ADR 0046 to 0048). Step 4.2 adds the gate. The owner decided on
2026-12-01 how hidden-oracle checks are named, how feature size is marked, what happens without
a contract, where the gate runs in final validation and how it is recorded.

## Decision

`tuig contract check [--task <id>]` is a read-only envelope verb. It never writes contract
files and never sets `passes` (ADR 0048). It needs a trusted, configured repository, like
`tuig checks`. The same function runs in final validation.

Link rules:

- Every `accepted` requirement must be named by at least one acceptance criterion. Proposed and
  rejected requirements are not checked for coverage.
- Every check name in a criterion must be a check in `.tuig/checks.json` or a hidden-oracle
  check declared by the applicable task. Names are exact and case-sensitive.
- IDs must be unique within their file. A criterion's `requirements`, every `supersedes` entry
  and an open question's `related` entries must name existing IDs.
- Decision references must name existing regular files directly in `.tuig/decisions/` (ADR
  0047), matched by exact name. References are a requirement's `decisions` entries and any
  `.tuig/decisions/NNNN-slug.md` path in the text of any contract file.
- EARS wording is required only for accepted requirements with `size: feature`.

Feature size is an additive, optional `size: feature | small` field on requirements; a missing
value means `small`. EARS keywords are upper case: an optional preamble of `WHEN`, `WHILE`,
`WHERE` or `IF` clauses (an `IF` preamble ends with `THEN`), then `THE <system> SHALL
<response>`. This covers the ubiquitous, event-driven, state-driven, optional-feature,
unwanted-behaviour and complex EARS patterns. The check is a linear string test, so a long
statement cannot cause regular-expression backtracking.

Hidden-oracle checks count only when declared by name. `schemas/task.schema.json` gets an
additive optional `oracle.checks: [name]` field, which `loadOracle` validates and returns. The
verb resolves these names only with `--task <id>`, after loading that reviewed task's oracle.
In final validation only the run's own task's names count. An `--instruction` run has none.
Existing task files are unchanged.

Failures are findings, never an empty list. A missing, unreadable, symlinked, oversized or
malformed contract file, a non-directory `.tuig/contract`, an unusable `.tuig/checks.json` and
an unusable `--task` all fail the gate. When the contract does not load, the link rules do not
run. Results are deterministic: findings follow file and item order, labels are
repository-relative with forward slashes, and nothing depends on the clock, locale or host
paths. Names of `.tuig`, `.tuig/contract`, each contract file, `.tuig/decisions` and decision
records are matched against the real directory entries, so they are case-sensitive even on
case-insensitive file systems and a wrong-case name fails the same way on every platform.
The shared `.tuig/checks.json` loader used by the gate, `tuig checks` and `tuig run` matches
`.tuig` and `checks.json` the same way: a wrong-case name is `TUIG_E_CONFIG` for `tuig checks`
and `tuig run`, and a `checks_invalid` finding for the gate, on every platform.
At most 100 findings are listed, each text is limited to 300 characters with control
characters replaced, and `notice` marks finding text as untrusted data.

With no `.tuig/contract/` path, the gate is `not_applicable`. The verb returns `ok` with a
`next_action`. In final validation, if neither the repository nor the run's worktree has a
contract, nothing is recorded and the outcome is unchanged, so earlier fixtures and the frozen
B0 replays keep working. A contract in the repository but missing from the worktree is a
`contract_missing` finding.

The hook runs in the `finalize` step of `tuig run` for eligible runs. It runs after the secret
gate and protected-test approval and before the hidden oracle. It checks the worktree's contract
against the checks the host loaded for the run. The result is recorded as an additive
`contract_check` run event, which `tuig runs replay` copies, and as `contractCheck` in the
summary and envelope. A failing gate ends the run in `FAILED_VALIDATION` with the new error
code `TUIG_E_CONTRACT_CHECK` and its `next_action`.

`fixtures/contract-links/` holds a planted broken-link corpus. `scripts/contract-link-mutations.mjs`
counts planted and caught links, and requires 100% caught. It then mutates an isolated copy of
the built gate and hook to show that the corpus or the hook tests detect each removed rule.
`npm test` runs the corpus.

## Consequences

Accepted requirements cannot reach final validation without a criterion that names a real
check. Hidden-oracle checks stay hidden: only their names appear in task metadata. Contracts
need `size: feature` where EARS should apply. Enforcing who may set `accepted` (Step 4.3) and
the agent tools that write contract files (Step 4.4) are separate. Any change to these rules
needs a new decision.

Cross-reference: ADR 0051 (Step 4.3) adds the `unreceipted_acceptance` and `unreceipted_answer`
rules, which require human receipts in the verb and in final validation.
