# Markdown knowledge base in docs/knowledge with ripgrep

- Status: Accepted
- Date: 2026-12-03
- Amends: ADR 0054 (init template v2 also scaffolds `docs/knowledge/README.md`), ADR 0031
  (adds the `knowledge-base` protected-path rule)
- Partially supersedes: ADR 0024 (stable prefix contents, as ADR 0055 did for skills)

## Context

Step 4.6 adds a small, searchable knowledge base so agents can reuse sourced facts about a
repository. Retrieved text is untrusted, and agents must not be able to promote their own
claims to accepted knowledge. Ripgrep is already the search tool (ADR 0022) and `tuig doctor`
already probes it, but it is often missing on native Windows. Whether a knowledge layer improves
agent outcomes is unverified until the Step 4.8 ablation. The owner decided the location, item
format and write rules on 2026-12-03.

## Decision

**Location.** The knowledge base is `docs/knowledge/` in the repository: a visible directory,
so ripgrep needs no `--hidden`, and humans review it like other docs. `docs/knowledge/README.md`
documents the format and is not an item.

**Items.** One Markdown file per item, `<id>.md`, starting with YAML frontmatter between `---`
lines, parsed with `yaml` (ADR 0046) with duplicate keys rejected. Fields: `id` (kebab-case:
lowercase letters, digits and single hyphens, at most 64 characters, equal to the file name
without `.md`), `status` (`proposed` or `accepted`), `source` (a path, URL, run ID or `human`;
1 to 500 characters), `confidence` (`low`, `medium` or `high`), `created` (an ISO date, optionally
with a time) and optional `conflicts_with` (at most 20 distinct other item ids). Unknown fields
are errors, as for skills (ADR 0054). Items are at most 64 KiB. Files and directories whose name
starts with `.` and symbolic links are ignored; an id used twice anywhere under the directory
is an error.

**When the tools are offered.** At run start (and at the start of a resumed run) the harness
checks the run worktree: when `docs/knowledge/` is a real directory (neither `docs` nor
`knowledge` a symbolic link), the run offers `search_knowledge` and `knowledge_propose`,
appended after the base tools and after `activate_skill` when skills are offered too, and
`run_start` records `knowledge: true`. The worktree is checked, not the main checkout, because
the tools search and write the worktree. The decision is made once. Without the directory the
tools do not exist (a call fails schema validation) and the prefix, tool list and events are
byte-identical to before. No prefix text is added besides the tool schemas.

