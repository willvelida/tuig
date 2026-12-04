# Harness-only acceptance results

- Status: Accepted
- Date: 2026-12-01

## Context

The implementation guide says "the agent may only flip `passes`" in `acceptance.json`. If the
agent's claim counted as an acceptance result, a model could mark work done without evidence.
Owner decision D2 (2026-12-01) replaces that wording.

## Decision

This is a deviation from the guide. The harness, not the agent, sets `passes` in
`acceptance.json`, using the results of the checks listed for each criterion. The agent cannot
write `passes`. The schema marks the field required, `readOnly` and "Harness-only". The agent
tools and policy that enforce this arrive in Step 4.4.

An agent's claim about a criterion is recorded separately in `agent_claims`. Each claim has
`inferential: true`, an `agent:` author, a date and a note. Claims never set or override
`passes`, and are never treated as evidence that the criterion passed.

## Consequences

Acceptance status depends on deterministic check results, not on model statements. Agents can
still report what they believe, and reviewers can see the gap between claims and checks. Any
later change to who may write `passes` needs a new decision.
