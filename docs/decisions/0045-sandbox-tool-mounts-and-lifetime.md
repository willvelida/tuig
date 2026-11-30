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

## Review round 1 hardening (2026-11-30)

Only an exact PATH directory named `bin` can widen to its independently checked
parent. In particular pnpm's `.local/share/pnpm` stays exact; fnm's
`.local/state/fnm_multishells/<id>/bin` can expose only that session prefix.
The `.local/share`, `.local/state` and macOS `Library` data bases are sensitive,
along with the earlier XDG bases. A runtime executable outside `bin` exposes
only its exact file after checking its containing directory; it cannot expose
adjacent personal files. A runtime in an unsafe home/profile/data base is refused.

Read-only mounts do not prevent Unix socket connections. Linux overlays all
of `/run` (including `/run/user`, D-Bus, systemd user manager, Wayland, Pulse,
PipeWire, Docker and rootful Podman endpoints), `/var/run` and `/var/tmp` with
private tmpfs. `/tmp` already has private tmpfs (X11 and temporary ssh/gpg-agent
sockets); home and mounted drives already hide user agents, rootless container
state and `/mnt/wslg`. The network namespace isolates abstract Unix sockets.
Reject socket-bearing tool-prefix candidates. Remove the visible-check runner's
old unchecked `/var/tmp` PATH exception: all such tools now use the same checked
prefix discovery, so a PATH directory containing a socket cannot reopen it.
No tool needs these host IPC services. Do not place host service sockets in the
worktree. Round 2 additionally masks absolute bound filesystem socket paths
listed by the host's
`/proc/net/unix` with read-only `/dev/null` binds after all other mounts, including
administrator endpoints under `/nix` or `/var/snap`. Already hidden sockets need
no extra bind. The table is bounded to 4 MiB and unavailable/oversized tables
fail closed. Relative socket names cannot be resolved from this table alone:
their bind-time directory is not recorded. Those endpoints and newly bound
sockets at previously absent paths remain residual risks of the host-root view,
which is not a
filesystem allow-list. Never expose host IPC through the worktree.

Filter host IPC environment names even when explicitly listed in `passEnv`,
including ssh/gpg agents, D-Bus, XDG runtime, display/Wayland, audio and container
endpoints. Also refuse runtime socket path/URI values and values naming existing
sockets. The runner passes filtered tool variables directly as the sandbox
process's environment, never in argv or files (explicitly permitted variables
can contain credentials). A sibling host watchdog starts with only fixed system
PATH and receives only PID and kernel birth identity in argv. The runner signals
that watchdog alongside the tool group so it can kill a detached monitor
directly; the watchdog also detects harness reparenting.
The watchdog has its own session so killing the harness's whole process group
cannot also remove this cleanup defense. Explicitly allowed
ordinary tool variables reach only the confined command. No shell expands
environment values or command arguments.
On macOS the existing `(deny network*)` remains the Unix/network connection
restriction and the same environment filtering applies. Unix socket enforcement
has not been verified on macOS here; treat host Unix IPC outside the worktree
as a residual risk until a macOS socket acceptance run confirms Seatbelt's
version-specific behavior. No blanket IPC exception is added.

The watcher now reads its supervisor's kernel PPid and compares it with the
original harness PID. Linux reparents children when a harness exits, even if
the harness is an unreaped zombie; `kill -0` cannot establish this relationship
and could also mistake a recycled PID for the harness. A missing PPid or failed
wait fails closed. Require executable `/bin/sleep` before launching any child;
the detection probe fails with the supervisor's clear prerequisite error when
it is missing, and a later failed sleep breaks the watch and kills the child.
Doctor reports the fixed helper prerequisite explicitly. The watchdog pins the
monitor's `/proc/<pid>/stat` start time before accepting it as a kill target,
so a reused monitor PID is not killed. For Linux sandbox commands the runner
signals the monitor and watchdog directly, leaving session creation to bwrap;
it does not make the monitor a group leader before launch. This also avoids
`setsid` forking a second monitor behind the watchdog. Unsandboxed commands
retain their original detached process-group cleanup.

`--as-pid-1` runs the tool as init of its private PID namespace, rather than
inserting bwrap's init/reaper. Linux gives PID 1 special default-signal behavior:
programs should install handlers for graceful TERM/INT and reap children they
create, since ordinary tools may not reap orphaned descendants. Unreaped zombies
exist only for that command's bounded namespace lifetime. The supervisor now
kills namespace init directly with SIGKILL, then the outer bwrap monitor;
namespace teardown kills all remaining processes, including separate sessions,
without relying on init's default signal handling. This choice prioritizes
bounded teardown; it does not
promise conventional graceful init/reaper behavior inside the namespace.

## Review round 2 repairs (2026-12-01)

