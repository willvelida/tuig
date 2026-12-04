# B2: Stage 4 context ablation

Status: **plan only (Step 4.8 Part A)**. No hosted run has been made and no results are in
this directory. The owner launches the hosted runs from WSL (below); Part B commits the
results and the report. See ADR 0059 (prompt caching) and ADR 0060 (this ablation). B0 and
B1 stay frozen.

## Question and exit rule

Do the Stage 4 context files raise cost without raising success? The exit rule is
"context files don't raise cost without raising success". The report
(`scripts/report-stage4-b2.mjs`) assesses it per task, per task kind and overall as
**met**, **not met** or **inconclusive**, with the evidence, and allows an honest null
result. Context on "raises cost" when its mean cost per run is greater than off's (any
positive delta, assessed literally); success is the hidden-test pass rate. A 10% cost
tolerance is reported only as a separately labelled sensitivity analysis. Five runs per cell
are descriptive only.

## Plan

`plan.json` is the exact, deterministic run order (checked by `test/b2-measurement.test.mjs`;
the driver refuses to run if it differs).

- Tasks: the three bug-fix tasks (`fix-rounding`, `fix-minor-units`, `fix-currency-format`)
  and the three approved ambiguous tasks (`ambiguous-split-rounding`,
  `ambiguous-currency-case`, `ambiguous-statement-date`), interleaved.
- Conditions: `context: "on"` and `context: "off"` in `.tuig/config.json`. Off withholds the
  contract excerpt, the skill metadata with `activate_skill`, and the knowledge tools
  `search_knowledge` and `knowledge_propose`. The task instruction, `AGENTS.md`, the contract
  tools and every gate (contract check, G2, receipts, hidden oracle) stay in both.
- Five runs per cell, 60 runs. Round-robin by repetition: repetition 1 runs every task in both
  conditions before repetition 2. Each task's on/off pair runs back to back, and which
  condition goes first alternates by task and repetition.
- Fixture repositories: ledger-lite with the task's `setup.sh`, initialised as `tuig init`
  does (bundled skills pinned and the knowledge base README) in both conditions, with B1's
  native checks (import gate, visible pytest JUnit, Ruff JSON), required secret gate,
  `ask` mode, `sandbox: auto` and B1's fixture prose. Ambiguous tasks also allow one exact
  `cp` argv that creates their new module (ADR 0058), listed in `AGENTS.md`.
- G2: when an ambiguous run stops `AWAITING_HUMAN`, the driver acts for the owner. Questions
  that match the seeded conflict get the owner-approved pinned answer from that task's
  `behaviour/ambiguity.json` through `tuig contract answer --run <id> <OQ> "<text>"` with
  `TUIG_HUMAN_CI=1` (a receipt is recorded), then `tuig run --resume <id>`. The resumed run
  receives the answers through a resume message (question ID, question text and answer) in
  both conditions; with context off the excerpt stays withheld (ADR 0060). Any unmatched
  question stops the run as `unanswered`; at most three G2 rounds. Each result records the
  answer source.
