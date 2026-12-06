# Host-side agent Git: a pinned Git directory, neutralised programs and a read-only gitfile

- Status: Proposed (Step 5.1 attempts 2 to 5; security fixes, full scope approved by the owner
  on 2026-12-04 and 2026-12-05; the `src/sandbox/**` changes are flagged for security review)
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

A second review (attempt 3) found two more paths, both through the harness's own Git calls on the
worktree, which the first fix left discovering the repository through the gitfile:

- (HIGH, reproduced on Git for Windows 2.49) The submodule check looked only at the index and
  only at the moment of an agent call, and only if the nested `.git` existed then. An agent could
  stage a nested repository as a submodule (`add`), hide its `.git` (`mv sub/.git sub/.gitx`),
  `commit` (the check passed), and put the `.git` back. From then on every harness snapshot
  (`read-tree HEAD` plus `add --all` on a private index, behind checkpoints, approval-prompt diff
  stats, `diff.patch`, cleanup, the secret gate and the protected-test checks) compared that
  submodule with the worktree, for which Git runs `git status` inside the nested repository, under
  its own configuration. Its filter ran on the host at the next turn's checkpoint.
  `diff.ignoreSubmodules=all` does not change this: `add` does not read it, and takes no
  `--ignore-submodules`.
- (HIGH, macOS, not reproduced here) Seatbelt denies writes by path. `ln .git g` then rewriting
  `g` changes the gitfile through a second name. Agent Git refused the result, but the next
  checkpoint (with no identity check before it) found the repository through the rewritten
  gitfile and ran the agent-built Git directory's filter on the host. Linux is unaffected
  (`link()` across the read-only bind fails with `EXDEV`).

The failing-first tests reproduced both on Git for Windows 2.49: the reported submodule sequence
through a whole run (the nested filter ran on the host after the restore), each harness call with
a submodule in HEAD (checkpoint, diff stat, `diff.patch`, protected-test check, secret gate,
restore, cleanup) and each with a rewritten gitfile (every one of them ran the filter).

## Decision

**1. Pin the repository.** Every host-side Git call on a run worktree passes
`--git-dir=<recorded>` and `--work-tree=<worktree>`, so Git never discovers a repository from the
worktree. That covers the agent's (`commitPaths`, `gitTool` and the revision checks it makes) and,
since attempt 3, the harness's own (item 4). The Git directory is the one the harness recorded in
`run_start.workspaceIdentity` right after creating the worktree, before any agent action (on
resume, the recorded value is reused). `run` threads it to the tools as `ToolOptions.gitDir` and
keeps it on the `Workspace` (`gitDir`). Before each call, `trustedGitDir` (`agentGitDir` for the
agent tool) checks the worktree's `.git`: it must be a regular file of at most 4 KiB, with no
other hard link (`nlink` 1, on every platform), whose `gitdir:` resolves to the recorded directory
(or that directory itself). A gitfile naming anything else or linked under a second name, a
symlink, a directory or a missing `.git` is refused with `TUIG_E_WORKSPACE` (no new error code:
it is the same "workspace Git identity changed" class `verifyWorkspace` already reports). An agent
call is recorded as `policy_denied` (`tool: git`, `rule: git-identity`, with the code and the
fix); a refused checkpoint as `policy_denied` (`tool: workspace_integrity`), and the run stops in
`ERROR` with that error. Without a recorded directory (direct use on a plain repository, as in
tests) only a real `.git` directory is used; a gitfile is never trusted.

**2. Neutralise program-running configuration.** The agent Git environment stays built from
scratch (only `PATH` and the locale are inherited, so no `GIT_*` variable from the harness
reaches it) with a throwaway `HOME` and no system configuration, and adds
`GIT_ATTR_NOSYSTEM=1`, `GIT_EDITOR=false`, `GIT_SEQUENCE_EDITOR=false` and
`GIT_NO_LAZY_FETCH=1`. Every pinned call (agent and harness) adds `--no-pager` and forces
`core.attributesFile=/dev/null`, `core.editor=false`, `sequence.editor=false`, `core.pager=cat`,
`gc.auto=0`, `maintenance.auto=false`, `protocol.allow=never`, `status.submoduleSummary=false`,
`submodule.recurse=false` and `diff.submodule=short` (the `diff` format that runs Git inside a
submodule is never used), on top of the existing `core.hooksPath`, `core.fsmonitor`,
`--no-ext-diff`, `--no-textconv` and (agent) `--no-verify`. Agent calls also turn signing off.

