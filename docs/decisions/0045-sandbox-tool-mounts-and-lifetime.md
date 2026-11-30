# Conservative sandbox tool mounts and supervised namespace lifetime

- Status: Accepted (owner-approved sandbox/test exception, 2026-11-30)
- Date: 2026-11-30

## Context

An interactive WSL PATH re-exposed /mnt/c and personal AppData/.local trees:
ADR 0034 widened every PATH directory to its parent and checked only a short
list of immediate credential children. The owner also observed a bwrap monitor
reparented to WSL /init with an escaped sleep surviving for eighteen minutes.
The existing timeout test is sensitive to nested-sandbox scheduling load.

## Decision

Keep legitimate native installation resources available, including the existing
main regression's tools/node prefix. Inspect the canonical PATH directory and
its immediate parent, never walk upwards looking for an installation. Require
the PATH entry itself to be an existing directory before considering its parent;
a stale entry or file must not expose an otherwise existing personal directory. Refuse
hidden roots, mount/drive roots, the real home and its ancestors, Linux/macOS
home roots and WSL Windows profile roots, XDG data bases (.local/.config/.cache/
.var), AppData paths, credential path components and candidates containing an
immediate credential/home/profile child, including a differently named child
directory that itself contains credential markers. Inspect at most 4096 entries
across the candidate and its immediate child directories; missing,
unreadable or unresolved symlinks fail closed. If a parent is unsafe, expose
only the exact PATH directory when independently safe. Never expose ~/.local
merely because ~/.local/bin is on PATH. Inspect Node's minimal runtime prefix
separately (the parent of bin, or its exact executable directory).

Linux also reads the kernel mount table (bounded to 1 MiB) so filesystem roots
mounted at unusual depths cannot become install prefixes. Missing or malformed
mount identity disables hidden-root exceptions. Narrow subdirectory binds made
by an outer sandbox remain eligible for the same native-tool/child inspection;
they are not the enclosing filesystem's root. macOS additionally compares the
candidate's filesystem identity with its parent's. Additional host-owned mount
restrictions can only add refused roots, never remove kernel restrictions.

Windows .exe interop is unnecessary for tuig's tools. Ignore /mnt PATH entries
unless the exact directory contains a named native ELF tool (node, rg, bwrap,
bun or gitleaks), with the same parent safety checks. This supports the owner's
prepared .tuig/temp/stage1/node, rg/usr and bwrap/usr installations without
exposing the enclosing Windows profile or drive. It does not trust a path
merely because its string includes .tuig or stage1. No Windows executable or
arbitrary profile directory qualifies. extraReadOnly uses the same checks.

Doctor reports a generic warning and remediation when hidden PATH entries are
ignored, without printing the paths or owner names. Recommend a clean native
PATH or [interop] appendWindowsPath=false in /etc/wsl.conf. No dependency added.

Use a fixed /bin/sh supervisor outside bwrap. All executable paths and tool
arguments remain separate positional argv, never shell-interpolated text.
The supervisor stays in runProcess's original group, traps TERM/INT/HUP/exit,
and kills the spawned bwrap monitor by direct PID. A separate 100 ms liveness
watch kills the monitor if the harness or supervisor disappears. It also reaps
its watcher on exit. Use fixed /bin/sh and /bin/sleep paths outside confinement;
never resolve a host helper through PATH. Retain --die-with-parent and --new-session; add --as-pid-1
to the already unshared PID namespace so the actual command is namespace init
and its death tears down all descendants, including setsid escapees. This also
works in standalone Bun builds without a Node/helper-file runtime dependency.
Do not change production process deadlines or the protected subprocess runner.

Loosen only the named process-group timeout test's elapsed ceiling from 5000
to 15000 ms and its enclosing test deadline from 30000 to 60000 ms. Keep its
300 ms execution timeout, 300 ms TERM grace, status/message assertions and all
no-orphan assertions unchanged. The ceiling includes spawn/sandbox scheduling
and is not a precise process-kill latency benchmark under nested load.

## Root-cause evidence and limits

The original escaped-descendant test passed on fb6e738 under script -qec with
both clean and owner-like Windows-interoperability PATHs. That does not reproduce
the owner's eighteen-minute orphan, and no specific WSL/kernel/thread failure
is established. The original cleanup relied on a group signal reaching the
relevant bwrap monitor and on PDEATHSIG propagating parent death; the observed
reparented monitor shows that lifetime assumption was insufficient there.
The new direct-PID and liveness defenses remove that single dependency rather
than claiming a proven WSL fix. A deterministic fault-injection regression
makes the monitor leave the original group and proves it is directly killed.
A real-sandbox regression kills the harness abruptly with an escaped descendant
running; that is additional coverage, not a claim that the baseline fails it.

## Verification

New owner-PATH unit coverage must reject drive/profile/XDG bases while preserving
the nvm runtime prefix. Real sandbox canaries under a PATH directory's .local-like
parent and a fake Windows profile must remain unreadable. Credential/home-bearing prefixes and doctor's
path-free warning have additive tests. The existing main sandbox assertions are
unchanged. Record Windows checks, baseline regression failures, six required
interactive-like WSL suites, mutation/safety checks and two confined self-host
check timings in the worker's verification report; failures remain explicit.

Only the owner-approved sandbox implementation, the named subprocess test's two
timing tolerances, additive sandbox regressions, doctor/docs and this ADR change.
Frozen fixtures/B0 evidence, budgets, adapters, policy/trust/workspace/redaction,
CI and ADRs 0001-0044 remain untouched.
