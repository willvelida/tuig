# Contract file set and decisions location

- Status: Accepted
- Date: 2026-12-01

## Context

Stage 4 adds a persistent contract for consumer repositories. The implementation guide gives
the decisions directory in two places: `.tuig/decisions/` and `.tuig/contract/decisions/`.
Owner decision D6 resolves this.

## Decision

The contract lives in `.tuig/contract/` and has six files: `brief.md`, `requirements.yaml`,
`acceptance.json`, `assumptions.yaml`, `open-questions.yaml` and `progress.log`.
`docs/reference/contract.md` defines the formats. `schemas/contract-*.schema.json` publishes
the schemas for the four structured files.

The four structured files share these rules:

- Each has `schema_version: 1`.
- Unknown fields are rejected.
- IDs are unique and use the forms `REQ-001`, `AC-001`, `ASM-001` and `OQ-001`.
- Requirements and assumptions carry the review status `proposed | accepted | rejected`.
- Provenance fields are `source`, `as_of`, `author`, `confidence` and `supersedes`.

Only a human sets `accepted`. Step 4.3 enforces this.

The other two files have fixed formats:

- `brief.md` has one title and the sections Goal, Scope, Out of scope and Decisions, in that
  order.
- `progress.log` is an append-only file of `<UTC timestamp> <actor> <event> <message>` lines.

D6: MADR decision records for a consumer contract live in `.tuig/decisions/`, not in
`.tuig/contract/decisions/`. The contract refers to them through the brief's Decisions section
and optional requirement `decisions` paths of the form `.tuig/decisions/NNNN-title.md`. Link
targets are checked in Step 4.2.

`src/engine/contract.ts` holds the loader. `parseContract` validates file contents and
`loadContract` only reads files. Failures are coded `TUIG_E_CONTRACT` and list each file and
problem. A missing contract directory is `TUIG_E_CONTRACT_MISSING`. The JSON Schemas are
embedded in `src/engine/contract-schemas.ts` for the binary, and a test keeps the published
copies identical.

## Consequences

Steps 4.2 to 4.5 build on this format. The loader checks each file on its own. Cross-file
references, such as acceptance criteria pointing at real requirements or checks and decision
links resolving, are left to `tuig contract check` (Step 4.2). Repositories that ignore
`*.log` must un-ignore `progress.log`.
