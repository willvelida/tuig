# Skill metadata in the stable prefix and the activate_skill tool

- Status: Accepted
- Date: 2026-12-02
- Partially supersedes: ADR 0024 (stable prefix contents)

## Context

ADR 0024 fixes the stable prefix as the system instructions, the tool schemas and the escaped
AGENTS material. Agent Skills (ADR 0054) are useful only if the model knows they exist, but
their bodies should cost context only when needed and must never run unverified. Agents cannot
read `.agents/` (`src/runner/tools/paths.ts`). The owner decided on 2026-12-02 (Q2) that skills
are offered only when the skills lock lists at least one skill, decided once at run start, and
that runs without skills keep exactly the earlier prefix and tools.

## Decision

**When.** At run start (and at the start of a resumed run), the harness reads
`.tuig/skills.lock.json` and the skills from the main repository root, like `AGENTS.md`, never
from the run worktree the agent can change. When the lock exists and lists at least one skill,
the run offers skills; otherwise nothing changes. The decision is made once, so the prefix is
the same before and after a skill is activated. `run_start` records the offered skill names.

**Prefix.** With skills, the stable prefix is the system instructions, the tool schemas with
`activate_skill` appended last, the escaped AGENTS material, one fixed harness line saying that
only names and descriptions are listed and that `activate_skill` loads a skill, and a
`<untrusted source="repository:skills">` block with one `- name: description` line (whitespace
collapsed) per skill whose hash matches the lock and whose frontmatter is valid. Skill bodies
are never part of the prefix or the task message. Without skills the prefix and the tool list
are byte-identical to ADR 0024 and ADR 0052.

**Tool.** `activate_skill` takes `{ name }` (a valid skill name). On every call it re-reads the
lock and the skill from the main repository root, checks the LF-normalised sha256 and the
frontmatter, and returns `Skill <name>:` followed by the body without frontmatter. The output
is wrapped as untrusted tool output like every tool result. A skill that is not in the lock, is
missing, does not match its hash or has invalid frontmatter is refused: status
`policy_denied`, a `policy_denied` event with rule `skill-lock`, and a reason that points to
`tuig skills diff`; no body text is returned. The tool only reads verified harness state, so,
like the contract tools (ADR 0052), it bypasses the policy check and works in every mode. In a
run without skills the tool does not exist and a call fails schema validation.

**Edits.** Writes to `.agents/**` and `AGENTS.md` keep their protected-path rules
(`agent-skills`, `agent-instructions`): they ask for approval interactively and are denied
non-interactively. Even an approved edit in the run worktree does not change what
`activate_skill` returns, which comes from the main repository and its lock.

**Git.** Git observations exclude `.agents`, so the agent's git tool is not a second way to read
a skill body. It refuses any path or `rev:path` argument that reaches `.agents` (any case or
form) and any blob named without a path, and `show` and `diff` get the exclude pathspec
`:(top,exclude,icase).agents` after the agent's own pathspecs. The harness splits the agent's
arguments into revisions and paths as Git does and always puts an explicit `--` before the
pathspecs, because Git would otherwise read `:(top,exclude,icase).agents` as an index blob once
a file of that name is staged. A path argument with that file name is refused. Revisions that
reach content no top-level pathspec filters are refused too: a blob or tree inside a range, a
`rev:path` whose `rev` is not the index, a commit or a commit's `^{tree}`, and, for `diff`, a
tree that is not a commit's root tree. `show` of a tree lists names only and stays allowed.
`log` offers no patch flags. `status`, `add` and `commit` are unchanged. A path that contains a
Windows 8.3 short-name alias (a part with `~` followed by a digit, such as `AGENTS~1` for
`.agents` or `SSH~1` for `.ssh`) is refused on every platform, in pathspecs and in the path of
`rev:path`, because Git for Windows accepts the alias as a worktree pathspec and would stage
the files under a name the exclude does not match. As a second check, a path argument that
names an existing file is resolved with the operating system's real path (which expands 8.3
aliases and links) and refused if it lands in `.agents`, a credential directory or outside the
workspace.

## Consequences

This partially supersedes ADR 0024: when the skills lock lists a skill, the prefix also holds
the skill metadata block and the `activate_skill` schema. Everything else in ADR 0024 holds.
Replay uses the recorded tools and messages, so older records replay unchanged. No schema
change is needed: `run_start` data is open and `policy_denied` already exists.