Filters: commands for filter drivers live only in configuration, while the attribute that
selects a driver can come from in-tree `.gitattributes`, `info/attributes` or an attributes
file. So before each call (once per harness operation) the harness lists every
`filter.<driver>.*` key in the effective configuration (`git config --get-regexp`, with the same
pinned Git directory and environment as the call itself) and switches each driver off with empty
`clean`, `smudge` and `process` commands and `required=false`, which Git treats as no filter. A
driver name containing `=` (which `-c` cannot express) is refused. This works whatever assigns the
driver, needs no particular Git version, and keeps the call's other attributes (line endings,
encodings). Alternatives considered: `--attr-source`/`GIT_ATTR_SOURCE` (Git 2.40 and later;
ignores in-tree attributes but not `info/attributes`, and changes line-ending handling) and
refusing calls when any attribute names a filter (needs every attribute source parsed, including
`info/attributes`).

Submodules (agent Git): before each call the harness reads the index (`ls-files --stage`) and, if
it has none, the HEAD tree (`ls-tree -r`), and refuses the call while either holds a submodule
(gitlink) entry, whether or not a repository is at its path at that moment. The attempt 2 check
(refuse only while the nested `.git` existed) let the entry be committed with the `.git` hidden.
Configuration alone cannot stop the nested call: `.gitmodules` can override
`diff.ignoreSubmodules`, and `add` and `commit` take no `--ignore-submodules`.

Adding an untracked nested repository records a gitlink from its HEAD and runs nothing in it, but
every later agent call would then be refused for the rest of the run, since no agent Git verb can
unstage the entry. So since attempt 4 (owner decision of 2026-12-04, option A) an agent `git add`
that would create a submodule entry is refused before Git runs, with `TUIG_E_WORKSPACE` and a fix
that says to remove or rename the nested repository's `.git` or leave its directory out of the
add; through `executeTool` it is recorded as `policy_denied` (`tool: git`,
`rule: git-nested-repository`, with the code and the fix). The check makes two read-only listings
with the same pinned, neutralised Git as the call:

- `ls-files --others --exclude-standard -z` with the add's own pathspec (skipped for `-u`, which
  adds nothing untracked). Git walks untracked directories exactly as `add` does, honouring ignore
  rules, and stops at a nested repository at any depth, which it lists as `dir/`; any such entry
  refuses the add. Git only reads that repository's `.git` to recognise it and runs nothing in it.
  The listing costs no more than the add's own directory walk.
- `ls-files --modified -z` over the whole index: a tracked file replaced by a directory holding a
  `.git` (checked with `lstat`) would be staged as a gitlink by `add -u`, `add -A` or a pathspec
  naming it. This listing is not narrowed to the pathspec, because `add b/` stages tracked file
  `b` as a gitlink while `ls-files -- b/` does not match `b`; such a directory refuses any add.

A plain `add` without a pathspec or `-A`/`-u` adds nothing and is not checked. A listing that
fails (a pathspec outside the repository, which the add rejects the same way) is returned as the
call's result and the add is not run. An ignored nested
repository is not listed and the add behaves as before (Git itself refuses to add an ignored path
named explicitly). The index and HEAD refusals above stay: they cover a gitlink staged outside the
agent tool, and a nested repository created between the check and the add.

The same tracked-path check applies to agent `git commit` (owner decision of 2026-12-04):
`commit -a`/`--all` and `commit <pathspec>` stage the worktree state of tracked paths, so a
tracked file replaced by a directory holding a `.git` would be staged and committed as a gitlink.
Such a commit runs the `ls-files --modified -z` listing above (again over the whole index, not
narrowed to the pathspec) and is refused before Git runs, with the same `TUIG_E_WORKSPACE`, fix
and `policy_denied` record (`rule: git-nested-repository`). A commit never adds an untracked
path, so the untracked listing is skipped; a plain `commit` commits only the index, where the
index refusal already applies, and is not checked.

