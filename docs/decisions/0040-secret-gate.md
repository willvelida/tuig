# External gitleaks gate for the resulting run diff and delivered branch history

- Status: Accepted
- Date: 2026-11-28

## Context

Step 3.4 must prevent a run from succeeding after introducing credentials,
including writes made by subprocesses. Frozen records and older configurations
must remain usable. Scanner output is untrusted data and can itself contain
credentials. No new npm dependency is needed.

## Decision

Add trusted configuration `secretGate: required|off`. Init defaults to required.
With coordinator approval, an absent field is legacy-disabled, preserving earlier
configurations. Both absent and explicit off are visible as disabled in the run
summary and CLI result; doctor reports degraded with instructions to enable the
gate and install gitleaks. The run_start event pins required, off or legacy-off.
Agent edits cannot change the loaded choice. Existing test fixtures that are not
testing secrets explicitly opt out in configuration setup, with coordinator
authorization; their assertions remain unchanged.

After the agent loop, when the controller is eligible for success, run the gate
before protected-test approval and the final oracle. A finding produces a typed
secretGate status fail and FAILED_VALIDATION, without repair or model feedback.
Infrastructure failures produce status infrastructure_error, ERROR and
TUIG_E_PREREQUISITE with installation and retry instructions. Missing gitleaks is
checked at final validation, including for empty diffs, rather than refusing the
run up front. Ineligible runs record not_evaluated. Offline replay consumes the
secret_gate event and never executes a scanner. Historical records remain valid.

Use the same private-index snapshot procedure as snapshotTree, applying the
gate's remaining preparation deadline to each hook-disabled Git invocation.
A NUL-delimited raw Git diff against the run base identifies resulting blobs for
added, modified and type-changed files. Copy their contents into an isolated
random temporary directory. This includes non-ignored untracked files in
diff.patch. In addition, enumerate every commit in base..HEAD and scan its full
message and added/modified/type-changed blobs. Compare merges against every parent
with diff-tree -m, and de-duplicate blobs by object id across final and historical
diffs. A committed secret remains blocked after deletion or reversion because the
delivered branch retains it. Message findings use commit/<id>/message as the file
label; repeated blobs use the first encountered original path. History already
reachable from base and ignored uncommitted files are excluded. This differs
intentionally from ADR 0039's broader oracle/protected-test view: this gate protects
the delivered result diff and branch history, not ignored execution inputs. Scan complete changed
files, conservatively also catching pre-existing credentials in those files. Mode
changes can cause their resulting file to be scanned as well. Git blob reads use
the existing UTF-8 Git runner; binary blobs are scanned as decoded text, preserving
ASCII token bytes, rather than trusting binary patch encodings. Submodule blobs
that cannot be read as files fail closed.

Opaque UUID.txt snapshot names prevent a repository .gitleaks.toml or
.gitleaksignore from configuring the scanner and avoid filename allowlist
evasion. 8.16 has no ignore-allow-comments flag, so replace `gitleaks:allow` with
equal-length spaces in scanner input to neutralize agent-controlled inline
suppression without changing line positions. Original result bytes stay intact.
The built-in detector rules and their intrinsic content allowlists still apply;
gitleaks is a detector, not proof of absence of secrets.

Invoke an argv array through runProcess, with minimal environment, no passEnv,
a fixed ten-second scanner timeout, process-group termination and bounded output. It follows
the trusted run's configured OS sandbox (network off when sandboxed). Explicit
sandbox off in ask/plan retains its existing meaning; autonomous runs require
isolation. The scanner runs in the private snapshot, never the agent workspace.
Only its process receives an additional writable report-directory mount. Reports
use a UUID filename in a separate private random directory. Neither snapshot nor
report path is passed to agent tools. Both are removed in finally.

Preparation has its own ten-second overall monotonic deadline, including private
index creation, path enumeration, commit enumeration, message/blob reads and
snapshot writes. Each synchronous Git read is bounded by the remaining deadline.
Before reading blobs, refuse more than 256 changed path entries in any one diff;
also cap the combined distinct blobs and commit messages at 256, commits at 128,
and content at 64 MiB. Per-object reads remain bounded, and duplicate blob ids
never cause repeated content subprocesses. This deliberately chooses small count
caps plus a deadline instead of a new batched-process interface. Count/byte
overflow records reason preparation_limit; deadline exhaustion records
preparation_timeout. Both return ERROR/TUIG_E_PREREQUISITE with specific messages
and next_action instructions to split the run. The fixed scanner timeout can also
make a legitimate large diff end in ERROR: both limits fail closed, never pass.

Finalization receives the controller's merged abort signal (including SIGINT).
Forward it to the scanner's runProcess and record secretGate status cancelled
when interrupted. The controller rechecks cancellation after finalization and
returns typed CANCELLED before considering success. Offline replay reconstructs
that cancellation boundary without invoking the tool. Preparation checks abort
between bounded synchronous Git operations; signal delivery cannot interrupt
JavaScript while it is executing a synchronous Git read.

Flags used and verified with `/usr/bin/gitleaks detect --help` in WSL:
`detect --no-git --source <snapshot> --redact --report-format json
--report-path <private-report> --exit-code 42 --no-banner`.
`detect --pipe` was also verified available, but is not used: runProcess deliberately
has no stdin input channel. Exit 42 means findings; exit zero requires an empty
valid report. Any other exit, timeout, missing executable, missing/malformed/
oversized report, non-regular report, symlink, inconsistent status/report or
unknown snapshot filename fails closed. Report reads use O_NOFOLLOW where
available, cap input at 1 MiB and accept at most 1000 findings; the snapshot has a
64 MiB aggregate bound and the changed-path list a 1 MiB bound.

