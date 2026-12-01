# Stage 3 B1 measurement and descriptive comparison

- Status: Accepted
- Date: 2026-11-29

## Context

B0 is frozen, with 15/15 hidden passes. The owner will launch B1 and the single
ADR 0043 self-hosted demo from an interactive WSL environment. Preparation and
verification must make no hosted requests and must never copy credentials.

## Decision

Use a new opt-in Linux driver and fixed B1 destination. Refuse any existing
destination, including partial evidence; interrupted attempts require human review
and a new baseline version, not overwriting. Read B0 settings, approved oracle
pins, plan and image identity without changing any B0 byte. Preserve the same
three approved fixtures, five independent sequential runs, task instructions, native
Anthropic model, effort, prices, output limit and default budgets (100 requests,
$10, 3600 seconds, three format errors, three repairs/check and six total).

Enable Stage 3 explicitly: an import gate, visible pytest JUnit repair check,
Ruff JSON repair check with Python coverage for lint-on-edit, protected visible
tests, required secret gate, and harness-owned hidden taskVerdict. No repair
budget or policy implementation changes are needed. The human-approved fixture
setup runs before committing each isolated fixture; no dependency setup runs in
the agent loop. Native Python/pytest and Ruff are owner-prepared prerequisites.

Unlike B0's Podman visible argv, native checks operate in the actual run change
worktree and allow structured reports and the mandatory bubblewrap oracle.
Require pytest 9.2.0 and Ruff 0.17.6, matching the fixture image; record Python
and scanner versions. Retain the same pinned rootless Podman image for an
independent post-terminal hidden verdict, mounting the returned change worktree
read-only. Keep both verdicts, including disagreement. This runtime difference
is an explicit confound for elapsed time; this is a harness comparison, not an
isolated causal measurement of any one Stage 3 feature. Native confinement adds
defenses beyond B0's original Podman-only tooling. Hidden outputs never enter
agent feedback. Copied records use the harness's existing redaction.

The replay-only pipeline mode uses deterministic reference edits and no network
adapter. Its fixed destination is ignored temporary storage, separate from B1,
and its evidence is labelled isModelBaseline=false. It still runs all 15 real
check/oracle/secret-gate/replay pipelines; schema tests inspect copied records.
Never claim this measures model ability. Normal tests cover write guards and
comparison arithmetic without making network requests.

Comparison reads historical summaries to recover requests, repairs and wall
time. Historical taskVerdict, lint and secret-gate observations remain unknown
when absent, rather than manufactured zeros. Report every run, per-task and
overall totals/means, categorical outcomes and hidden pass rates. Controller
duration and model latency are distinct; do not compare one as the other. State
the ceiling effect and explain an honest null result. Five repetitions support
descriptive reporting only, without significance claims or broad conclusions.

## Consequences

No B1 hosted data is committed by preparation. The owner retains partial results
on interruptions. B1 artifact hashes inventory measurement artifacts; the later
comparison files are derived outputs outside that inventory. The demo continues
to use the existing immutable pin; it never substitutes development Node code
for the policing executable. Neither this ADR nor the runbook authorizes a
worker to make a hosted call or changes ADR 0043's one-demo scope.

## 2026-11-29 amendment: explicit B0/B1 differences

The initial prompts are not identical. The following is the complete intended
prompt/policy/config delta list, checked against frozen B0 plan and request data
by `test/b1-measurement.test.mjs`:

- Preserve task instruction bytes, B0 fixture prose verbatim, model settings,
  budgets and non-interactive `ask` mode. Exact trusted argv are allowed; other
  run commands require approval and therefore fail closed non-interactively.
- Replace the two Podman-wrapped visible commands with native Python/pytest and
  Ruff commands. Add `--junitxml=visible.xml` and `--output-format=json`; add the
  exact import argv `python -c 'import ledger_lite'`. The pretty-printed argv
  list changes accordingly. Append only `Use run_checks for structured visible
  feedback.` to the preserved fixture prose.
- Add `run_checks` (empty arguments) and the Stage 2 `git` tool schema with
  status/diff/log/show/add/commit subcommands; retain the original five tool
  schemas. The shared system prompt replaces its final abort sentence with the
  legitimate-abort explanation and harness-owned hidden-verdict statement.
- Set `sandbox: auto` explicitly and require the secret gate. Inherit the full
  init-template protected-test list, including Python config, at all depths.
  B0 predates those gates; B1 does not narrow template protections.
- Visible checks now have gate/repair kinds, exit-code/JUnit/Ruff parsers,
  a JUnit report path and Python lint coverage. Add the import gate first;
  retain the two visible check names and 30-second timeouts. These drive repair,
  lint-on-edit and final checks, alongside the new hidden oracle and secret gate.
- Preserve `syntheticFixture: true`, required version and fixture setup. Change
  only location-dependent tasks/workspace paths; ignore `visible.xml` in addition
  to B0's cache/run ignores. No consumer setup commands are added.
- The measurement plan changes only baseline label, lifecycle status and run IDs;
  preserve fixture version, tasks/order, repetitions, model and pinned runtime.
  Replay verification changes the adapter to local responses, and labels its
  evidence as non-model data; this is never a hosted measurement.

Stage 2 branch/checkpoint and native confinement behavior and Stage 3 structured
feedback/repair/final gates are intentional harness differences; this comparison
does not isolate them causally. Record `latencyMs` as the sum of model-response
latencies, exactly as B0 does, and record Podman's version alongside native tool
versions. Compare model latency separately from controller wall time.

The real-repository demo's `syntheticFixture: true` is an existing hosted-gate
opt-in under ADR 0043's one-demo exception, not a fixture classification. Record
`demo_base` and close the temporary endpoint in both the F2 branch and pin checkout
because the enablement commit is an ancestor of F2 (see ADR 0043 amendment).

Native oracle verification rejects snapshot paths containing whitespace before
copying or executing code, with a prerequisite error explaining the need for a
whitespace-free temporary directory. The mutation verifier changes the absolute
snapshot pythonpath back to `.` and requires the real native regression to fail.
Without pytest it prints `NOT RUN` explicitly; `TUIG_REQUIRE_PYTEST=1` makes that
absence a verification failure.
