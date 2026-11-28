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
three approved fixtures, five independent sequential runs, instructions, native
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
