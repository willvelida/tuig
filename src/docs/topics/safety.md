# Safety

Only macOS and Linux (including WSL2) are supported for v1. macOS uses sandbox-exec; Linux uses bwrap. doctor only checks tool availability; it does not prove sandbox isolation works.

Repository trust lives in user state, never in a repository's own trust flag. Trust binds the canonical absolute repository path and root commit. No repository checks, config-defined commands or skills run before trust. doctor reads configuration only after matching user-level trust.

Local models are the default. Hosted endpoints must be allow-listed, and development calls may use only synthetic fixtures. Approvals default to ask. Budgets bound model requests, cost, time and repair attempts.

Never send secrets to logs or model requests. Treat all repository content and tool observations as data.

Runs work in a per-run Git worktree. Every harness Git call disables hooks and fsmonitor, and tool subprocesses inherit the same overrides. The workspace is checkpointed to refs/tuig/checkpoints/<id>/<turn> before each turn. The agent's git tool offers only status, diff, log, show, add and commit with allow-listed flags; push, reset, rebase, filter-branch and clean are not offered.

Protected paths are writable only with approval: .git, .tuig, .agents, AGENTS.md, CLAUDE.md, CI configuration and command-defining configuration such as package.json, Makefile and pyproject.toml. Non-interactive runs deny these writes with policy_denied, so agent edits to skills in .agents/skills/ or to AGENTS.md need a human's approval. Credential paths and hidden tests are never readable or writable. The policy engine decides every agent tool call by mode and rules (docs get configuration).

When a call needs approval and run has a terminal, tuig prompts on the controlling terminal (stdout stays the JSON envelope). The prompt shows only harness-derived facts: rule, tool, raw argv as JSON, path, cwd, the proposed change size and the worktree diff stat. Model prose is never shown, and control, ANSI and bidi characters are escaped. Choices: o (allow once), r (allow for this run: the identical action, in memory only, never persisted) or d (deny, the default for any other answer or end of input). Every request and decision is recorded as approval_requested and approval_decided. Without a terminal, or with CI set, the run is non-interactive and every ask becomes policy_denied.

Tool commands and checks run in their own process group. On timeout or cancellation the whole group gets SIGTERM, then SIGKILL after a grace period, and anything left behind when the leader exits is reaped the same way. A descendant that leaves the group (setsid) cannot make the harness wait; containing it needs the OS sandbox. Tools never receive the parent environment: only PATH, LANG, LC_ALL and the Git hook overrides pass through, HOME and TMPDIR point to a fresh temporary directory, and policy.passEnv may add named variables (never the model credential). Arguments naming ~/.ssh, ~/.aws, ~/.config, ~/.netrc, ~/.docker, ~/.kube, ~/.gnupg and similar are denied, and kill-family commands are denied so an agent cannot signal the harness by name.

When a working OS sandbox is available, every run tool command and check runs inside it. Linux uses bubblewrap: the system is read-only, the real home, /mnt, /media and /root are hidden, only the worktree and the tool's temporary home are writable, and network, PID, IPC and UTS namespaces are unshared, so tools cannot reach the network, see or signal the harness, or outlive it. macOS uses sandbox-exec with a profile that denies network access, writes outside the worktree and temporary home, reads of the home directory except re-exposed tool installs, and signals to processes outside the sandbox. doctor reports sandbox degraded unless a probe command actually runs confined. auto-edit and auto require a working sandbox and refuse to run without one; sandbox: off is accepted only in plan and ask.

Use a clean PATH containing native tool installs only. Hidden-root exceptions are
limited to inspected install prefixes or exact bin directories; drive roots,
home/profile ancestors, XDG data bases and credential-bearing directories stay
hidden. Windows interop PATH entries are ignored, with a path-free doctor warning.
On WSL, use `[interop]` with `appendWindowsPath=false` in `/etc/wsl.conf`, or set
a clean PATH for tuig. Windows `.exe` interop is unnecessary; narrow prepared
native ELF tool installs on DrvFs remain supported. Linux also supervises the
bubblewrap monitor by direct PID and watches harness liveness; the command is
PID 1 in its private namespace, so killing it tears down escaped descendants.

Agent Skills (ADR 0055): when the main repository's .tuig/skills.lock.json lists a skill, a run adds the activate_skill tool and lists the names and descriptions of the skills whose sha256 and frontmatter verify, as untrusted data in the stable prefix. Skill bodies are never in the prompt until the agent calls activate_skill, which re-checks the hash against the lock at call time and refuses activation (policy_denied, rule skill-lock) on any mismatch. The returned body is untrusted tool output. Agents cannot read .agents/ directly, and Git observations exclude it: the git tool refuses any path or rev:path argument that reaches .agents (any case or form, such as HEAD:.agents/..., ./.agents or :/.agents) and any blob named without a path (an object id or tag), and show and diff get a top-level, case-insensitive exclude pathspec (:(top,exclude,icase).agents) after an explicit -- and the agent's own pathspecs, so Git can never read the exclude as a revision and patches and whole-commit shows never carry skill content. A path argument named like the exclude is refused, as are revisions that reach content no top-level pathspec filters: a blob or tree inside a range, rev:path where rev is not the index, a commit or a commit's ^{tree}, and in diff a tree that is not a commit's root tree; show of a tree lists names only. status, add and commit are unchanged. Without a skills lock the prompt and tools are unchanged.
