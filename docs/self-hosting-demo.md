# Owner-run Step 3.5b demo and B1

These commands are for the owner in interactive WSL. Workers make no hosted
calls. The credential must already exist only in the terminal environment as
`CLAUDE_ACCESS_TOKEN`; never print it, put it in argv, or save it. The demo uses
the existing pin, not development Node code. See [pinning and acceptance](self-hosting.md)
and ADRs 0027, 0042–0044. Start with a reviewed clean `selfhost/pin` checkout.

```sh
cd "$HOME/src/tuig"
test "$(git -c core.hooksPath=/dev/null branch --show-current)" = selfhost/pin
pinned="$HOME/.local/share/tuig/pinned/v0.1.0-selfhost.1/tuig"
printf '%s  %s\n' ef9a536f32e6fa662a77555107a382e21b03d383be39f87ae7de4119a9bebd29 "$pinned" | sha256sum -c -
"$pinned" doctor --json
```

Enable the ADR 0043 endpoint for this demo only. Back up config (which contains
variable names, never credential values). The current hosted gate also requires
`syntheticFixture: true`; this is the existing explicit opt-in, scoped here to
the owner-approved demo. Keep all protected-path, sandbox, budget and selfHost
settings. Commit this reviewed temporary configuration so the change worktree
inherits it; retain the original config commit for restoration.

```sh
cd "$HOME/src/tuig"
demo_base=$(git -c core.hooksPath=/dev/null rev-parse HEAD)
printf 'demo_base=%s\n' "$demo_base"
mkdir -p .tuig/temp
printf '%s\n' "$demo_base" > .tuig/temp/owner-demo-base.txt
node --input-type=module -e '
import {readFileSync, writeFileSync} from "node:fs";
const p=".tuig/config.json", c=JSON.parse(readFileSync(p,"utf8"));
const settings=JSON.parse(readFileSync("eval/baselines/B0/settings.json","utf8"));
c.mode="ask"; c.syntheticFixture=true; c.models=settings;
writeFileSync(p,JSON.stringify(c,null,2)+"\n");'
git -c core.hooksPath=/dev/null diff -- .tuig/config.json
git -c core.hooksPath=/dev/null add .tuig/config.json
git -c core.hooksPath=/dev/null commit -s -m "chore(self-host): enable one-off owner demo endpoint"
"$pinned" trust
export TUIG_NPM_CACHE_SEED="/var/tmp/tuig-offline-npm-cache-$(id -u)"
npm ci --ignore-scripts --no-audit --no-fund --cache "$TUIG_NPM_CACHE_SEED"
export npm_config_cache=.tuig/temp/offline-npm-cache
"$pinned" run --instruction 'Implement follow-up F2: scripts/self-host-tests.mjs should print an explicit "excluded N" count line when confined exclusions apply (and keep everything else identical), with a test in test/self-host.test.mjs.'
```

The trusted setup phase exposes this validated seed directory read-only through
the harness-owned `TUIG_NPM_CACHE_SEED` rule, enabled only by its existing
`policy.passEnv` entry. Do not add the seed to PATH. Agent tools and checks
cannot read the host seed; `/var/tmp` remains hidden outside that setup bind.

`scripts/**` and `test/**` are protected. Read and approve or deny each interactive
prompt; final protected diff approval may repeat paths already approved for an
edit. A denial can prevent success. `summary.selfHost.protectedPathsTouched`
records attempted and changed protected paths. Do not give blanket approval.

Record the returned run ID and absolute change-worktree path. Review:

```sh
cd "$HOME/src/tuig"
run_id=<returned-run-id>
"$pinned" runs show "$run_id"
"$pinned" runs replay "$run_id" --adapter replay
node --input-type=module -e 'import {readFileSync} from "node:fs"; console.log(JSON.stringify(JSON.parse(readFileSync(process.argv[1],"utf8")).selfHost,null,2));' ".tuig/runs/$run_id/summary.json"
cat ".tuig/runs/$run_id/diff.patch"
```

After reviewing the complete diff, remove demo credential variables before
executing changed code outside confinement. Acceptance runs inside the returned
worktree and uses the pin as harness with a separate candidate under test:

The temporary "enable endpoint" commit is an ancestor of the F2 change branch.
Restoring only `selfhost/pin` leaves the endpoint enabled in that branch. Before
review or merge, restore configuration in the F2 branch from the printed,
recorded `demo_base` and commit it there too; review the full branch history and
configuration against that base. Keep the recorded base with the demo evidence.

```sh
unset CLAUDE_ACCESS_TOKEN ANTHROPIC_API_KEY
change=<absolute-change-worktree-path-from-run-result>
cd "$change"
git -c core.hooksPath=/dev/null restore --source="$demo_base" -- .tuig/config.json
git -c core.hooksPath=/dev/null add .tuig/config.json
git -c core.hooksPath=/dev/null commit -s -m "chore(self-host): close demo endpoint in F2 branch"
"$pinned" trust
npm run build:binary -- --candidate
"$pinned" checks --binary-under-test "$change/bin/tuig"
TUIG_REQUIRE_SANDBOX=1 TUIG_REQUIRE_GITLEAKS=1 npm test
cd "$HOME/src/tuig"
git -c core.hooksPath=/dev/null restore --source="$demo_base" -- .tuig/config.json
git -c core.hooksPath=/dev/null add .tuig/config.json
git -c core.hooksPath=/dev/null commit -s -m "chore(self-host): close one-off hosted demo endpoint"
"$pinned" doctor --json
```