The real Git directory and its common directory are not writable from the sandbox by path: the
sandbox binds only the worktree, the tool's temporary home and host-pinned outputs as writable,
and the worktree's Git directory lives in the main repository's `.git/worktrees/<id>`, outside
the worktree, under the read-only root (or a hidden home or `/mnt`). The sandbox test checks that
a confined write to either fails. Their configuration is the human's; filters there are switched
off too. Correction (attempt 5): on macOS, a path deny alone did not make them unwritable. A run
worktree lives inside the main checkout (`<root>/.tuig/temp/worktrees/<id>`), on the same volume
as `<root>/.git/config`, `<root>/.git/worktrees/<id>/*` and the human's tracked files, and Seatbelt's
`file-link` is not part of `file-write*`; a confined command could hard-link any of them into the
worktree and write it through the new name (for example a `core.fsmonitor` command that the
human's next plain `git status` would run). Item 3 now confines hard links. On Linux,
`link()` across bubblewrap's binds fails with `EXDEV`, so the claim held there.

**3. Close the sandbox write path.** `runProcess` marks the worktree's `.git` read-only inside
the sandbox when it is a regular file (a gitfile): bubblewrap re-binds it with `--ro-bind` after
the writable binds, so writing, renaming over or unlinking it fails (and `link()` across the bind
fails with `EXDEV`); the Seatbelt profile adds `(deny file-write* (literal "<worktree>/.git"))`
and, since attempt 3, `(deny file-link (literal "<worktree>/.git"))` after the write allowance,
so a hard link cannot give the gitfile a second, writable name. A `.git` directory (a plain
repository) keeps its old behaviour. Everything else in the worktree stays writable.

Since attempt 5 (security review round 3, owner decision of 2026-12-04), every Seatbelt profile
built from `sandboxSpec` (`confineHardLinks`) also denies hard links. Attempt 6 (security review
round 4, owner decision of 2026-12-04, "fix all") makes that deny unconditional: attempt 5 allowed
`file-link` again inside the writable roots, which was safe only if Seatbelt matched `file-link`
against the existing file. The rules, in order:

```
(deny file-write*)
(allow file-write* <writable roots> <devices>)
(deny file-link)
(deny file-write* (literal "<worktree>/.git"))
(deny file-link (literal "<worktree>/.git"))
```

There is no `allow file-link` rule anywhere in the profile, so no hard link can be created by a
confined command, whatever its source or destination. Which path a `file-link` filter is matched
against is not documented by Apple; the XNU MAC hook (`mac_vnode_check_link`) receives both the
existing file and the new name's directory and component, and public profiles do not settle it.
An unfiltered deny is correct under either reading, so the question no longer matters. The
gitfile literal deny is now redundant with the global deny; it stays as an explicit statement
that the gitfile never gets a second name (and for the attempt 3 profile test). The spec flag
rather than an unconditional rule keeps that attempt 3 test (no `file-link` rule for a bare spec)
unchanged; every spec the harness builds sets it. bubblewrap needs no rule and gets none:
`link()` across its binds fails with `EXDEV`, and links inside one writable bind still work.

**4. Pin the harness's own worktree Git (attempt 3).** `harnessGit` (in
`src/engine/worktree-git.ts`, shared with the agent tool's `pinnedGit`) checks the gitfile as in
item 1, then runs Git pinned and neutralised as in item 2, with the harness's environment minus
the variables that relocate Git (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`,
object-directory variables, `GIT_NAMESPACE`, `GIT_EXTERNAL_DIFF`, `GIT_DIFF_OPTS`) and with
`GIT_ATTR_NOSYSTEM=1`, `GIT_EDITOR=false`, `GIT_SEQUENCE_EDITOR=false`, `GIT_PAGER=cat`,
`GIT_NO_LAZY_FETCH=1` and `GIT_TERMINAL_PROMPT=0`. The human's global and system configuration
(identity, line endings, signing of checkpoint commits) still apply, as before. Pinned sites:
`snapshotTree`, `checkpoint`, `diffPatch`, `diffStat`, `cleanupWorkspace` (except
`worktree remove --force`, which runs in the main checkout and with `--force` runs no status in
the worktree), `restoreCheckpoint` and `openWorkspace` in `workspace.ts`; `workspaceIdentity` and
`verifyWorkspace`; `protectionState`, `changedTests` and the ignored-test listing; and every Git
call of the secret gate, which now lets the `TUIG_E_WORKSPACE` refusal through instead of
reporting a scanner failure. The hidden-oracle snapshot copies files and runs no Git. Calls on the
main checkout (`mainStatus`, `createWorkspace`, trust and receipts identity, task and oracle
loading) are unchanged: that repository is the human's.

A worktree opened without a recorded directory (cleaning up a run that failed in setup, before
`run_start` recorded one; reading the worktree contract for `answer` on an old record) uses the
directory the main repository registered for it: the entry of `<common>/worktrees/` whose
`gitdir` file points back at `<worktree>/.git`. It is read from the main repository's Git
directory, never from the worktree, and the gitfile must still name it. `createWorkspace` takes
the directory the same way, so the recorded value never comes from the gitfile either.

**5. Submodules in harness snapshots: keep, never enter (attempt 3).** Neither refuse nor strip.
`stageWorktree` (behind every snapshot, including the secret gate's) reads the starting tree into
the private index, lists its gitlinks, and excludes their paths from `add --all` (a NUL-separated
pathspec file with `:(exclude,literal)<path>` entries), so each keeps the commit the tree records
and Git never compares it with the worktree. Refusing would stop every run in a repository whose
base has submodules (a run worktree never initialises them), and stripping would record a
spurious submodule deletion in every checkpoint, `diff.patch` and the final cleanup commit for
such a repository. Files the agent writes under such a path are not snapshotted, as before (Git
never added content inside a submodule path). A nested repository that is not in the starting
tree is still recorded as a new gitlink from its HEAD, as before; that reads its references and
runs nothing in it. Normal repositories (no gitlinks) take exactly the old `add --all -- .`.

## Consequences

- An agent can no longer make host-side Git, the agent's or the harness's, run a program from
  configuration it wrote or from a nested repository. A tampered or hard-linked gitfile is
  refused with `TUIG_E_WORKSPACE` at the next Git call on the worktree, agent or harness, and
  recorded.
- Pinned Git (agent and harness) never runs filters, including a human-configured one (for
  example Git LFS): such a file is snapshotted and staged as written. For repositories without
  filter drivers, checkpoint trees, refs, diffs and secret-gate results are unchanged; for one
  that uses a filter (LFS), checkpoints, `diff.patch` and the cleanup commit now hold the raw
  file content instead of the filtered form.
- Agent Git is refused in any run whose base commit has submodules; the harness still
  checkpoints such runs. An agent `add` or `commit` that would stage a nested repository is
  refused, so the agent can no longer lock itself out by staging one.
- A commit without `-m` fails at once (`core.editor=false`), as it could only hang or fail
  before.
- Each agent Git call runs two to four more short Git commands (configuration, index and, when
  the index has no submodule, HEAD listings); each harness operation on the worktree runs one
  more (configuration) and each snapshot one more (index listing).
- Residual: Seatbelt `file-link` has not been run here (no Mac); the rules of item 3 are checked
  by the profile unit tests on every platform and, behaviourally, only by the macOS CI job
  (`TUIG_REQUIRE_SANDBOX=1`), where an unknown operation would also fail every sandboxed command
  (and the sandbox probe, so the harness fails closed). macOS behaviour stays verified only by CI.
  The `nlink` refusal and pinning remain a second protection for the gitfile: a rewritten gitfile
  is never used, only refused. Between the rewrite and the next Git call nothing runs Git on the
  worktree.
- Under Seatbelt, no confined command can create a hard link, including between two files inside
  the worktree or inside the temporary home: `link()` fails with `EPERM`. On Linux nothing
  changes (no rule; links inside one writable bind work, links across binds fail with `EXDEV`
  as before). Expected effect on normal tool use on macOS, from the tools' sources (not observed
  on a Mac here): Git's `finalize_object_file` falls back to `rename()` when `link()` fails, so
  object writes in a repository inside the writable roots work (the run worktree's own Git
  directory is outside them and was never writable from the sandbox), and a local `clone` falls
  back to copying unless `--local` is given; npm's cache and installs move files with `rename()`
  and copy on failure (`@npmcli/fs` `moveFile`), with no `link()`; pip, `python -m venv` (copies
  or symlinks) and pytest's cache contain no `os.link` call (checked in Python 3.13's `venv`,
  its bundled pip and pytest). Tools that do hard-link (`ln`, `cp -l`, `rsync --link-dest`,
  pnpm's store, `uv` in hard-link mode, a tarball with hard-link entries) fail or fall back to
  copying where they implement a fallback.
- Defence in depth: every pinned Git call, harness and agent, goes through `runGit`, which already
  forces `core.fsmonitor=false` and `core.hooksPath=/dev/null` on the command line and through
  `GIT_CONFIG_COUNT` variables, so `NEUTRAL_CONFIG` is unchanged. A `core.fsmonitor` command or
  hooks planted in the common directory's `config` (`<root>/.git/config`) never run from them
  (`test/git-common-config-programs.test.mjs`); they still would from the human's own plain Git,
  which is why that file must stay unwritable.
- Follow-up (not done): run worktrees still live inside the main checkout. Moving them to a
  directory outside it (or on another volume) would remove the shared-volume premise entirely;
  that is a larger change to `createWorkspace` and the run layout.
- Residual: a gitfile replaced and restored between two harness calls is not detected; nothing
  reads it in between, so nothing is run from it.
- Each agent `add` with a pathspec, `-A` or `-u` runs one or two more listings (untracked paths
  in its pathspec, modified tracked paths), and each `commit` with `-a` or a pathspec one
  (modified tracked paths).
- A tracked file replaced by a nested repository refuses every agent `add`, and every `commit`
  with `-a` or a pathspec, until the nested `.git` is removed or renamed or the file is restored,
  even when the pathspec names other paths.
- Tests: `test/git-host-exec.test.mjs` (attempt 2) and `test/git-harness-pinning.test.mjs`
  (attempt 3). Attempt 2: the agent-built Git directory (filter and editor), a filter in an
  agent-writable `.git` directory, a filter in the real configuration with a worktree
  `.gitattributes`, and a nested-repository submodule each ran their payload on the host before
  the change and run nothing after; a tampered gitfile is refused with `TUIG_E_WORKSPACE` and
  recorded; the bubblewrap argv and Seatbelt profile keep the gitfile read-only; and (with a real
  sandbox, mandatory under `TUIG_REQUIRE_SANDBOX=1`) a confined `run` cannot rewrite, replace or
  remove the gitfile or write the real Git directory. Attempt 3, each failing before the change:
  the reported hide-commit-restore sequence through a whole run; every harness call with a
  submodule in HEAD and a nested repository with a filter at its path (no Git inside it, the
  entry kept); every harness call with a rewritten gitfile (refused, nothing run), in a direct
  call and between two turns of a run; a gitfile with a second hard link refused by agent and
  harness Git (skipped where hard links are unsupported); and the Seatbelt `file-link` deny.
  Attempt 4, in `test/git-host-exec.test.mjs`, each staging a gitlink before the change: an agent
  `add` of a nested repository by plain pathspec (`sub`, `sub/`), by `-A` and `--all -- .`, and
  of one two directories deep (`outer`, `-A outer`), and (`-u`, `b.txt/`) of a tracked file
  replaced by a nested repository; each is now refused with no gitlink staged, while adding
  ordinary files beside them and `-A` with a nested repository under an ignored directory work as
  before, and the refusal is recorded; and an agent `commit` (`-a -m x`, `--all -m x`,
  `--message=x -a`, `-m x b.txt`, `-m x -- b.txt`) of a tracked file replaced by a nested
  repository, now refused with no gitlink in the index or HEAD, the same commit working once the
  file is back, and the refusal recorded. The attempt 2 assertion that an agent `add -A` of a nested
  repository succeeds now expects the refusal (owner-approved); that test stages its gitlink with
  the test's own Git to keep checking the index refusals. In `test/git-harness-pinning.test.mjs`
  the hide-commit-restore run now stages the nested repository through an allow-listed `run` call
  (`git add sub`, as an agent still could) instead of the agent `git add`, which is now refused;
  its assertions are unchanged (owner-approved).
  Attempt 5, in `test/sandbox-hard-links.test.mjs`: the profile order and that `sandboxSpec`
  sets `confineHardLinks`, on every platform; and, with a real sandbox (macOS mandatory under
  `TUIG_REQUIRE_SANDBOX=1`; a Linux twin under bubblewrap), that `ln` of `<root>/.git/config`
  (absolute and as `../../../../.git/config`), a tracked file, `.git/worktrees/<id>/HEAD` and the
  gitfile into the worktree fails, that writing through such a link is impossible and the files
  are unchanged. Attempt 6 changed its assertions (owner-approved): the profile test now expects
  the global `file-link` deny before the gitfile deny and no `allow file-link` at all (it
  expected a scoped allowance between them); the spec test expects no `allow file-link` (it
  expected one after the deny); and links between two files inside the worktree and inside the
  temporary home are expected to fail on macOS, with nothing written through them, while still
  working on Linux (before, they were expected to work on both). On macOS this is verified only
  by CI. Also attempt 6, `test/git-common-config-programs.test.mjs`: with a `core.fsmonitor`
  command, `core.hooksPath` and default hooks planted in `<root>/.git/config` and `.git/hooks`,
  plain Git in the worktree runs them (control), while `snapshotTree`, `checkpoint`, `diffStat`,
  `diffPatch`, `verifyWorkspace` and agent `status`, `diff`, `add` and `commit` run none; with
  the `runGit` overrides removed from the built code, both pinned tests fail.