**search_knowledge.** Input `{ query, regex? }`: a query of 1 to 200 characters, a literal
string unless `regex` is true. No flags come from the agent. The harness runs ripgrep through
the same policy decision as the `search` tool (a read, allowed in every mode), with a 5 s
timeout, at most 16 MiB of output and `--` before the query. When the run has an OS sandbox
(the one `run` commands use), ripgrep runs through the same sandbox-aware runner as `run`:
confined to the worktree, with the real home, personal mounts and the host-only oracle paths
hidden, no network, and the runner's minimal environment (PATH, locale and a temporary home;
never the human opt-ins, ADR 0051). Without a sandbox it runs directly with the `search` tool's
environment (the parent's minus the human opt-ins). Fixed flags: `--json --no-config
--ignore-case --sort path --max-count 21 --max-filesize 1M --glob *.md --glob !.* --glob
!credentials* --glob !tests-hidden`, plus `--fixed-strings` for a literal query, searching only
`docs/knowledge`. `--glob !.*` is needed because ripgrep on Windows treats only
attribute-hidden files as hidden. Each matched file is re-resolved inside the worktree with the
read rules of the file tools (credential, state, escaping and dot paths are dropped) and hashed
with sha256. Hits are sorted by path, then line. At most 20 matches per file are kept; ripgrep
is asked for 21 so that a file past the cap sets `truncated`. A result holds at most 20 hits,
each hit's line text at most 400 UTF-8 bytes (clipped on a character boundary, control
characters other than tab turned into spaces), and at most 12000 bytes of hits serialised as
JSON; `truncated` says when a cap bound and `matched` counts the matches kept after the
per-file cap and before the other caps. Each hit carries `path`, `line`, `sha256` and, when the
file parses as an item, its `id` and `status`. The result is JSON inside the usual
`<untrusted source="tool:search_knowledge">` block, so injected delimiters or tags in an item
are escaped by `untrusted()` like every tool output. A search that cannot complete returns a
structured failure `{ error, message, next_action }`: `ripgrep_missing`, `invalid_regex`,
`output_too_large` and `search_failed` with status `nonzero_exit`, `search_timeout` with
`timeout` and `search_cancelled` with `cancelled`. Ripgrep's exit 1 counts as "no matches" only
with its closing JSON summary, because a sandbox that cannot start `rg` also exits 1.

**Offered versus read.** Each `search_knowledge` call records a `knowledge_offered` event with
the query and each returned hit's `path`, `line` and `sha256`. When a run with the knowledge
tools reads a file under `docs/knowledge/` with `read_file`, a separate `knowledge_read` event
records the `path`, the `sha256` of the file read and `offered` (whether an earlier hit named
it). Reads through `search`, `git` or `run` are not recorded as knowledge reads.

**knowledge_propose.** Input `{ id, body, source, confidence, conflicts_with? }`; `source` and
`confidence` are required. Supplying `status`, `created` or `accepted` is refused by name
(`policy_denied`, rule `knowledge-proposal-only`). The harness creates
`docs/knowledge/<id>.md` in the run worktree with `status: proposed`, the agent's `source` and
`confidence`, `created` set to today's UTC date and the `conflicts_with` list, re-validates the
file, and writes it with exclusive create, so it never overwrites a file. It refuses an id that
already exists anywhere in the knowledge base, the reserved id `readme`, ids that fail the
pattern (schema validation) and `conflicts_with` ids that are not other existing items. A
`knowledge_proposed` event records the id, path, sha256, status and conflicts. Like the
contract tools (ADR 0052) it writes only through the harness, so it bypasses the policy check
and works in every mode.

**Conflicts.** Both items are kept; the existing item is never changed. A conflict is kept only
with an open question: the harness records a non-blocking open question through the
`ask_question` internals (ADR 0052), so a `contract_write` event records it and the final
contract gate sees it; the question id is in the reply and the `knowledge_proposed` event. When
the worktree has no contract to hold the question, a proposal with a non-empty
`conflicts_with` is refused before anything is written (`contract_missing`, with a
`next_action` to propose without `conflicts_with` or to ask the human to run `tuig init`). If
the question cannot be recorded, the new item is removed and the call fails (fail closed with
`fatal` when the contract write itself could not be undone).

**Agent edits need approval.** `protectedRule` gains the rule `knowledge-base` for any path
with consecutive components `docs` and `knowledge` (matched case-insensitively, like the other
rules) and everything below. Agent `edit` calls and `run` commands that delete or write there
(`rm`, `mv`, `cp`, `touch` and the other listed writers) therefore ask for approval and are
denied non-interactively, in every mode. Unlike harness state, the knowledge base stays
readable by `read_file` and `search`. Only a human sets `status: accepted`, by editing the file.

**Doctor.** A missing `rg` already fails the `rg` check, so `doctor` is `degraded` with
`TUIG_E_PREREQUISITE` and the fix "Install ripgrep.", not an error. A new `knowledge` check
validates item frontmatter: no `docs/knowledge/` passes, invalid items degrade with the file,
the fault and a fix that points to the README.

**Init.** Template version 2 gains `knowledge-readme.md`, bundled as
`docs/knowledge/README.md` and recorded in the template lock at `templateVersion: 2` like
every file init creates (ADR 0054). The engine function `initialize` writes it only with
`{ knowledge: true }`, which `tuig init` passes; fixture and measurement callers leave it off,
so their runs keep the frozen prefix and tools (ADR 0044). `templates/init/v1/` is unchanged.
tuig's own repository has `docs/knowledge/README.md` and no items.

**FTS5 is deferred.** SQLite FTS5 ranking is not added. It would need a new dependency or a
newer Node built-in, an index to keep in sync and ranking that is harder to make deterministic.
Ripgrep over a small Markdown directory is enough until the Step 4.8 ablation shows the
knowledge base helps and that search quality limits it.

## Consequences

No new dependency. The events schema gains the `knowledge_offered`, `knowledge_read` and
`knowledge_proposed` types additively; replay copies them like `contract_write`, so older
records replay unchanged. On native Windows without `rg` on PATH, `search_knowledge` returns a
`ripgrep_missing` failure whose `next_action` points to `tuig doctor`, and the ripgrep tests
skip there; they run on WSL and CI. Command checks remain best effort, as for the other
protected paths: deleting a parent such as `docs` or the worktree root, or a program that
writes files itself, is not classified as a knowledge-base write. The existing `search` tool
still runs ripgrep unconfined; sandboxing it is a separate follow-up.