The Stage 3 native fixture oracle regression skips when Python/pytest is absent.
Set `TUIG_REQUIRE_PYTEST=1` to require real Python/pytest for this regression;
this is independent of `TUIG_REQUIRE_SANDBOX=1` and `TUIG_REQUIRE_GITLEAKS=1`.

Restore configuration even if the demo or acceptance fails. This restores exactly
the pre-demo settings, including the reviewed pin. Do not rerun the hosted demo
under the one-off exception without fresh owner authorization.

## B1 owner measurement

Use a **separate clean Linux-filesystem clone** containing the reviewed B1 driver
commit, without tuig's selfHost configuration applied to fixture repositories.
B1 calls `runCommand` directly, as B0 did; it is not a second self-hosted demo.
Supply `CLAUDE_ACCESS_TOKEN` only through your interactive terminal environment
when ready for measurement. The earlier `unset` means it must be made available
again through your existing secure terminal mechanism, never a command containing
its value. Expect about **$1.97 for 15 runs based on B0**; Stage 3 may use more
turns and adds gate/tool time. The configured budget is $10/run ($150 across 15),
not $1.97; the final billed response can exceed the budget before termination.

Reuse the existing Stage 1 rootless Podman image and Linux tools. Do not run
`verify-stage1-fixtures.mjs` or `test-stage1-pipeline.mjs` here: those old scripts
write frozen B0 evidence. If rebuilding is needed, inspect
`scripts/prepare-stage1-wsl.sh` first; rebuilding may yield a different image and
B1 will refuse it. The driver checks the frozen verified image and oracle pins.
No new image download is needed on this machine.

Native checks and harness oracle need matching pytest/Ruff outside Podman. Reuse
the installed packages from the existing pinned image, without sudo or downloads.
This machine has Python 3.12 but lacks ensurepip; `--without-pip` avoids that
prerequisite. The environment is public tool code, with no credentials. Put its
root as well as its bin directory on PATH so the sandbox can re-expose its
libraries read-only despite hiding host `/var/tmp`; never add your repository or
home directory itself to PATH. These are the same offline tools used in verification:

```sh
b1_commit=<reviewed-B1-commit>
git -c core.hooksPath=/dev/null clone --no-hardlinks /mnt/c/Users/willv/orca/tuig "$HOME/src/tuig-b1"
cd "$HOME/src/tuig-b1"
git -c core.hooksPath=/dev/null checkout --detach "$b1_commit"
export PATH="/mnt/c/Users/willv/orca/tuig/.tuig/temp/stage1/node/bin:/mnt/c/Users/willv/orca/tuig/.tuig/temp/stage1/rg/usr/bin:/mnt/c/Users/willv/orca/tuig/.tuig/temp/stage1/bwrap/usr/bin:$PATH"
test "$(python3 -c 'import sys; print(str(sys.version_info.major)+"."+str(sys.version_info.minor))')" = 3.12
b1python="/var/tmp/tuig-stage3-python-$(id -u)"
test ! -e "$b1python"
python3 -m venv --without-pip "$b1python"
tools_container=$(podman create --pull never --network none localhost/tuig-stage1:ledger-lite-v1)
podman cp "$tools_container:/usr/local/lib/python3.12/site-packages/." "$b1python/lib/python3.12/site-packages/"
podman cp "$tools_container:/usr/local/bin/ruff" "$b1python/bin/ruff"
podman rm "$tools_container"
export PATH="$b1python/bin:$b1python:$PATH"
podman image inspect localhost/tuig-stage1:ledger-lite-v1 --format '{{.Id}}'
gitleaks version
npm ci --ignore-scripts --no-audit --no-fund
npm run build
TUIG_VERIFY_B1=1 node --test test/b1-measurement.test.mjs
```

The stub test executes all 15 pipelines with replay responses, schema validation,
real scanner, structured checks and both hidden oracles, without any network
adapter. It writes ignored `.tuig/temp/stage3/pipeline-verification`, never B1.
Use a fresh clone for another verification. With this passing, owner measurement:

```sh
node scripts/measure-stage3-b1.mjs --measure
node scripts/compare-baselines.mjs B0 B1
```

Inspect `eval/baselines/B1/{README.md,plan.json,results.json,summary.json,SHA256SUMS.json}`,
redacted `runs/`, and `comparison.md`/`comparison.json`. Keep partial evidence on
failure; never delete results to retry or change B0. The comparison reports
unknown historical metrics honestly and notes the B0 15/15 ceiling. Equal pass
rates are a plausible null result on these three small tasks. No statistical
significance or general performance claim is justified by five runs per task.
