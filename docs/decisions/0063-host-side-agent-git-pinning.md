# Host-side agent Git: a pinned Git directory, neutralised programs and a read-only gitfile

- Status: Proposed (Step 5.1 attempt 2; security fix, full scope approved by the owner on
  2026-12-04; the `src/sandbox/**` change is flagged for security review)
- Date: 2026-12-05
- Follows: ADR 0030 (the agent Git tool), ADR 0034 (OS sandbox), ADR 0061 (protected commits)

## Context

A security review (HIGH) found that the agent Git tool could make the harness run a program the
agent chose on the host, outside the sandbox. `commitPaths` (ADR 0061) and every `gitTool`
subcommand ran Git on the host with the run worktree as the working directory, so Git found the
repository through the worktree's `.git` gitfile. The sandbox makes the whole worktree writable,
gitfile included. An agent could, through a sandboxed `run`:

1. build a Git directory inside the worktree (a bare clone made non-bare, with an index) and
   point `<worktree>/.git` at it (`gitdir: ./evil`);
2. give it `info/attributes` `* filter=x` and `filter.x.clean = <payload>` in its `config`;
3. edit a tracked file and call the agent `git commit`.

`commitPaths` then ran `git diff` on the host before policy, which ran the clean filter: the
payload ran unsandboxed, with network access and the real home, in every mode above `plan` and
before any approval. `git add`, `status` and `diff` ran the same filter, and `git commit` without
`-m` ran an agent-set `core.editor`. The failing-first test reproduced all of these on Git for
Windows 2.49 with a marker-writing payload.

While fixing it we found a second path that pinning alone does not close: when the index holds a
submodule (gitlink) whose worktree path contains a repository, `status`, `diff`, `add -u`/`-A`,
`commit -a` and an editor commit check it by running Git inside that nested repository, which
reads its own configuration. An agent can build that repository and add the gitlink with
`add -A`, which runs nothing in it. The next agent Git call then ran the nested repository's
filter on the host. This was reproduced too.

## Decision

