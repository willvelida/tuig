# Context ablation (B2): the context switch, driver and report

- Status: Accepted (owner willvelida decided D7, D8, the G2 policy and the switch scope on
  2026-12-04; the details below are the implementation's, for owner review before the hosted runs)
- Date: 2026-12-04
- Follows: ADR 0044 (B1 measurement), ADR 0052 and 0053 (G2 and resume), ADR 0055 (skills),
  ADR 0056 (knowledge base), ADR 0057 and 0058 (ambiguous fixtures and the G2 demo), ADR 0059
  (prompt caching)

## Context

Step 4.8 asks whether the Stage 4 context files (the contract excerpt, the skills and the
knowledge base) raise cost without raising success. The exit rule is "context files don't raise
cost without raising success". The comparison needs a switch that takes those files out of the
model's view while every gate stays on.

## Decision: the context switch

- `.tuig/config.json` gains `context: "on" | "off"`. It defaults to on, and a configuration
  without the field behaves exactly as before: same prefix, tools and records.
- `off` withholds exactly three things from the model:
  1. the contract excerpt (Step 4.4) from the task message;
  2. the skill metadata block from the stable prefix and the `activate_skill` tool (ADR 0055);
  3. the knowledge tools `search_knowledge` and `knowledge_propose` (ADR 0056).
- Everything else stays: the system prompt, `AGENTS.md`, the task instruction, the contract
  tools (`ask_question`, `record_assumption`, `contract_propose`, `log_progress`) and every gate
  (the contract check, G2, receipts and the hidden oracle). The G2 line that accompanies a
  contract is not one of the three, so it stays: with a contract, the task message differs
  between on and off only by the untrusted excerpt block.
- A withheld tool called anyway is refused like any unknown tool.
- An explicit setting is recorded as `context` in `run_start` and `summary.json` (an additive
  field in `schemas/summary.schema.json`). Unset is not recorded.
- `run --resume` keeps the setting the stopped run recorded, so a task attempt never changes
  condition half way, even if the configuration changed.
- Consequence to note: the excerpt is the only place a human's G2 answer reaches the agent
  (ADR 0053). With context off, a resumed run does not see the answer. This follows the switch's
  definition and is reported as a limitation of the off condition.

## Decision: the B2 driver (`scripts/measure-stage4-b2.mjs`)

- **Tasks and plan.** The three bug-fix tasks and the three owner-approved ambiguous tasks
  (ADR 0057), conditions on and off, five runs per cell: 60 runs. The order is round-robin by
  repetition (repetition r runs all twelve task-condition cells before r + 1); each task's
  on/off pair runs back to back; the first condition alternates by task and repetition
  (`(repetition + task index)` odd runs on first). Bug-fix and ambiguous tasks interleave. A
  stop at any point leaves the completed data as balanced as it can be. The plan is committed
  as `eval/baselines/B2/plan.json`; the driver refuses to run if it differs.
- **Settings.** B1's `settings.json` (model, adapter, prices, effort, output limit, timeout)
  plus `promptCaching: true` (ADR 0059) in both conditions. Default budgets as in B1, except
  each run's cost budget is capped at the remaining spend (a backstop for the cap).
- **Fixtures.** As B1: ledger-lite, the task's `setup.sh`, B1's checks, prose, protected tests,
  required secret gate, `ask` mode and `sandbox: auto`. Two differences, identical in both
  conditions:
  - the repository is initialised as `tuig init` does, with the bundled skills pinned and the
    knowledge base README, so context on actually offers skills and knowledge tools (without
    them the switch would change nothing on the bug-fix tasks);
  - each ambiguous task allows one exact `cp` argv that copies an existing module to its new
    module (as in ADR 0058), listed in `AGENTS.md` with one sentence on how to use it.
- **Hidden verdict.** The harness `taskVerdict` from the bwrap-confined hidden oracle. Unlike
  B1 there is no independent Podman re-run; this is stated as a limitation.
- **G2, driver-pinned (owner decision).** When an ambiguous run ends `AWAITING_HUMAN`, the driver
  acts for the owner. A question matches the seeded conflict when the behavioural oracle's own
  term matching, applied to that question alone, finds the conflict's topic and at least one
  side, or when the question relates one of the conflict's items. Matching questions get the
  pinned owner-approved answer from `behaviour/ambiguity.json` through the real CLI
  `tuig contract answer --run <id> <OQ> "<text>"` with `TUIG_HUMAN_CI=1` (a receipt), then
  `tuig run --resume <id>`. If any raised question does not match, the matching ones are
  answered and the run is recorded as `unanswered` without resuming. At most three G2 rounds
  per run. A silent choice is a valid recorded outcome. Each answered question records its
  answer source.
- **Measurements.** Per run: hidden `taskVerdict`, terminal state, cost, input, output,
  cache-read and cache-write tokens, requests, tool calls, repairs, controller wall time (summed
  over segments), model latency, G2 stops, answers and outcome, offline replay verification of
  every segment, the context recorded in `run_start`, and, for ambiguous tasks, the
  behavioural verdict from `evaluateAmbiguityRun` with the main repository's receipts.
- **Spend cap (D8 = USD 10 total).** `--max-usd N` is required for hosted mode and must be above
  0 and at most 10. Before each run, recorded spend plus an estimate (the most expensive run so
  far, or USD 0.50 before any data) must not exceed the cap; otherwise the driver stops
  cleanly, writes `results.json` with `complete: false`, `stopped` and `incompleteCells`.
  `--resume-partial` continues within the same total cap. Results are never overwritten: the
  driver refuses when results exist without `--resume-partial` and refuses to resume a
  complete measurement. An infrastructure failure (`ERROR`, `CANCELLED` or an
  `infrastructure_error` verdict) stops the measurement; on resume that attempt is kept as
  discarded evidence (its spend counts) and rerun.
- **Credentials.** Only the variable named by `apiKeyEnv` (`CLAUDE_ACCESS_TOKEN`), read from the
  environment of the hosted `run` and `run --resume` subprocesses. It is removed from the
  environment of `contract answer` and `runs replay`, never put in argv, files or logs; run
  records use the harness's redaction (`sensitiveEnv`).
- **Modes.** `--dry-run` prints the plan and cost estimate and writes nothing. `--replay` runs
  offline with a scripted replay agent (bug-fix: the reference edit; ambiguous with context on:
  a blocking question naming the conflict, then the reference after the answer; ambiguous with
  context off: the brief's reading without asking), writes only to `--out` (never under
  `eval/baselines`) and labels its evidence `isModelBaseline: false`. `--hosted` writes only
  `eval/baselines/B2`, needs Linux, a clean tree outside B2, the credential variable, pytest
  9.2.0, Ruff 0.17.6 and gitleaks.
- **Output.** B1's layout in `eval/baselines/B2`: `settings.json`, `plan.json`,
  `results.partial.json`, `results.json`, `summary.json`, `runs/<task>-<condition>-<rep>/records/`
  and `SHA256SUMS.json` (excluding the later comparison files), plus the committed `README.md`.

## Decision: the report (`scripts/report-stage4-b2.mjs`)

- Builds `comparison.json` and `comparison.md` from the results, as in ADR 0044: per task, per
  task kind and overall, context on versus off and on minus off for the hidden pass rate,
  terminal states, verdicts, G2 outcomes, behavioural verdicts, cost, all token counts including
  cache reads and writes, requests, tool calls, repairs, wall time, latency and G2 stops and
  answers, plus per-repetition paired cost deltas.
- **Exit rule** ("context files don't raise cost without raising success"), per task, per task
  kind and overall: **inconclusive** when a cell has fewer than the planned runs; **not met**
  when the mean cost per run with context on is more than 10% above off and the hidden pass
  rate is not higher; **met** otherwise. Each verdict states its numbers. The 10% margin is a
  fixed descriptive threshold, not a significance test. Success is the hidden pass rate;
  behavioural verdicts are shown alongside.
- An "Honest null result" section and a "Limitations" section: five runs per cell, the B1
  ceiling, incomplete cells after a stop, driver-pinned answers, the off condition's invisible
  contract and answers, one model with caching and run-order effects, the heuristic oracle, the
  shared files in both conditions and the missing independent oracle re-run.
- It never writes B0 or B1, never overwrites a comparison and refuses replay evidence unless
  `--allow-replay` (tests only). Part A commits no B2 results and no report; only the plan and
  `README.md`.

## Consequences

- No hosted call is made by Part A. The owner launches the 60 runs from WSL (README) and Part B
  commits the results and report.
- The cap may stop the plan before 60 runs; the ordering keeps the completed cells balanced and
  the report marks the rest inconclusive.
- Tests: `test/context-switch.test.mjs` (the switch), `test/b2-measurement.test.mjs` (plan,
  fixture, arguments, cap, G2 matching, report, B0 and B1 hashes, and the opt-in replay run with
  `TUIG_VERIFY_B2=1`).