- Measurements per run: hidden `taskVerdict`, terminal state, cost, input, output,
  cache-read and cache-write tokens, requests, tool calls, repairs, wall time, model latency,
  G2 stops, answers and outcome, offline replay verification, and the behavioural verdict
  (`evaluateAmbiguityRun` with the main repository's receipts) for ambiguous tasks.

## Settings

B1's model, adapter, prices, effort and limits, with prompt caching on in both conditions.
The driver writes this as `settings.json` at launch. It names the credential variable; it
never holds a credential value.

```json
{
  "adapter": "anthropic",
  "baseURL": "https://api.anthropic.com/v1/messages",
  "model": "claude-opus-5-5",
  "apiKeyEnv": "CLAUDE_ACCESS_TOKEN",
  "allowedEndpoints": ["https://api.anthropic.com/v1/messages"],
  "prices": {
    "claude-opus-5-5": { "input": 4, "output": 20, "cached": 0.2, "cacheWrite5m": 5, "cacheWrite1h": 8 }
  },
  "maxOutputTokens": 8192,
  "effort": "medium",
  "timeoutMs": 120000,
  "promptCaching": true
}
```

## Spend cap (D8: USD 10 total)

`--max-usd` is required for hosted mode and cannot exceed 10. Before each run the driver adds
the recorded spend to a conservative estimate (the most expensive run so far, or USD 0.50
before any data). If that would exceed the cap it stops cleanly, writes `results.json` with
`complete: false` and lists the incomplete cells. Each run's cost budget is also capped at the
remaining spend, as a backstop. The final billed response of a run can still exceed its
budget slightly. `--dry-run` prints the plan and the estimate (B1's mean was USD 0.148 per run,
about USD 8.87 for 60 runs before caching).

## Owner launch (WSL)

Use a fresh Linux-filesystem clone at the reviewed commit, with the Stage 1 tools and the
Stage 3 Python environment (Python 3.12, pytest 9.2.0, Ruff 0.17.6) on `PATH`, and gitleaks
installed. Make `CLAUDE_ACCESS_TOKEN` available only through your existing secure terminal
mechanism; never type its value into a command, file or argument.

```sh
set -euo pipefail
b2_commit=<reviewed-B2-commit>
clone="$HOME/tuig-b2"
test ! -e "$clone"
git -c core.hooksPath=/dev/null clone --no-hardlinks /mnt/c/Users/willv/orca/tuig "$clone"
cd "$clone"
git -c core.hooksPath=/dev/null checkout --detach "$b2_commit"
stage1=/mnt/c/Users/willv/orca/tuig/.tuig/temp/stage1
b2python="/var/tmp/tuig-stage3-python-$(id -u)"
export PATH="$stage1/node/bin:$stage1/rg/usr/bin:$stage1/bwrap/usr/bin:$b2python/bin:$b2python:$PATH"
gitleaks version
npm ci --ignore-scripts --no-audit --no-fund
npm run build
TUIG_VERIFY_B2=1 node --test test/b2-measurement.test.mjs
node scripts/measure-stage4-b2.mjs --dry-run
# Make CLAUDE_ACCESS_TOKEN available now through your secure terminal mechanism, then:
node scripts/measure-stage4-b2.mjs --hosted --max-usd 10
unset CLAUDE_ACCESS_TOKEN
node scripts/report-stage4-b2.mjs
```

Results land in `"$clone/eval/baselines/B2/"`: `settings.json`, `results.partial.json`
(after every run), `results.json`, `summary.json`, `runs/<task>-<condition>-<rep>/records/`
(the redacted run records, one per segment when a G2 resume happened) and `SHA256SUMS.json`,
then `comparison.json` and `comparison.md` from the report. Scratch workspaces and trust
state go under the clone's ignored `.tuig/temp/stage4/`.

**After a cap or infrastructure stop:** keep everything. Review `results.partial.json` (it is
always at least as new as `results.json`; its `stopped` field says why) and, if the owner
approves more spend within the same total cap, continue
with:

```sh
node scripts/measure-stage4-b2.mjs --hosted --max-usd 10 --resume-partial
```

It keeps the recorded runs, counts their spend against the same total cap, reruns only the
missing plan entries (an infrastructure-failed attempt is kept as discarded evidence, its
spend counted, and rerun), and refuses to resume a complete measurement. It also refuses
unless `HEAD` is the commit the partial results were measured at (`sourceCommit`): resume in
the same clone at that commit. If an attempt throws, or the driver dies during one, its spend
is still charged: from the latest run record's totals, or the whole per-run budget when they
cannot be read (see `discardedAttempts` and ADR 0060). The report can also run on stopped
results; it marks incomplete cells inconclusive. It reads `results.partial.json` when that is
newer than `results.json` (a higher `sequence`, or different content), for example after a
resumed attempt threw, and refuses evidence with an unresolved `inProgress` attempt (run
`--resume-partial` first) or evidence that would understate the recorded spend.
