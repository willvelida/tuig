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
