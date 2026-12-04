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
    size: feature # optional: feature | small (default small)
```

Only a human sets `accepted`. Agent-produced discovery output is always `proposed`, with its
`source` and `confidence`. `tuig contract check` enforces this with human receipts (see
[Human receipts](#human-receipts)); the loader validates only the format.
`statement` may use EARS wording. ADR 0009 requires it only for feature-sized work: when an
accepted requirement has `size: feature`, `tuig contract check` requires EARS wording (see
[Traceability gate](#traceability-gate)). A missing `size` means `small`.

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

`checks` names visible checks in `.tuig/checks.json`, or hidden-oracle checks that the task's
`task.json` declares in `oracle.checks` (ADR 0049). `passes` is required and harness-only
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

## Traceability gate

`tuig contract check [--task <id>]` checks the contract's links without writing any file
(ADR 0049). It needs a trusted, configured repository. It returns `data.result`:

- `pass`: every rule holds. Status `ok`.
- `fail`: one or more findings. Status `error` with `TUIG_E_CONTRACT_CHECK`.
- `not_applicable`: there is no `.tuig/contract/` path at all. Status `ok`, with a
  `next_action` that explains how to add a contract. Any other state of that path (a file, a
  symlink, an unreadable directory, or a name that differs only in letter case) is checked and
  fails closed.

Names are compared with the real directory entries, so they are case-sensitive on every
platform, including case-insensitive file systems on Windows and macOS. A wrong-case `.tuig`,
`.tuig/contract`, contract file name, `.tuig/decisions` or `.tuig/checks.json` gives the same
finding everywhere.

Every finding has a `rule`, a repository-relative `file`, an optional item `id`, an optional
link target `ref` and a `message`. `data.findingCount` and `data.byRule` count every finding.
`data.findings` holds at most 100 of them (`data.truncated` counts the rest). Text is limited
to 300 characters with control characters replaced. Finding text can quote contract content, so
treat it as untrusted data (`data.notice` says so).

| Rule | Finding |
|---|---|
| `contract_missing` | Final validation only: the repository has a contract but the run's worktree does not. |
| `contract_invalid` | A contract file is missing, wrongly cased, unreadable, oversized, a symlink or malformed, or `.tuig/contract` is not a real, exactly named directory. |
| `duplicate_id` | Two items in one file share an ID. |
| `checks_invalid` | `.tuig/checks.json` is missing, wrongly cased (`.tuig` or `checks.json`), unreadable or invalid. Check names are then not resolved. |
| `task_invalid` | `--task` names a task whose metadata or reviewed hidden oracle cannot be loaded. |
| `uncovered_requirement` | An `accepted` requirement is not named by any acceptance criterion. |
| `ears_required` | An `accepted` requirement with `size: feature` does not use EARS wording. |
| `dangling_requirement` | A criterion names a requirement ID that does not exist. |
| `dangling_check` | A criterion names a check that is neither in `.tuig/checks.json` nor declared by the applicable task's hidden oracle. Names are exact and case-sensitive. |
| `dangling_supersedes` | A `supersedes` entry names an ID that does not exist. |
| `dangling_related` | An open question's `related` entry names an ID that does not exist. |
| `dangling_decision` | A decision path does not name a regular file directly in `.tuig/decisions/`. |
| `unreceipted_acceptance` | An `accepted` requirement has no matching human receipt (see [Human receipts](#human-receipts)). |
| `unreceipted_answer` | An `answered` open question has no matching human receipt. |

Malformed or unreadable input is always a finding, never an empty list. When a contract file is
malformed, the link rules do not run, because there is nothing reliable to check.

Decision paths are a requirement's `decisions` entries and any
`.tuig/decisions/NNNN-slug.md` path written in any contract file, such as the brief's
`Decisions` section or a `decision` line in `progress.log`. File names must match exactly,
including case, on every platform.

EARS wording uses upper-case keywords: `[preamble] THE <system> SHALL <response>`. The optional
preamble starts with `WHEN`, `WHILE`, `WHERE` or `IF`, in any combination. A preamble that
contains `IF` must end with `THEN`. Examples:

- `THE SYSTEM SHALL log every export.` (ubiquitous)
- `WHEN a user requests a month THE SYSTEM SHALL return CSV.` (event-driven)
- `WHILE exporting THE SYSTEM SHALL show progress.` (state-driven)
- `WHERE audit mode is on THE SYSTEM SHALL keep a copy.` (optional feature)
- `IF the month is empty THEN THE SYSTEM SHALL return a header.` (unwanted behaviour)

Hidden-oracle checks count only when a reviewed task declares them by name in `task.json`:

```json
{ "oracle": { "framework": "pytest", "hidden": "tests-hidden/test_oracle.py", "checks": ["hidden-acceptance"] } }
```

Without `--task`, no hidden-oracle name resolves.

### In final validation

`tuig run` runs the same gate in final validation, after the secret gate and protected-test
approval and before the hidden oracle. It checks the contract in the run's worktree against the
checks the run loaded and the hidden-oracle names declared by the run's own task. An
`--instruction` run has no hidden-oracle names. When neither the repository nor the worktree has
`.tuig/contract/`, the gate is not applicable: nothing is recorded and the outcome is unchanged.
Otherwise the result is recorded as a `contract_check` event and as `contractCheck` in the run
summary and envelope. A failing gate ends the run in `FAILED_VALIDATION` with
`TUIG_E_CONTRACT_CHECK`.

## Human receipts

A `status: accepted` value in a file cannot show who wrote it. Human decisions are therefore
recorded as receipts in user-level state, outside the repository (ADR 0051). Only these
human-only verbs write receipts. They are never agent tools.

| Verb | Contract change | Receipt |
|---|---|---|
| `tuig contract accept <REQ-id>` | Sets `status: accepted` in `requirements.yaml` | `requirement`, `accepted` |
| `tuig contract reject <REQ-id>` | Sets `status: rejected` in `requirements.yaml` | `requirement`, `rejected` |
| `tuig contract answer <OQ-id> <answer>` | Sets `status: answered` and `answer` in `open-questions.yaml` | `question`, `answered` |
| `tuig gate approve <G1-G4>` | None | `gate`, `approved` |

`tuig gate status` is read-only. It reports each gate (G1 scope, G2 ambiguity resolved, G3 plan
approved, G4 result review) as `approved`, `stale` (the contract changed after the approval) or
`missing`, with a `next_action` while any gate is not approved.

Each verb needs a trusted repository and a valid contract, and needs a person:

- At a terminal (stdin and stderr are terminals), the verb shows the repository path and root
  commits, the action, and the exact content the receipt binds as JSON string literals, then
  asks for `y`. Every code point that is not plainly visible (controls, format, bidirectional,
  zero-width and tag characters, soft hyphens, variation selectors, other default-ignorable,
  private-use and unassigned code points, and line and paragraph separators) is shown as a
  visible `\uXXXX` or `\u{XXXXX}` escape, in the path and every other line too. A `WARNING` line
  counts them when there are any besides tabs and line feeds. The receipt binds the original
  characters. Any other answer writes nothing (`TUIG_E_HUMAN_DECLINED`). If the contract
  changes before you confirm, nothing is written (`TUIG_E_CONTRACT_CHANGED`).
- In automation, set `TUIG_HUMAN_CI=1` (exactly `1`) after reviewing the contract. The receipt
  records `via: "TUIG_HUMAN_CI"` instead of `via: "interactive"`. `TUIG_TRUST_CI` does not count.

Otherwise the verb refuses with `TUIG_E_HUMAN_REQUIRED`. An agent must ask the human instead.
Agent tools and sandboxed commands never receive `TUIG_HUMAN_CI` or `TUIG_TRUST_CI`, even if
`policy.passEnv` lists them.

A malformed contract, an unknown ID (`TUIG_E_CONTRACT_ITEM`), an invalid answer (1 to 4000
characters) or an unusable receipt store (`TUIG_E_RECEIPT`) fails before anything is written.
After confirmation the verb holds the receipt lock (below) for its whole commit. Under the lock it
re-checks the repository identity and the contract; if either changed since the display,
including while it waited for the lock, nothing is written (`TUIG_E_CONTRACT_CHANGED`). It then
checks the size of every file it will write: an edited contract file or `progress.log` over the
loader's 1 MiB limit (`TUIG_E_CONTRACT_TOO_LARGE`) or a receipt store over 16 MiB
(`TUIG_E_RECEIPT_TOO_LARGE`) is refused before anything is written, leaving every file unchanged.
Then it writes the receipt first, then the contract edit, then one `progress.log` event,
appended to the log as it stands under the lock, so concurrent verbs lose no status change and
no event:

```text
2026-12-02T01:02:03.456Z human:owner decision human-receipt accepted REQ-001 sha256=<64 hex> via=interactive receipt=<uuid>
```

Edits keep comments, key order, scalar styles and every other item. Line endings become LF.
Provenance fields are kept as written. The deciding human is the receipt's `author` and the
event's actor (`human:<local account name>`). No verb sets `passes`.

Contract files are replaced atomically: a temporary file in `.tuig/contract/` is renamed over the
exact file name, after the same symlink and exact-name checks the loader applies. If a contract
file cannot be replaced after the receipt is stored, the verb fails with `TUIG_E_CONTRACT_WRITE`.
The receipt stands and the gate fails closed (a stored rejection fails the item if it is set to
`accepted`; an acceptance or answer counts only once the file records exactly that content). Fix
the write problem and run the same command again to complete the edit and the event.

Receipts are stored in `$XDG_CONFIG_HOME/tuig/receipts.json` (default
`~/.config/tuig/receipts.json`) with mode 0600, next to `trusted.json`. Each write holds the
exclusive lock file `receipts.json.lock` beside it, re-reads the store afterwards and fails
closed before the contract changes if the new receipt is missing (`TUIG_E_RECEIPT_UNVERIFIED`).
The one user-level lock also covers each verb's contract edit and event, in every repository.
A lock held by another process for more than 10 seconds gives `TUIG_E_RECEIPT_LOCKED`. A lock
at least 30 seconds old whose owner is gone (no owner recorded, or a pid on this host that no
longer exists) is removed automatically. A lock from another host or a live process never is;
delete it yourself once you have checked that its owner has exited. A symlinked lock file is
refused (`TUIG_E_RECEIPT`). See ADR 0051 for the full policy. The store's format:

```json
{
  "schema_version": 1,
  "receipts": [
    {
      "receipt": "6f1c2d1e-8a59-4f57-9a0c-0d6b0f5d9b1e",
      "kind": "requirement",
      "id": "REQ-001",
      "decision": "accepted",
      "sha256": "<64 hex>",
      "repository": { "path": "/home/owner/src/invoices", "rootCommits": ["<commit>"] },
      "author": "human:owner",
      "via": "interactive",
      "at": "2026-12-02T01:02:03.456Z"
    }
  ]
}
```

A receipt matches when its `repository` equals the repository's canonical path and full set of
root commits, and its `sha256` equals the current content hash. Only the latest receipt for an
item in that repository counts, so a later `reject` cancels an earlier `accept`. Hashes are sha256
over canonical JSON (sorted keys):

- A requirement binds every field except `status`, `source`, `as_of`, `author` and
  `confidence`: `id`, `title`, `statement`, and `size`, `rationale`, `supersedes` and
  `decisions` when present. Editing any of these invalidates the receipt. Editing provenance
  does not.
- An answer binds `id`, `question`, `answer`, and `related` and `supersedes` when present.
- A gate binds the gate ID and the whole contract except `passes`, `agent_claims` and
  `progress.log`.

In `tuig contract check` and in final validation, every `accepted` requirement and `answered`
question needs a matching receipt. A missing receipt, one for another repository or path, one
for other content, a latest receipt that rejects, or an unreadable store is a finding. Rejected
and proposed requirements, and open and withdrawn questions, need none. Final validation uses
the main repository's identity, not the run worktree's. Receipts are per path: a new clone needs
its own human decisions.

## Agent contract tools

During `tuig run` the agent has four harness tools that write the run worktree's
`.tuig/contract/` (ADR 0052). They are offered in every run, and they only add items:

| Tool | Adds |
|---|---|
| `contract_propose` | A requirement with `status: proposed` (`title`, `statement`, `confidence`, optional `rationale`, `size`, `supersedes`). |
| `record_assumption` | An assumption with `status: proposed` (`statement`, `confidence`, optional `supersedes`). |
| `ask_question` | An open question (`question`, `blocking`, optional `confidence`, `related`) and a `question` line in `progress.log`. |
| `log_progress` | One `progress.log` line with event `note`, `started`, `completed`, `blocked` or `check`. |

The harness allocates IDs and sets `author: agent:<run-id>`, a `source` naming the run and
`as_of`. A call that supplies `id`, `status`, `accepted`, `passes`, `agent_claims`, `author`,
`answer`, `source` or `as_of` is refused with a structured error and writes nothing. The tools
never write `acceptance.json`, never edit an existing item and never answer a question.
Conflicting proposals (one that `supersedes` an item, or a requirement whose title matches a live
requirement with a different statement) are kept, and the harness adds an open question that
relates both. Every write holds the receipt lock and is validated with the loader before anything
is replaced. If the files cannot be replaced, the contract does not re-load or the
`contract_write` event cannot be recorded, the write is undone and the restored bytes are
checked; if that check fails, the run ends as `ERROR` with `TUIG_E_CONTRACT_RESTORE`. A question
written as the run's agent without a `contract_write` event blocks the G2 resume and fails final
validation. Without a contract the tools
return a `contract_missing` error. Raw edits to `.tuig/contract/**` with the file tools still
need approval and are denied non-interactively.

When the run worktree has a contract, the task message also carries a bounded excerpt of it
(brief Goal, Scope and Out of scope; accepted and proposed requirements and assumptions; open
and answered questions), inside untrusted delimiters, and one line saying that stopping at G2 is
legitimate. The system prompt and tool schemas do not change.

### Stopping at G2

`ask_question` with `blocking: true` ends the run as `AWAITING_HUMAN` with reason `G2`. Calls
after it in the same turn are not run. The summary and envelope list the questions in
`awaitingHuman`. To continue:

```text
tuig contract answer --run <run-id> OQ-001 "Round half even."
tuig run --resume <run-id>
```

`--run` shows and confirms the answer like `tuig contract answer`, writes it and the
`progress.log` event to that run's worktree contract, and binds the receipt to the main
repository. The resume refuses with `TUIG_E_RESUME` until every question the run raised is
answered with a valid receipt; `tuig gate approve G2` does not count (ADR 0053).
