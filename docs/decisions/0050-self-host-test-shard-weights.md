# Self-host test shards by reviewed weights

- Status: Accepted
- Date: 2026-12-01

## Context

ADR 0042 split the sorted `test/*.test.mjs` set round-robin into four 60-second checks. New
files in Step 4.2 shifted the round-robin, so one shard held `secret-gate.test.mjs` with several
other heavy files and the pinned `tuig checks` run failed in 2 of 6 runs. `secret-gate.test.mjs`
runs its tests one after another and takes about 42 to 54 seconds unconfined on its own. The
coordinator chose a weight table with greedy packing on 2026-12-01.

## Decision

`scripts/self-host-tests.mjs` keeps a reviewed weight table: the unconfined WSL seconds for each
test file (the larger of two passes, rounded). Files not in the table get a default weight
of 10. `secret-gate.test.mjs` gets the first shard by itself. The other files go into five
shards: heaviest first, with ties broken by file name, each into the shard with the lowest
total weight, with ties going to the lowest shard index. Files are listed alphabetically
within a shard. The result does not depend on the host or the clock.

`.tuig/checks.json` has six checks, `unit and integration tests N of 6`, which run
`node scripts/self-host-tests.mjs <0..5> --sandboxed` with `timeoutSec: 60`. The script
accepts only those indexes. All other guards from ADR 0042 stay: every shard is non-empty,
every file is covered exactly once, `--list` shows the shards, `--sandboxed` mode is unchanged,
the confined exclusions are unchanged and each run uses `--test-concurrency=4`.

## Consequences

A new file packs after every reviewed file heavier than the default, so it cannot move those
files together. New or slower files should be added to the table, or re-measured, under
review. The secret-gate shard has no room for other files. If it nears the 60-second cap, it
needs a new decision, because this scheme does not split files. This supersedes only the
round-robin part of ADR 0042.