Trusted setup alone exposes the canonical existing directory named by
`TUIG_NPM_CACHE_SEED`, and only when the trusted policy explicitly includes
that name in `passEnv`. This harness-owned rule needs no agent-editable field.
Apply the same safeToolTree home/XDG/credential/socket checks and mount-root
refusals, reject hidden roots themselves and writable-path overlaps, and bind
only that directory read-only. Missing or unsafe configured seeds fail closed.
The documented seed under `/var/tmp` therefore works verbatim without adding
anything to PATH. Agent tools and checks never enable this exception; checks
explicitly disable it. `/var/tmp` remains hidden otherwise. This supersedes any
earlier claim that setup could read arbitrary host `/var/tmp` paths.

The oracle-source regression asserts the production argv contains its explicit
mask independently of default hidden trees. The existing mutation probe now
detects removing that mask even for a source under `/var/tmp`. A watchdog-only
zombie test uses a plain sleep process without PDEATHSIG. Watchdog monitor
liveness also rejects zombie/dead procfs states: an outer namespace init
may leave a killed orphan unreaped, and the watchdog must still exit promptly.
Production bwrap PID signals stop after Node reaps the monitor; process-group cleanup remains for
unsandboxed commands. The exported exec-mode supervisor helper is test-only;
production always launches the sibling watchdog.

## Additional owner-approved timing repairs (2026-11-30)

The owner subsequently approved the two remaining existing timing flakes.
Replace the controller cancellation test's unconditional 400 ms abort with a
20 ms poll for its recorded `tool_intent`, then abort once tool execution has
begun. This preserves the CANCELLED/tool-call/no-orphan assertions while
removing dependence on Git/checkpoint setup completing inside 400 ms. The
earlier direct-tool 300 ms cancellation remains unchanged. Widen the escaped
process-group elapsed ceiling from 3000 to 15000 ms; retain its 300 ms execution
timeout, 300 ms TERM grace, timeout result assertion and explicit stray-process
cleanup. Neither change alters a production deadline or cancellation behavior.

## Earlier root-cause evidence and limits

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

### Bubblewrap monitor lifetime repair (2026-12-01)

Killing the outer monitor does not itself destroy the PID namespace. The earlier
implementation depended on bwrap's parent-death signal reaching namespace init;
CI with Ubuntu bubblewrap 0.11.1-1ubuntu0.3 demonstrated surviving init and
`setsid` descendants. The same ARM64 package passes the three reported tests
on aarch64 WSL kernel 5.15.167.4, which has no AppArmor user-namespace sysctl;
the reported CI uses ubuntu-latest and disables that sysctl. CI's exact kernel
and architecture were not supplied. A version-specific bwrap change has therefore
not been established.

Use bwrap's existing `--info-fd` protocol to obtain namespace init's host PID.
The runner passes a dedicated host-only pipe directly to the sibling watchdog,
then closes its own duplicate before yielding. The tool environment is still
absent from watchdog argv/environment, and bwrap closes its info FD before
executing the tool. Capture init's procfs start time and reject exited/reused
identities just as for the monitor. On timeout, cancellation, monitor exit or
harness death, SIGKILL init before killing the monitor. Linux then tears down
the complete namespace independently of process groups and PDEATHSIG propagation.
Read stat's final line before stripping its final command-name delimiter:
namespace init can change its own comm to include newlines and fake stat fields.
The pipe remains readable by the watchdog after abrupt harness death, and an
already-exited monitor does not prevent consuming its init report. macOS keeps
its existing seatbelt/group cleanup path.

The watchdog drains the complete info stream through EOF before closing its
read end: closing immediately after `child-pid` can SIGPIPE bwrap while it
finishes the namespace JSON, before it releases the command. Before accepting
init's PID/start-time identity, require its procfs parent to be the still-live,
start-time-pinned monitor. A real-bwrap relay regression pauses after
`child-pid` and requires the JSON tail to be forwarded before command completion.
The fake-monitor supervisor tests are Linux-only; macOS must not enter this
procfs-dependent path.

An additive real-bwrap regression removes `--die-with-parent` in a trusted test
wrapper, retains all namespaces and `setsid`, and checks timeout, abrupt
harness-death cleanup and cancellation of an init whose comm contains a
newline/fake zombie state. Cancellation waits for readiness rather than assuming
Node starts within a short fixed deadline under nested sandbox load.
This deliberately breaks the former lifetime assumption
without claiming to reproduce CI's kernel-specific trigger. Existing sandbox
and process-isolation assertions remain intact.

New owner-PATH unit coverage must reject drive/profile/XDG bases while preserving
the nvm runtime prefix. Real sandbox canaries under a PATH directory's .local-like
parent and a fake Windows profile must remain unreadable. Credential/home-bearing prefixes and doctor's
path-free warning have additive tests. The existing main sandbox assertions are
unchanged. Record Windows checks, baseline regression failures, six required
interactive-like WSL suites, mutation/safety checks and two confined self-host
check timings in the worker's verification report; failures remain explicit.

Changes include the owner-approved sandbox implementation, the named subprocess
timing tolerances, additive sandbox regressions, doctor/docs, trusted setup and
check phase wiring, and the Stage 3 oracle-mask regression.
Frozen fixtures/B0 evidence, budgets, adapters, policy/trust/workspace/redaction,
CI and ADRs 0001-0044 remain untouched except ADR 0042's dated correction note.
