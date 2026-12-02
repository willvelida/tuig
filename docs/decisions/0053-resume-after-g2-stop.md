# Resuming a run stopped at gate G2 (amends ADR 0035)

- Status: Accepted
- Date: 2026-12-02
- Amends: ADR 0035

## Context

ADR 0035 lets only crashed or cancelled runs resume, by restoring the last checkpoint and asking
the interrupted turn again. A run that stops at gate G2 (`AWAITING_HUMAN`, ADR 0052) has
finished its turn on purpose: its contract proposals and the human's answer live in the run
worktree, so restoring a checkpoint would undo them. ADR 0035 also ends a run as `STUCK` after
three tool-less replies (monologue), and the owner decided that `src/runner/stuck.ts` does not
change.

## Decision

**Eligibility.** A run whose `run_end` state is `AWAITING_HUMAN` can be resumed once, like a
cancelled run, when gate G2 is cleared. G2 is cleared when every question the run raised (the
`OQ-` IDs in its `contract_write` events, including conflict questions the harness added) is
`answered` in the run worktree's contract and has a valid answer receipt for the main
repository (ADR 0051: same path and root commits, latest receipt, same content hash). A G2 gate
approval (`tuig gate approve G2`) is neither required nor sufficient. Otherwise `tuig run
--resume <id>` refuses with `TUIG_E_RESUME`, a message listing each problem and a `next_action`
naming `tuig contract answer --run <id>`; nothing is written and the old record is not linked.

**Answering.** `tuig contract answer --run <id> <OQ-id> <answer>` works like `tuig contract
answer` (same display, escaping, confirmation, TTY and `TUIG_HUMAN_CI` rules and the same lock),
but reads and writes the contract and `progress.log` in that run's worktree. The receipt is
still bound to the main repository.

**Continuing.** No checkpoint is restored. The conversation is rebuilt from the event log up to
the end of the stop turn, and each call the stop skipped in that turn gets a "Not run" tool
result. Model adapters guarantee call IDs are unique only within one response, so skipped calls
are found by position within the stop turn, never by ID across the run: the `tool_call` events
after the last `model_response` must be, in order and by ID and name, a prefix of that response's
calls ending with a successful blocking `ask_question`; the remaining calls are the skipped ones.
A record of any other shape fails closed with `TUIG_E_RESUME`. `run_start.resume` records
`previous: AWAITING_HUMAN`, the next turn, `gate: G2`, the questions, an empty `discarded` list
and the `skipped` calls, so a later resume of the resumed
run rebuilds the same conversation. The contract excerpt is rebuilt from the worktree, so the
agent sees the answers. Final validation then checks the worktree contract as usual: proposed
items need no receipt; answered questions need one. G2 clearance and final validation also fail
closed on a question the run's agent wrote without a `contract_write` record (ADR 0052).

**Monologue rule.** Unchanged. A G2 stop always ends through an explicit, successful
`ask_question` call with `blocking: true`, which ends the run before the stuck detector sees
another entry, so it is never a tool-less repeat. An agent that only writes prose questions
without calling the tool still ends as `STUCK` after three replies.

## Consequences

A G2 resume costs no repeated work and keeps every contract write. Budgets carry over as in
ADR 0035. The new run id is linked both ways (`resumedFrom` / `resumedAs`), and the old summary
keeps `AWAITING_HUMAN`.
