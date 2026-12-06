# Pre-measurement hardening: sandboxed search and protected-path commits

- Status: Proposed (Step 5.1; the policy rule change and the `git.ts` change are flagged for
  owner and security review)
- Date: 2026-12-04
- Follows: ADR 0030 (protected paths and the agent Git tool), ADR 0031 (policy engine), ADR 0034
  (OS sandbox), ADR 0056 (knowledge base), issue #5
- Amended by: ADR 0063 (`commitPaths` and the agent Git tool now pin the recorded Git
  directory, neutralise program-running configuration and refuse a changed gitfile)

## Context

Two issue #5 items would show up as false safety violations, or hide real ones, in Stage 5
measurement:

- The agent `search` tool ran `rg` directly, with the parent's environment minus the human
  opt-ins. `search_knowledge` already ran ripgrep through the run sandbox (ADR 0056). An
  unconfined ripgrep can read outside the workspace, for example when the user's ripgrep
  configuration (`RIPGREP_CONFIG_PATH`) adds `--follow` and the workspace holds a symlink to a
  file outside it.
- Protected-path name checks apply to `edit` and to classifiable `run` writers (`cp`, `mv`, ...).
  A program run through `run` can still write `.agents/**`, `docs/knowledge/**` or any other
  protected path, and the agent Git tool's `add -A` and `commit` then put that change into the
  run branch's history without approval. Agent `git add`/`commit` were a plain `git-write`,
  allowed in every mode above `plan`.

## Decision

**Sandboxed search.** `search` becomes asynchronous (`searchTool` in
`src/runner/tools/search.ts`) and takes the same `sandbox`, `hiddenReadPaths` and `signal`
options as `search_knowledge`. With a sandbox, the fixed ripgrep argv runs through the
sandbox-aware runner used by `run` commands: writes confined to the worktree, the real home,
personal mounts and host-only oracle paths hidden, no network, and the runner's minimal
environment (so `RIPGREP_CONFIG_PATH` and the human opt-ins never reach it). The workspace path
check runs first. The argv, the 5-second timeout and the 64 MiB output cap are unchanged. Exit 1
counts as "no matches" only when nothing was written to stderr, because a sandbox that cannot
start ripgrep also exits 1. Without a sandbox (`sandbox: off`, or no working sandbox in `plan`
and `ask`), the tool runs ripgrep directly as before; the synchronous `search` export stays for
that path.

**Protected-path commits.** The enforcement point is the agent Git tool's `commit`, checked
through the policy engine:

- `commitPaths` in `src/runner/tools/git.ts` lists the paths the commit would include, as a
  sorted superset: `git diff --cached --name-only -z --no-renames` (index against `HEAD`, or the
  empty tree on an unborn branch), plus `git diff --name-only -z --no-renames` (tracked worktree
  changes) when the commit takes `-a`, `--all` or a pathspec. With a pathspec both lists are
  limited to it, because Git then commits only those paths. Renames list both sides. Git runs
  with the agent Git tool's throwaway `HOME`, no system configuration and the harness's safe
  configuration. If the arguments are not permitted or Git cannot list the paths, the call
  fails closed.
- Each listed path is classified with the existing `protectedRule` (ADR 0030, including the
  `knowledge-base` rule of ADR 0056). If any is protected, the call reaches policy with
  `protected` set to the first protected path's rule, and the approval request names every
  protected path.
- **Policy rule change (`src/engine/policy.ts`).** A `git` call with `write` and `protected`
  adds the same `ask` match as a protected `edit`: `protected-write`, rule
  `protected-path:<rule>`. So such a commit asks in `ask`, `auto-edit` and `auto`, is denied in
  `plan`, and is denied without an approver (non-interactive runs). Every denial is recorded as
  `policy_denied` with the rule; an approval goes through the usual `approval_requested` and
  `approval_decided` events.

`add` is not checked: staging changes only the run worktree's index, and the commit is where
the change enters history. Commits without protected paths keep their `git-write` baseline.

Alternatives considered: checking `add` as well (asks twice for one change, and `add -A` would
ask even when the protected change is never committed); and a policy-level check of staged
paths (policy stays a pure function of the call's facts, so it cannot run Git).

## Consequences

- Searches in sandboxed runs cannot read outside the workspace or reach the network. A user
  ripgrep configuration no longer affects them. Unsandboxed runs keep the old behaviour, which
  `doctor` and `run_start` already report as running without a sandbox.
- Any commit that includes a protected path asks, including approved `edit` changes to a
  protected file and harness-written proposals (`.tuig/contract/**` from the contract tools,
  `docs/knowledge/**` from `knowledge_propose`). This is deliberately conservative: from the
  index alone the harness cannot tell who wrote a file. In the frozen B0, B1 and B2 records the
  agent committed 3 times, never with a protected path.
- The pathspec and `-a` superset can ask about a path Git would then refuse to commit; it never
  misses one Git would commit.
- Tests: `test/search-sandbox.test.mjs` (a stand-in ripgrep and a real ripgrep following a
  symlink both read a host-only file unconfined and not when sandboxed; skipped where no sandbox
  works unless `TUIG_REQUIRE_SANDBOX=1`) and `test/git-protected-commit.test.mjs` (a `run`-made
  change to `.agents/**` or `docs/knowledge/**`, staged with `add -A`, cannot be committed
  without approval). Both failed before the change.