Multiline and UTF-16 secrets remain detector limits; decoding Git output as UTF-8
does not promise detection of every encoding or credential representation.
Ignored hidden execution files outside delivered Git history remain a separate
follow-up, as do the earlier-agent-record redaction limits below.

Never persist scanner stdout/stderr or raw report fields such as Match/Secret.
Use --redact and copy only validated rule id, mapped original filename, positive
line number and [REDACTED] marker through the existing redactor. No scanner
feedback reaches the model, approval prompt or repair loop. The new gate's
outputs never contain matched secret values. Earlier agent messages and edit
arguments retain the existing redactor's coverage (AWS/GitHub/OpenAI/Bearer and
environment/literal values); other gitleaks-only formats may still appear in
those earlier records. A final gate cannot retroactively protect that exposure.
Acceptance plants a synthetic AWS-format value covered by both detectors and
checks every run-directory file and the CLI result for its absence.

## External tool verification

On 2026-11-28 in WSL Ubuntu 24.04, `dpkg-query -W gitleaks` returned
`8.16.0-1ubuntu0.24.04.3`; executable `/usr/bin/gitleaks`.
`gitleaks version` returned `version is set by build process`, so version parsing
is never required. Doctor reports available with version unknown for this build.
`/usr/share/doc/gitleaks/copyright` identifies upstream Zachary Rice, source
https://github.com/gitleaks/gitleaks, and Expat (MIT) terms for upstream and Debian
packaging. The complete permission notice was inspected locally.

The Ubuntu package lags upstream, as supplied by the owner. The latest upstream
release version/date and current upstream maintenance activity could not be
independently verified offline: this task permits network only to npm/PyPI
registries, and neither is an authoritative source for gitleaks releases. No
release date or maintenance claim is inferred. Operators should review upstream
releases separately when upgrading. Gitleaks remains optional externally
installed software: never bundled, installed or downloaded by tuig or doctor.

## Verification and consequences

New deterministic tests place a real fake executable on a test-controlled PATH
on every platform. POSIX uses a Node shebang; Windows compiles a small test-only
C# executable with the installed .NET Framework compiler, without dependencies
or downloads. Cases cover edits, subprocess writes, clean results, committed and
untracked files, ignored/deleted files, timeout/crash/missing tool, invalid
reports, opt-out/legacy summaries, unknown versions and degraded doctor states.
A separate real-gitleaks run test is mandatory with TUIG_REQUIRE_GITLEAKS=1,
otherwise skips only when the tool is unavailable. Mutation probes against
generated build output verify regressions reject removal of blocking checks.
No CI workflow or frozen fixture is changed.

2026-11-29 amendment: the owner approved installing gitleaks in CI from the
Ubuntu archive on Linux and Homebrew on macOS, checking that it runs, and setting
TUIG_REQUIRE_GITLEAKS=1 for npm test. New init templates require the secret gate,
so existing integration tests also need the scanner; without it they fail with
TUIG_E_PREREQUISITE. This supersedes the original CI scope statement above;
frozen fixtures remain unchanged and tuig itself never installs the scanner.

## Pre-self-hosting hardening

Before the final gates, verify the worktree's canonical Git directory and common
Git directory against the run-start identity and require symbolic HEAD to name
the run branch. Pin that identity in run_start and restore it on resume before
checkpoint restoration. Missing, deleted or repointed Git metadata fails closed
with TUIG_E_WORKSPACE and remediation. Verify again before the oracle snapshot
and diff.patch. The integrity module is separate from workspace.ts. Secret
snapshot initialization and history traversal explicitly name refs/heads/<run
branch>, rather than trusting HEAD.

Scan changed path strings as private opaque snapshot inputs as well as file
contents and messages. Rename-disabled diffs include deletion endpoints, both
in the final result and every newly reachable commit. Every path input counts
against the existing shared 256-input and 64 MiB bounds. Path findings receive
opaque path/<uuid> labels. If any path input has a finding, every content finding
associated with that original path also receives path/[REDACTED], irrespective
of report order. Safe original paths retain the previous reporting behavior.
Neither raw scanner match values nor contaminated original filenames leave the
gate. Paths are scanned individually so scanner line numbers never need to be
interpreted as filesystem authority.

## Review round 1: deleted base paths and detector-only filename secrets

Deletion endpoints include paths already reachable at the run base, even when
no new commit or resulting blob contains that filename. Deleting such a path
still scans its name and fails closed if the detector reports a secret. This
conservative policy prevents a deletion-only path from escaping path scanning;
it does not claim the underlying base file's contents were introduced by the run.
A deletion-only regression and mutation of the final diff filter pin this choice.

Content-finding labels are also tested with a synthetic GitLab-format token that
gitleaks detects but the existing redactor does not mask. Both the secret-named
path input and that file's secret content produce findings; the raw filename
must never appear in any finding. Replacing the unsafe-path marker with clean(file)
is a required mutation failure. This verifies the two-pass mapping rather than
relying on the redactor's known AWS/GitHub/OpenAI patterns to hide the bug.
