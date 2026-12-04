# Context ablation (B2): the context switch, driver and report

- Status: Accepted (owner willvelida decided D7, D8, the G2 policy and the switch scope on
  2026-12-04, and on review the common G2 answer channel and the literal exit-rule assessment;
  the details below are the implementation's, for owner review before the hosted runs)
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
  condition half way, even if the configuration changed. A stopped run that recorded no setting
  ran with the default (on), so it resumes on; a resume never consults the current
  configuration's `context`.

## Decision: a common answer channel for G2 answers (owner decision)

- Before this decision the contract excerpt was the only place a human's G2 answer reached the
  agent (ADR 0053), so with context off a resumed run never saw the answer. The owner decided to
  deliver each answer through a channel common to both conditions.
- A G2 resume adds a **resume message**: a new user turn appended after the stop turn's tool
  results (and the "not run" results of skipped calls). Its content is
  `untrusted('human:answers', …)` with the line `Human answers since the stop:` and, for each
  question the stop raised, `<OQ-id>: <question text>` and `Answer: <answer text>`, nothing else
  (each text bounded to 4000 characters, the schema's answer bound). Like every conversation
  message it is also wrapped as `conversation:data` when the request is assembled.
- The answers come from the run worktree's contract after `g2Problems` has verified every raised
  question is answered with a valid receipt (ADR 0051, ADR 0053), and are redacted like the
  record.
- Prefix stability: the system prefix, tools and task message are untouched; history stays
  append-only, so Anthropic's signed thinking blocks are preserved byte for byte and the message
  merges into the tool results' user turn after the `tool_result` blocks. No adapter change.
- Replay: the answers are recorded in `run_start.resume.answers`. `runs replay` replays the
  recorded requests as before; a later resume of the resumed run rebuilds the message from that
  field at the same position, so chained resumes stay byte-identical. Records without the field
  (earlier runs) rebuild exactly as before.
- Context off still withholds the excerpt (brief, requirements, assumptions and other questions),
  the skill metadata with `activate_skill`, and the knowledge tools. Context on still shows the
  answer in the excerpt and also gets the same resume message.
- Default runs: the message is added on every G2 resume, whether or not `context` is set. No
  existing test expectation or committed replay record changed (no committed record is a G2
  resume, and replay uses recorded requests), so it is not gated on the setting.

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
- **Resume keeps one implementation revision.** `--resume-partial` refuses when the current
  `HEAD` differs from the partial results' `sourceCommit` (or the settings differ), with a
  next action: resume from a clean clone at that commit. A resumed measurement keeps its
  original `sourceCommit`, `node`, `versions` and `answerSource`, and appends each resume's Node
  version, tool versions, cap and completed-run count to `resumes`.
- **Spend on throws.** Before each run the driver saves an `inProgress` marker in
  `results.partial.json` (entry, per-run budget, workspace and run IDs as they become known),
  updated before every hosted subprocess. If the attempt throws (a resume envelope without an
  ID, an unparseable envelope after a subprocess timeout, a malformed worktree contract, a
  matched question without a pinned answer, or anything else), the driver records an
  `infrastructureFailure` attempt in `discardedAttempts` with the attempt's spend, saves the
  partial results and rethrows. The spend is the cumulative total of the latest segment (a
  resumed segment carries the totals of the runs it resumed) from its summary or `run_end`;
  when that cannot be read the whole per-run budget is charged, and nothing is charged when no
  hosted subprocess had started. On `--resume-partial` an entry still marked in progress (the
  driver died) is charged the same way before planning continues, so the cap gate always
  counts it.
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
  kind and overall, assessed literally: **inconclusive** when a cell has fewer than the planned
  runs; **not met** when the mean cost per run with context on is greater than off (any
  positive delta) and the hidden pass rate on is not greater than off; **met** otherwise. Each
  verdict states its numbers. Five runs per cell are descriptive; no significance test is made.
  Success is the hidden pass rate; behavioural verdicts are shown alongside.
- **Sensitivity analysis.** Each verdict also carries, separately labelled as not the exit-rule
  verdict, the verdict a 10% cost tolerance would give (cost counts as raised only when on is
  more than 10% above off). It shows whether a small cost rise decides the outcome and never
  replaces the verdict.
- An "Honest null result" section and a "Limitations" section: five runs per cell and the
  literal rule, the B1 ceiling, incomplete cells after a stop, driver-pinned answers, the off
  condition's invisible contract (off agents cannot see the brief or the requirements, but they
  do receive the human answers through the resume message), one model with caching and
  run-order effects, the heuristic oracle, the shared files in both conditions and the missing
  independent oracle re-run.
- **Evidence choice.** Every save of `results.partial.json` increments a `sequence` number,
  carried across resumes; `results.json` is written only at a normal end, as a copy of the last
  partial with the same `sequence`. The report reads `results.partial.json` when its `sequence`
  is higher or its content differs (a resumed attempt threw after the last `results.json`), and
  `results.json` otherwise. It refuses, with a next action, evidence with an unresolved
  `inProgress` attempt (run `--resume-partial` to charge it), a `results.json` newer than the
  partial, and any choice that records less spend than either file.
- It never writes B0 or B1, never overwrites a comparison and refuses replay evidence unless
  `--allow-replay` (tests only). Part A commits no B2 results and no report; only the plan and
  `README.md`.

## Consequences

- No hosted call is made by Part A. The owner launches the 60 runs from WSL (README) and Part B
  commits the results and report.
- The cap may stop the plan before 60 runs; the ordering keeps the completed cells balanced and
  the report marks the rest inconclusive.
- Tests: `test/context-switch.test.mjs` (the switch, the resume message in both conditions and
  the resumed default), `test/prompt-caching.test.mjs` (the resume message on Anthropic),
  `test/b2-measurement.test.mjs` (plan, fixture, arguments, cap, resume revision check, spend on
  throws and in-progress charging, G2 matching, report and the literal exit rule with its
  sensitivity analysis, B0 and B1 hashes, and the opt-in replay run with `TUIG_VERIFY_B2=1`).

## 2026-12-04 note: hosted measurement run

The owner authorised the hosted B2 measurement. It ran on 2026-12-04 in a fresh WSL clone
detached at `4645c1c8744ff554715616419af06329d7f7c7a7` (`results.json` `sourceCommit`),
following `eval/baselines/B2/README.md`, after the `TUIG_VERIFY_B2=1` pre-flight and the dry
run. All 60 planned runs completed (`complete: true`, no incomplete cells, no discarded
attempts) for USD 6.1363 of the USD 10 cap. The report (`comparison.md`) assesses the exit
rule as **met** overall, for the bug-fix tasks and for the ambiguous tasks; hidden pass rates
were 30/30 with context on and 28/30 off. Per task it is **not met** for `fix-rounding`,
`fix-currency-format` and `ambiguous-statement-date` (small positive mean cost deltas with
equal pass rates), where the 10% sensitivity analysis is met. The results, run records and
report are committed byte-for-byte under `eval/baselines/B2/`. They are an early descriptive
signal; Stage 5 repeats the ablation. A hand-written summary is in `eval/baselines/B2/RESULTS.md`
(not listed in `SHA256SUMS.json`); `README.md` stays unchanged.

## 2026-12-04 note: commit hashes rewritten for DCO sign-off

To satisfy the DCO check on the Stage 4 pull request, the owner approved `git rebase --signoff fa0bb9b` on `feat/stage-4`. Every Stage 4 commit gained a `Signed-off-by` trailer and was re-signed. Each rewritten commit has the same tree and subject as its original, so the content is byte-identical. Hashes recorded before the rewrite map as below. In particular, B2's recorded `sourceCommit` `4645c1c8744ff554715616419af06329d7f7c7a7` is now `e57987afe0ce01f3689864bd0061ed6ac33e0357`, with the identical tree `35e1329b4f751f404046c9621ec31ffad2fb8ea2`. The generated B2 files are unchanged and still cite the original hash.

| Before    | After     |
| --------- | --------- |
| `ed8e43a` | `9d414fb` |
| `ceecd8d` | `5c12966` |
| `93c2325` | `d471aaa` |
| `b49bd6a` | `1cb13f4` |
| `cbcc4eb` | `949dbc7` |
| `2d0a344` | `9da407d` |
| `774bc8a` | `c0b0a44` |
| `f9accfd` | `fdfcadf` |
| `b93a6dc` | `c1abc4c` |
| `626376f` | `effb20a` |
| `66250fa` | `67e8eff` |
| `e9889b7` | `ec9f3bc` |
| `5b3f69c` | `98a5605` |
| `704431c` | `3b48d3f` |
| `a2fa37b` | `50a1678` |
| `876c494` | `b4295e9` |
| `dbfb996` | `557d845` |
| `5a29a3b` | `536f3e0` |
| `d944288` | `8ab71b6` |
| `4f463a9` | `6b89fd6` |
| `b13614e` | `8a8c77a` |
| `4c94bc7` | `98cf9c1` |
| `e755c9c` | `6f36052` |
| `a0b67a1` | `4bdcfc5` |
| `e7531eb` | `4e4d11c` |
| `cb25a6e` | `9c1d7c0` |
| `e7b4bc1` | `c2cfe1c` |
| `3a9c288` | `cfa81d7` |
| `f65941d` | `b69e0c0` |
| `2fc435c` | `4b2d0fd` |
| `df816b1` | `6d5968c` |
| `416a8bb` | `7b1f1e0` |
| `f723ab5` | `c3894c4` |
| `8953338` | `f325de9` |
| `73d4404` | `52534ef` |
| `3831f34` | `7331e84` |
| `562a056` | `b7e79d2` |
| `552a1aa` | `e37319e` |
| `ef79777` | `d789f75` |
| `4476e47` | `19d39bc` |
| `c6057dd` | `9532411` |
| `4645c1c` | `e57987a` |
| `d55b30b` | `33813e7` |
| `ad6d84f` | `a82f107` |
| `514cb03` | `3a85856` |
