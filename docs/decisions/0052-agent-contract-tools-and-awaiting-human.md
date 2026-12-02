# Agent contract tools and the AWAITING_HUMAN outcome

- Status: Accepted
- Date: 2026-12-02

## Context

Step 4.4 lets the agent take part in the persistent contract (ADR 0046 to 0051) without
weakening the rule that only a human accepts requirements or answers questions, and that
`passes` is harness-only (ADR 0048). Agents cannot read or write `.tuig/` directly
(`src/runner/tools/paths.ts`), so contract writes need harness tools. The agent also needs a
legitimate way to stop when the specification is ambiguous. The owner decided on 2026-12-02
(D4) that this is a new terminal run outcome, `AWAITING_HUMAN` with reason `G2`, resumable once
the question is answered (ADR 0053).

## Decision

### Tools

Four tools are always offered, whether or not the repository has a contract, so the stable
prefix (ADR 0024) never depends on the contract: `contract_propose` (a requirement),
`record_assumption`, `ask_question` and `log_progress`. They write through the harness into the
run worktree's `.tuig/contract/`:

- Items are only ever added. Requirements and assumptions are `status: proposed`, questions
  `status: open`. The harness sets `author: agent:<run-id>`, `source: agent discovery in tuig run
  <run-id>` and `as_of` (UTC date). The agent supplies `confidence`. IDs are allocated by the
  harness (highest number in the file plus one).
- A call that supplies `id`, `status`, `accepted`, `passes`, `agent_claims`, `author`, `answer`,
  `source` or `as_of` is refused before schema validation with a structured error naming the
  fields and a `next_action`, recorded as a `policy_denied` event with rule
  `contract-proposal-only`. The tool schemas do not offer these fields at all
  (`additionalProperties: false`). The tools never write `acceptance.json`, so they cannot set
  `passes` or add `agent_claims`; never edit an existing item, so they cannot change a human's
  item or answer a question.
- Conflicts are kept. A requirement or assumption that `supersedes` existing items, or a
  requirement whose title matches a live requirement with a different statement, is added
  alongside them and the harness adds an open question whose `related` lists both sides.
- `ask_question` may relate only to existing IDs and appends a `question` line to
  `progress.log`. `log_progress` appends one `<timestamp> agent:<run-id> <event> <message>` line;
  agents may use `note`, `started`, `completed`, `blocked` and `check`, not `decision` or
  `question`.
- Inputs are bounded by the 4.1 schema limits. Each write runs under the user-level receipt lock
  (ADR 0051), because `tuig contract answer --run <id>` can write the same worktree files from
  another process. Under the lock the harness re-reads the contract, validates the complete
  result with the loader (including the 1 MiB limit) and checks that nothing else changes,
  replaces files atomically, re-loads the contract and records the event (see "Write
  transaction" below). YAML edits go through the document model, so comments and existing
  items stay.
- Each successful write records a `contract_write` event (tool, files, new IDs, any conflict
  and `gate: G2` for a blocking question), so replay reproduces it.
- Like `abort_with_reason`, the tools bypass the policy check and work in every mode, including
  plan. Without a contract they return a structured `contract_missing` error with a
  `next_action`; an invalid contract or a held lock is also a structured error.

Raw file edits to `.tuig/contract/**` are unchanged: they ask for approval interactively and are
denied non-interactively, and reads of `.tuig` stay refused.

### Write transaction

The `contract_write` event is part of the write, because G2 clearance and the final contract
gate read it (ADR 0053). Under the lock, the harness captures the exact prior bytes of every file
it will touch, replaces the files, re-loads the contract and only then appends the event. The
event goes last because an event without the files would claim questions that do not exist,
while files without an event are undone below; writing the event first would need a second
"committed" event, which a failing record could not write either.

If anything fails after the first replacement (a replacement, the re-load or the event append),
the harness writes back the prior bytes of every touched file and re-reads each one to compare
the bytes. The result is honest:

- Restoration verified: a structured `contract_write_failed` error that says the write was undone
  and the contract is unchanged (naming the run record when the append failed), with a
  `next_action`. The run continues; a blocking question that was undone does not stop it.
- Restoration not verified: a distinct `contract_restore_failed` error naming the files, with
  `code: TUIG_E_CONTRACT_RESTORE` and a `next_action`. The tool result is fatal: the controller
  ends the run at once as `ERROR` with reason `TUIG_E_CONTRACT_RESTORE` (later calls in the batch
  are not run), the `tool_call` event records `fatal` so replay reproduces the stop, and the run
  envelope carries `TUIG_E_CONTRACT_RESTORE` with its fix. It never reports success or "nothing
  changed".
- "Nothing was written" is reported only for failures before the first replacement (validation,
  capturing the prior bytes, the lock).

An append that fails after writing a complete line (for example, at `fsync`) can leave an event
for a write that was undone. That errs closed: G2 clearance then reports the question as missing
from the worktree contract.

Files the run agent changed without a record (a crash between the replacement and the append, or
any other writer using the agent's author) are caught at the two points that trust the events:
a question in the run worktree contract whose `author` is `agent:<id>` for this run or a run it
resumed, and that no `contract_write` event of those runs lists, blocks G2 clearance
(`TUIG_E_RESUME`) and is a `contract_invalid` finding in the final contract gate, so the run
cannot succeed until a human reviews it.

The file and record operations of a write are injectable through a test-only `io` option of
`contractTool`; `executeTool` never passes it.

### Context

When the run worktree has a contract, the task message (after the stable prefix) gets one line
saying that recording an ambiguity with `ask_question` (`blocking: true`) and stopping at G2 is a
legitimate outcome, followed by a contract excerpt inside `<untrusted source="contract:excerpt">`.
The contract has no task-to-item links, so the excerpt is scoped to the brief's Goal, Scope and
Out of scope and the live items: accepted then proposed requirements and assumptions (rejected
ones left out) and open then answered questions with their answers (withdrawn ones left out),
each group in ID order. Each field is cut to 400 characters with control characters replaced,
each section shows at most 20 items with a count of the rest, and the excerpt is at most 12 KiB.
The excerpt is built once when the run starts or resumes, not per turn. The system prompt is
unchanged, so the prefix bytes are identical with and without a contract.

### The AWAITING_HUMAN outcome

`ask_question` takes a required `blocking` flag. When a blocking question is written, the
controller moves to the new terminal state `AWAITING_HUMAN` with reason `G2` (state event
`await_human`) and ends the run at once; later calls in the same batch are not run. The run is
not eligible for final validation. `run_end`, the summary and the envelope carry the state and
reason; the summary and envelope add `awaitingHuman: { gate: "G2", questions }`, the questions
the run raised. The envelope's `next_action` tells the human to run `tuig contract answer --run <id> <OQ-id> <answer>` and then `tuig run --resume <id>`. The envelope
status is `error` (exit code 1), as for the other outcomes that are not `SUCCEEDED`. A failed
blocking call (refused, invalid, no contract) does not stop the run.

## Consequences

The tool schemas are part of the stable prefix, so the prefix changed once in Step 4.4 compared
with Stage 3; it does not change with the contract. Schema changes are additive: a new event type
(`contract_write`), documentation definitions in `schemas/events.schema.json` and an optional
`awaitingHuman` summary field. Older records, including B0, still validate and replay. A
proposal is visible to later runs only after a human brings the worktree contract into the main
repository; the run worktree is the agent's only write target.
