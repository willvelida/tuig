---
name: tuig-validate
description: Validate a change in a tuig repository with the harness checks instead of self-assessment. Use after editing and before reporting a result. Runs the visible checks and the contract traceability gate, reports evidence, and never sets passes or claims success itself.
---

# tuig validate

Let executable checks, not your own judgement, decide whether the work is done.

## Rules

- Never set or edit `passes` in `acceptance.json`; the harness sets it from check
  results.
- Never weaken, skip or delete tests or checks to make them pass.
- Never claim success without check evidence. The harness decides the task verdict.

## Steps

1. Run the visible checks: the `run_checks` tool inside a tuig run, or
   `tuig checks` from a terminal.
2. Run the contract traceability gate with `tuig contract check` when the repository
   has `.tuig/contract/`.
3. For each failure, read the diagnostics, fix the code, and run the checks again.
   Stop repairing when the same failure repeats without progress.
4. Map the results back to acceptance criteria (`AC-nnn`) by check name. A criterion
   whose check did not run is unverified, not passed.
5. Log what ran and what it showed with `log_progress` (`check`).
6. If the task cannot be completed honestly, say why; `abort_with_reason` is a
   legitimate outcome.

## Output

The checks you ran, their results, the criteria they cover, and anything left
unverified. Leave the verdict to the harness and the human reviewer.
