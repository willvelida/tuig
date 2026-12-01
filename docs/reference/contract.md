# Contract file formats

A consumer repository's persistent contract lives in `.tuig/contract/`. MADR decision records
live beside it in `.tuig/decisions/` (ADR 0047). `src/engine/contract.ts` loads and validates
the contract without writing files, spawning processes or using the network. Any malformed,
missing or oversized file fails with `TUIG_E_CONTRACT`, and the error names every file at fault.
A repository with no `.tuig/contract/` directory fails with `TUIG_E_CONTRACT_MISSING`.

| File | Format | Schema |
|---|---|---|
| `brief.md` | Markdown, see below | — |
| `requirements.yaml` | YAML 1.2 | `schemas/contract-requirements.schema.json` |
| `acceptance.json` | JSON | `schemas/contract-acceptance.schema.json` |
| `assumptions.yaml` | YAML 1.2 | `schemas/contract-assumptions.schema.json` |
| `open-questions.yaml` | YAML 1.2 | `schemas/contract-open-questions.schema.json` |
| `progress.log` | Line format, see below | — |

All six files are required, each must be a regular file (not a symlink or directory) of at most
1 MiB, and each file is UTF-8. CRLF line endings and a leading byte order mark are accepted.
`.tuig` and `.tuig/contract` must be real directories inside the repository, not symlinks, and a
file that cannot be read fails with `TUIG_E_CONTRACT` naming the file.

## YAML rules

YAML files are parsed with the core schema (ADR 0046). Each file must hold exactly one document.
Duplicate keys, aliases, custom or unresolved tags, and any parser warning are rejected. Merge
keys (`<<`) are not expanded. Dates such as `as_of: 2026-12-01` remain strings.

## Shared fields

Every structured file has `schema_version: 1` and one list. Unknown fields are rejected. IDs are
unique within their file and use a prefix and at least three digits: `REQ-001`, `AC-001`,
`ASM-001` and `OQ-001`.

Provenance fields:

- `source`: where the item came from, such as a person, a document or agent discovery.
- `as_of`: the `YYYY-MM-DD` date the item was last known to be true.
- `author`: `human:<name>` or `agent:<name>`.
- `confidence`: `high`, `medium` or `low`.
- `supersedes`: optional IDs of earlier items of the same kind.

Conflicting items are both kept. Add an open question that lists both in `related`.

## requirements.yaml

```yaml
schema_version: 1
requirements:
  - id: REQ-001
    title: Monthly CSV export
    statement: WHEN a user requests a month THE SYSTEM SHALL return that month's invoices as CSV.
    status: proposed # proposed | accepted | rejected
    source: brief.md
    as_of: 2026-12-01
    author: human:owner
    confidence: high
    rationale: Optional.
    supersedes: [] # optional REQ IDs
    decisions: [.tuig/decisions/0001-csv-dialect.md] # optional
```

Only a human sets `accepted`. Agent-produced discovery output is always `proposed`, with its
`source` and `confidence`. Step 4.3 adds enforcement; the loader validates only the format.
`statement` may use EARS wording; ADR 0009 requires it only for feature-sized work.

## acceptance.json

```json
{
  "schema_version": 1,
  "criteria": [
    {
      "id": "AC-001",
      "requirements": ["REQ-001"],
      "description": "Exporting March 2026 returns three CSV rows plus a header.",
      "checks": ["tests"],
      "passes": false,
      "agent_claims": [
        {
          "passes": true,
          "note": "The new unit test looked green locally.",
          "as_of": "2026-12-01",
          "author": "agent:tuig",
          "inferential": true
        }
      ]
    }
  ]
}
```

`checks` names visible checks in `.tuig/checks.json`. `passes` is required and harness-only
(ADR 0048). The schema marks it `readOnly`. The harness sets it from check results, and agents
cannot write it. An agent's claim goes in `agent_claims`, which must have `inferential: true`
and an `agent:` author. Claims never change `passes`.

## assumptions.yaml

```yaml
schema_version: 1
assumptions:
  - id: ASM-001
    statement: Invoices are stored in UTC.
    status: proposed # proposed | accepted | rejected
    source: agent reading of db/schema.sql
    as_of: 2026-12-01
    author: agent:tuig
    confidence: low
```

## open-questions.yaml

```yaml
schema_version: 1
questions:
  - id: OQ-001
    question: ASM-001 and ASM-002 conflict. Which time zone is used?
    status: open # open | answered | withdrawn
    related: [ASM-001, ASM-002] # optional REQ, AC, ASM or OQ IDs
    source: conflict between assumptions
    as_of: 2026-12-01
    author: agent:tuig
    confidence: high # optional
```

`answer` is required when `status` is `answered`, and is not allowed otherwise.

## brief.md

```markdown
# <title>

Optional introduction.

## Goal

## Scope

## Out of scope

## Decisions
```

The first non-blank line is the only level-1 heading. The level-2 sections `Goal`, `Scope`,
`Out of scope` and `Decisions` must each appear exactly once, in that order, and none may be
empty (write `None.` if needed). Other level-2 sections may appear anywhere after the title.
Headings inside fenced code blocks are ignored. The `Decisions` section refers to records in
`.tuig/decisions/`.

## progress.log

An append-only log with one entry per line:

```text
<timestamp> <actor> <event> <message>
2026-12-01T04:00:00Z human:owner started Drafted the brief and REQ-001.
2026-12-01T04:10:00.250Z agent:tuig question Raised OQ-001 about time zones.
```

- `timestamp`: UTC `YYYY-MM-DDTHH:MM:SSZ`, with optional milliseconds.
- `actor`: `human:`, `agent:` or `harness:` followed by `[A-Za-z0-9._-]+`.
- `event`: `note`, `started`, `completed`, `blocked`, `decision`, `check` or `question`.
- `message`: 1 to 1000 characters with no control characters and no trailing whitespace.

Fields are separated by single spaces. A non-empty file ends with a newline, and blank lines
are not allowed. An empty file is valid.

Note: repositories that ignore `*.log` files must un-ignore `.tuig/contract/progress.log` so
that it gets committed.
