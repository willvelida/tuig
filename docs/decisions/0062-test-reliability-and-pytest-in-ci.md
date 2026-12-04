# Test reliability before measurement, and pytest in CI

- Status: Proposed (Step 5.1; the owner decided on 2026-12-04 to fix the known flaky tests, not
  quarantine them, with no automatic retries)
- Date: 2026-12-04
- Follows: ADR 0033 (process groups), ADR 0045 (sandbox lifetime), ADR 0050 (shard weights),
  ADR 0051 (human receipts and the receipt lock), ADR 0057 and 0058 (ambiguous fixtures and the
  G2 demo), issue #5

## Context

Stage 5 measures runs and gates. Three known intermittent test failures and a CI gap would
bias it:

- `test/subprocess.test.mjs`, "a descendant that escapes the process group cannot hang the
  harness", failed about 1 run in 6 under WSL.
- The Windows multi-process receipt-lock and "concurrent complete verbs" tests failed
  intermittently on native Windows.
- `sandbox.test.mjs` "var tmp seed" was suspected of an intermittent hang in a pinned shard.
- CI ran the hidden-oracle and G2-demo paths only without pytest (`infrastructure_error`), so
  their pass paths were never exercised there.

## Decision

**Escaped-descendant test: root cause and fix.** The test named its escaped process
`sleep 987660` and cleaned it up with `pkill -f '^sleep 987660$'`. Any other run of the same
file on the host (another clone, a confined check, the owner's terminal) killed this run's
escapee early, so the shell's `wait` returned and the run ended `ok` before its timeout.
Running the file in 12 parallel loops reproduced exactly that failure (`actual: 'ok'`,
`expected: 'timeout'`) in 4 of 60 runs; with a unique name per run, 0 of 96. The test now
gives the escapee a sleep argument unique to its process, records its pid before waiting and
kills it by pid. The timeout is 2 s instead of 300 ms, so the shell always records the pid
first. It keeps every assertion (status `timeout`, returns within 15 s) and adds one: the
escapee is still running when `runProcess` returns, proving it really escaped and held the
pipes. No production code changed for this test.

**Windows receipt lock and contract replacement: root cause and fix.** Windows refuses to
open, replace or delete a file while another process briefly holds it (a concurrent reader, the
indexer or antivirus) and reports `EPERM`, `EACCES` or `EBUSY`. The lock creation already
treated these as "held", but:

- reading the lock while another process released it threw `TUIG_E_RECEIPT` ("The receipt lock
  cannot be read", `EPERM`). A stress of 12 processes x 40 appends hit it in 4 of 11 rounds (5
  failing processes);
- the atomic `rename` that replaces `receipts.json` or a contract file could fail the same
  way (`TUIG_E_CONTRACT_WRITE` was seen in a 10-process verb stress);
- the owner's release of the lock swallowed such an error, which could leave the lock until it
  was stale.

`src/engine/receipts.ts` adds `windowsBusy` (true only on Windows and only for those three
codes) and `retryWindowsBusy` (repeat the step with backoff for at most 2 s). A busy lock now
counts as held by an unknown owner and is never stale, so the waiter keeps waiting within its
usual timeout. The lock release, the stale-lock removal and the `rename` of `receipts.json`
and of contract files (`replaceFile` in `src/engine/human-verbs.ts`) retry a busy file. On
Linux and macOS nothing changes: those codes are real errors and are thrown at once. After the
change the same stress passed 12 of 12 rounds (5,760 appends). This is bounded error handling
in product code, not a test retry: no test is re-run on failure.

**Var tmp seed test.** No hang reproduced: 15 runs of the test under full CPU load on WSL, 20
runs of the whole `sandbox.test.mjs` file on WSL, and 20 confined runs of its shard like a
pinned check (with the operator's npm cache seed set) all passed, each shard run in 21 to 25 s.
No cause was found and no code changed; it meets the 20-run criterion as is. If it recurs, the
step's verification log has the harness used to reproduce shards.

**pytest in CI.** The CI job installs Python 3.12 with `actions/setup-python@v5` (GitHub's
official action, MIT licence, actively maintained; it adds no package to the repository) and
the ledger-lite fixture's pinned development requirements (`pytest==9.2.0`, MIT;
`ruff==0.17.6`, MIT) from PyPI, then runs `npm test` with `TUIG_REQUIRE_PYTEST=1` on Ubuntu and
macOS. The hidden-oracle (`oracle-native-fixtures`, `ambiguous-fixtures`) and G2-demo pass
paths then run with real pytest and cannot skip.

## Consequences

- Concurrent runs of the test suite on one host no longer kill each other's escapee in this
  test. Other tests that clean up with a fixed `pkill -f` pattern keep that pattern; none is a
  known flake.
- On Windows a busy file can delay a human verb or a receipt write by up to 2 s per step before
  the usual error. Native Windows remains unsupported for v1 (ADR 0004).
- CI time grows by the Python setup and the pytest runs (the G2 demo takes about 40 s).
