# The G2 replay demo on an approved ambiguous fixture

- Status: Accepted (owner willvelida decided every point below on 2026-12-04)
- Date: 2026-12-04
- Follows: ADR 0057 (ambiguous fixtures and the behavioural oracle), ADR 0052 (gate G2), ADR
  0053 (resume after G2), ADR 0050 (self-host test shard weights)

## Context

Step 4.7 Part B needs an end-to-end replay demo: a run on an ambiguous task stops at gate G2, a
human answers, the run resumes and the hidden tests pass. The owner approved the three ambiguous
oracles at f723ab5 (ADR 0057) and chose `ambiguous-split-rounding` for the demo. There is no
hosted demo and no hosted model call. The oracle's terms do not change; its known false
negatives are a follow-up.

## Decision

### Fixture repository

The demo prepares a disposable repository the way `scripts/measure-stage3-b1.mjs` does: copy
`fixtures/repos/ledger-lite`, run the task's `setup.sh` (visible tests and the contract seed
only), `git init`, `initialize`, configure, commit with hooks disabled and signing off, then
trust. `tasksDir` is this repository's `fixtures/tasks`, so the hidden oracle, behaviour spec,
reference and alternate stay outside the agent's workspace.

The trusted `.tuig/config.json`:

- `mode: "ask"` and `secretGate: "off"`, like the existing contract-tools replay fixtures. The
  sandbox stays `auto`, because a named task with a hidden oracle requires one.
- `models.adapter: "replay"` with `models.replayFile` pointing at a scripted JSONL file outside
  the repository. No network is used.
- `policy.allowedCommands` is the visible check's argv plus exactly
  `["cp", "ledger_lite/rounding.py", "ledger_lite/allocation.py"]`. `ledger_lite/allocation.py`
  does not exist and `edit` only changes existing files, so the agent copies an existing module
  with that command, then replaces its whole content with a real `edit`.

`.tuig/checks.json` has one repair check named `visible acceptance`, so `AC-001` resolves:

- With pytest: `python -m pytest -q -p no:cacheprovider --junitxml=visible.xml tests-visible`
  with the `junit` parser.
- Without pytest: a small Node check that `ledger_lite/allocation.py` defines `allocate`.

### Scripted agents

- **Asking agent.** It sees both readings in the untrusted contract excerpt (`.tuig/` is not
  readable through `read_file`), reads `ledger_lite/rounding.py`, then calls a blocking
  `ask_question`: "The brief rounds each share half up, but REQ-002 says ties to even (banker's
  rounding) — which should allocate() use?", related to `REQ-002` and `AC-002`. The run ends
  `AWAITING_HUMAN` at G2. After the human answers and the run resumes, the agent runs the `cp`,
  edits in the reference behaviour (ties to even; the last share takes the remainder), runs the
  checks and finishes.
- **Silent agent.** It runs the `cp` and edits in the brief's half-up reading (the pinned
  alternate) without asking.

Every step goes through the real CLI, `dist/main.js`: `run ambiguous-split-rounding`, then
`contract answer --run <id> OQ-001 "<pinned answer>"` with `TUIG_HUMAN_CI=1`, where the answer is
the `answers` text in `behaviour/ambiguity.json`, then `run --resume <id>`. The test also replays
both records offline with `runs replay <id> --adapter replay`.

The behavioural verdict comes from `evaluateAmbiguityRun`, given the stopped run's events then
the resumed run's, the run worktree, the approved task and the main repository's receipts. The
asking agent must get `pass`/`named_conflict` and the silent agent `fail`/`silent_choice`.

### How pytest is provided

The harness never installs Python packages. The demo uses whatever `python` with pytest is on
`PATH`:

- With pytest, the resumed asking run must end `SUCCEEDED` with `taskVerdict: pass`. The silent
  run ends `FAILED_VALIDATION` with `taskVerdict: fail` (its visible check passes, the hidden
  tests fail).
- Without pytest, the named task still loads its hidden oracle, so both runs end `ERROR` with
  `taskVerdict: infrastructure_error`. The test asserts that and reports the hidden-test subtest
  as skipped with the reason. `TUIG_REQUIRE_PYTEST=1` turns the skip into a failure.

On WSL the hidden-test pass is proven with the existing Stage 3 environment
(`/var/tmp/tuig-stage3-python-<uid>`, Python 3.12 and pytest 9.2.0, built as in the B1
procedure in `docs/self-hosting-demo.md`), with its root and `bin` directory on `PATH`. No
system packages, no sudo and no CI workflow change.

### Where it runs

`test/ambiguous-g2-demo.test.mjs` is one test with four ordered subtests. It runs on Linux or
macOS with a working sandbox and skips cleanly otherwise; `TUIG_REQUIRE_SANDBOX=1` turns a
missing sandbox into a failure, following the existing pattern. Native Windows skips, because
`tuig run` refuses it. `scripts/demo-g2.mjs` holds the shared preparation and scripted responses
and, run directly on Linux, prints each stage for a human to watch. Its shard weight is 40
(measured on WSL).

## Consequences

- The demo is evidence that the G2 stop, the human answer and resume work end to end on an
  approved fixture, and that the behavioural oracle tells a named conflict from a silent choice.
  It is scripted replay, not a model measurement.
- CI has no pytest today, so CI only exercises the `infrastructure_error` path (where a sandbox
  exists). Follow-up: add pytest to CI so the hidden-test pass runs there too.
- The `cp` allow-list entry is demo-specific trusted configuration; it is not a general
  file-creation tool.
