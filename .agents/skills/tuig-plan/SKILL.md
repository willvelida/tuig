---
name: tuig-plan
description: Turn researched requirements into a small, checkable plan in a tuig repository. Use after research and before editing code. Maps every requirement to acceptance criteria and named checks, splits the work into small steps and surfaces gaps as open questions.
---

# tuig plan

Make a plan a reviewer can check against the contract.

## Rules

- Plan only from accepted requirements. Proposed items are inputs to confirm, not
  commitments.
- Do not invent acceptance criteria or checks silently. Missing ones are gaps to
  report.
- Do not change `.tuig/contract/` directly; propose through the harness tools.

## Steps

1. List the accepted requirements in scope (`REQ-nnn`) from the contract excerpt.
2. For each requirement, find the acceptance criteria (`AC-nnn`) that cover it and the
   check names they reference in `.tuig/checks.json`.
3. Report each gap: a requirement without a criterion, a criterion without a check,
   or a check that does not exist. Raise it with `ask_question`, or propose a
   requirement with `contract_propose`.
4. Split the work into small steps. Each step names:
   - the files it touches;
   - the requirement and criterion it serves;
   - the check that shows it works.
5. Keep steps independent and reversible where possible; put risky steps first.
6. Record assumptions you rely on with `record_assumption`, with a confidence.
7. Log the plan with `log_progress` (`note`). Gate G3 (plan approved) is a human
   decision; do not claim it.

## Output

A numbered list of steps, each traced to `REQ-nnn`, `AC-nnn` and a check name, plus
the gaps and open questions.