**1. Pin the repository.** Every host-side agent Git call (`commitPaths`, `gitTool` and the
revision checks it makes) passes `--git-dir=<recorded>` and `--work-tree=<worktree>`, so Git
never discovers a repository from the worktree. The Git directory is the one the harness
recorded in `run_start.workspaceIdentity` right after creating the worktree, before any agent
action (on resume, the recorded value is reused). `run` threads it to the tools as
`ToolOptions.gitDir`. Before each agent Git call, `agentGitDir` checks the worktree's `.git`:
it must be a regular file of at most 4 KiB whose `gitdir:` resolves to the recorded directory
(or that directory itself). A gitfile naming anything else, a symlink, a directory or a missing
`.git` is refused with `TUIG_E_WORKSPACE` (no new error code: it is the same "workspace Git
identity changed" class `verifyWorkspace` already reports) and recorded as `policy_denied`
(`tool: git`, `rule: git-identity`, with the code and the fix). Without a recorded directory
(direct tool use on a plain repository, as in tests) only a real `.git` directory is used; a
gitfile is never trusted.

**2. Neutralise program-running configuration.** The agent Git environment stays built from
scratch (only `PATH` and the locale are inherited, so no `GIT_*` variable from the harness
reaches it) with a throwaway `HOME` and no system configuration, and adds
`GIT_ATTR_NOSYSTEM=1`, `GIT_EDITOR=false`, `GIT_SEQUENCE_EDITOR=false` and
`GIT_NO_LAZY_FETCH=1`. Every call adds `--no-pager` and forces `core.attributesFile=/dev/null`,
`core.editor=false`, `sequence.editor=false`, `core.pager=cat`, `gc.auto=0`,
`maintenance.auto=false`, `protocol.allow=never`, `status.submoduleSummary=false` and no
signing, on top of the existing `core.hooksPath`, `core.fsmonitor`, `--no-ext-diff`,
`--no-textconv` and `--no-verify`.

Filters: commands for filter drivers live only in configuration, while the attribute that
selects a driver can come from in-tree `.gitattributes`, `info/attributes` or an attributes
file. So before each call the harness lists every `filter.<driver>.*` key in the effective
configuration (`git config --get-regexp`, with the same pinned Git directory and environment as
the call itself) and switches each driver off with empty `clean`, `smudge` and `process`
commands and `required=false`, which Git treats as no filter. A driver name containing `=`
(which `-c` cannot express) is refused. This works whatever assigns the driver, needs no
particular Git version, and keeps the call's other attributes (line endings, encodings).
Alternatives considered: `--attr-source`/`GIT_ATTR_SOURCE` (Git 2.40 and later; ignores in-tree
attributes but not `info/attributes`, and changes line-ending handling) and refusing calls when
any attribute names a filter (needs every attribute source parsed, including `info/attributes`).

Submodules: before each call the harness reads the index (`ls-files --stage`) and refuses the
call when a gitlink's worktree path contains `.git`. A run worktree never initialises
submodules, so such a repository was made during the run. Untracked nested repositories are not
entered by Git and stay allowed. Configuration alone cannot stop the nested call: `.gitmodules`
can override `diff.ignoreSubmodules`, and `add` and `commit` take no `--ignore-submodules`.

The real Git directory and its common directory are not writable from the sandbox: the sandbox
binds only the worktree, the tool's temporary home and host-pinned outputs as writable, and the
worktree's Git directory lives in the main repository's `.git/worktrees/<id>`, outside the
worktree, under the read-only root (or a hidden home or `/mnt`). The sandbox test checks that a
confined write to either fails. Their configuration is the human's; filters there are switched
off too.

**3. Close the sandbox write path.** `runProcess` marks the worktree's `.git` read-only inside
the sandbox when it is a regular file (a gitfile): bubblewrap re-binds it with `--ro-bind` after
the writable binds, so writing, renaming over or unlinking it fails; the Seatbelt profile adds
`(deny file-write* (literal "<worktree>/.git"))` after the write allowance. A `.git` directory
(a plain repository) keeps its old behaviour. Everything else in the worktree stays writable.

## Consequences

- An agent can no longer make host-side agent Git run a program from configuration it wrote.
  The tampered gitfile is refused and recorded, and the run's final `verifyWorkspace` fails it
  with `TUIG_E_WORKSPACE` as before.
- Agent `git add` and `commit` never run filters, including a human-configured one in the real
  repository configuration (for example Git LFS in `.git/config`): such a file is staged as
  written. The harness's own snapshots and checkpoints are unchanged.
- An agent call is refused while a submodule entry has a repository at its path; removing either
  lets it proceed.
- A commit without `-m` fails at once (`core.editor=false`), as it could only hang or fail
  before.
- Each agent Git call runs two more short Git commands (configuration and index listing).
- Residual: on macOS, Seatbelt denies by path, so a hard link to the gitfile could still change
  its content; pinning (item 1) makes that harmless to agent Git, and the gitfile check refuses
  it. Harness-internal Git calls on the worktree (snapshots, checkpoints, cleanup, the secret
  gate and protected-test checks) still find the repository through the gitfile; with item 3 a
  sandboxed agent cannot change it, and without a sandbox `run` is not confined anyway.
- Tests: `test/git-host-exec.test.mjs`. The agent-built Git directory (filter and editor), a
  filter in an agent-writable `.git` directory, a filter in the real configuration with a
  worktree `.gitattributes`, and a nested-repository submodule each ran their payload on the
  host before the change and run nothing after; a tampered gitfile is refused with
  `TUIG_E_WORKSPACE` and recorded; the bubblewrap argv and Seatbelt profile keep the gitfile
  read-only; and (with a real sandbox, mandatory under `TUIG_REQUIRE_SANDBOX=1`) a confined
  `run` cannot rewrite, replace or remove the gitfile or write the real Git directory.
