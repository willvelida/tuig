// Same complete file set and concurrency as npm test, partitioned for 60-second checks
// by a reviewed weight table and deterministic greedy packing (ADR 0050).
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, isAbsolute } from 'node:path';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { CONFINED_EXCLUSIONS } from './self-host-test-policy.mjs';
const files = readdirSync('test')
  .filter((file) => file.endsWith('.test.mjs'))
  .sort();
// Reviewed weights: unconfined WSL seconds per file (max of two passes, rounded), ADR 0050.
const WEIGHTS = {
  'adapter.test.mjs': 4,
  // Step 5.1 (ADR 0050 method): unconfined WSL seconds, the larger of two passes, rounded, for
  // the files Steps 4.4 to 4.9 and 5.1 added, and a re-measure of the estimated weights.
  'ambiguity-oracle.test.mjs': 4,
  // Step 4.7: measured 40.4 s (with pytest) and 39.0 s (without) wall on two unconfined WSL passes.
  'ambiguous-g2-demo.test.mjs': 40,
  'ambiguous-fixtures.test.mjs': 8,
  'anthropic.test.mjs': 3,
  'approval.test.mjs': 10,
  'b0-replay.test.mjs': 6,
  'b1-measurement.test.mjs': 3,
  'b2-measurement.test.mjs': 4,
  'baseline-guard.test.mjs': 3,
  'checks-review.test.mjs': 4,
  'checks.test.mjs': 10,
  'cli.test.mjs': 4,
  // Step 4.8: measured about 9 s wall on WSL.
  'context-switch.test.mjs': 10,
  'context.test.mjs': 3,
  'contract-check-run.test.mjs': 11,
  'contract-check.test.mjs': 7,
  'contract-tools.test.mjs': 11,
  'contract.test.mjs': 4,
  'controller.test.mjs': 5,
  'docs-bundle.test.mjs': 4,
  'doctor.test.mjs': 9,
  'fixtures.test.mjs': 4,
  'git-protected-commit.test.mjs': 6,
  // Step 5.1 attempt 4 (nested-repository add and commit tests): 24.5 s and 26.1 s wall on two
  // unconfined WSL passes; attempt 2 measured 5.9 s and 5.7 s.
  'git-host-exec.test.mjs': 26,
  // Step 5.1 attempt 3: 24.8 s and 19.4 s wall on two unconfined WSL passes.
  'git-harness-pinning.test.mjs': 25,
  'hardening.test.mjs': 8,
  // Step 4.3: measured 13.4 s and 16.2 s wall on two unconfined WSL passes.
  'human-verbs.test.mjs': 16,
  // Step 4.3 attempt 4: measured 7.6 s and 6.7 s wall on two unconfined WSL passes.
  'human-verbs-commit.test.mjs': 8,
  'init.test.mjs': 9,
  // Step 5.1: re-measured on WSL (12.3 s and 12.8 s); the Step 4.6 estimate was 30.
  'knowledge.test.mjs': 13,
  'knowledge-search-limit.test.mjs': 4,
  'knowledge-write.test.mjs': 3,
  'oracle-final-review.test.mjs': 10,
  'oracle-hardening.test.mjs': 3,
  'oracle-native-fixtures.test.mjs': 4,
  'oracle-review.test.mjs': 9,
  'policy.test.mjs': 7,
  'prompt-caching.test.mjs': 4,
  'protected-oracle.test.mjs': 18,
  'receipt-busy.test.mjs': 3,
  'record.test.mjs': 5,
  'repair-live-redaction.test.mjs': 4,
  'repair-review.test.mjs': 13,
  'repair.test.mjs': 13,
  'resume.test.mjs': 19,
  'run.test.mjs': 11,
  'safety.test.mjs': 22,
  'sandbox.test.mjs': 27,
  // Step 5.1 attempt 5: 11.4 s and 11.4 s wall on two WSL passes (bubblewrap, sandbox required).
  'sandbox-hard-links.test.mjs': 12,
  // Step 5.1 CI diagnostic: 5.1 s and 5.1 s wall on two WSL passes (bubblewrap, pytest 9.2.0).
  'sandbox-python-diagnostic.test.mjs': 5,
  'search-sandbox.test.mjs': 6,
  'secret-gate.test.mjs': 54,
  'self-host.test.mjs': 35,
  'setup-review.test.mjs': 23,
  // Step 5.1: re-measured on WSL (9.9 s and 12.2 s); the Step 4.5 estimate was 31.
  'skills.test.mjs': 12,
  'source-baseline.test.mjs': 0,
  // Step 5.1: 10.7 s and 8.6 s after the escaped-descendant test's 2 s timeout.
  'subprocess.test.mjs': 11,
  'tamper.test.mjs': 31,
  'tools.test.mjs': 5,
  'workspace.test.mjs': 10,
};
// Files not yet in the table pack after every heavier reviewed file, so they
// cannot move heavy files together; add them to the table under review.
const DEFAULT_WEIGHT = 10;
// Each dedicated file gets a shard of its own, first, in this order.
const DEDICATED = ['secret-gate.test.mjs'];
const PACKED_SHARDS = 5;
const weight = (file) => (Object.hasOwn(WEIGHTS, file) ? WEIGHTS[file] : DEFAULT_WEIGHT);
const packed = Array.from({ length: PACKED_SHARDS }, () => ({ files: [], total: 0 }));
for (const file of files
  .filter((file) => !DEDICATED.includes(file))
  .sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0))) {
  // Heaviest first into the lightest shard; ties go to the lowest shard index.
  const target = packed.reduce((best, shard) => (shard.total < best.total ? shard : best));
  target.files.push(file);
  target.total += weight(file);
}
const groups = [
  ...DEDICATED.map((file) => files.filter((item) => item === file)),
  ...packed.map((shard) => shard.files.sort()),
];
assert.ok(
  groups.every((group) => group.length > 0),
  'Every test shard must contain files',
);
assert.deepEqual(
  groups.flat().sort(),
  files,
  'Shards must cover every test/*.test.mjs exactly once',
);
const arg = process.argv[2];
if (arg === '--list') {
  process.stdout.write(JSON.stringify(groups, null, 2) + '\n');
} else {
  const sandboxed = process.argv[3] === '--sandboxed';
  if (
    !/^(?:0|[1-9]\d*)$/.test(arg ?? '') ||
    Number(arg) >= groups.length ||
    process.argv.length !== (sandboxed ? 4 : 3)
  )
    throw new Error(`Use a shard index 0..${groups.length - 1} [--sandboxed] or --list`);
  let temp;
  const env = { ...process.env };
  if (sandboxed) {
    const root = realpathSync(process.cwd()),
      parent = join(root, '.tuig/temp/test-tmp');
    mkdirSync(parent, { recursive: true });
    const rel = relative(root, realpathSync(parent));
    assert.ok(
      rel &&
        !isAbsolute(rel) &&
        rel !== '..' &&
        !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')),
      'Temporary parent must stay inside worktree',
    );
    temp = mkdtempSync(join(parent, arg + '-'));
    // Match ordinary /tmp: stop inheriting type:module, while retaining Node's
    // syntax detection for copied ESM .js files and CommonJS extensionless tools.
    writeFileSync(join(temp, 'package.json'), '{}');
    env.TMPDIR = temp;
    env.TMP = temp;
    env.TEMP = temp;
    env.TUIG_REQUIRE_SANDBOX = '1';
    env.TUIG_REQUIRE_GITLEAKS = '1';
    // The fixture controls deliberately exercise plain Git/Python. Actual harness
    // subprocesses reapply these protections through minimalEnv on every call.
    for (const key of Object.keys(env))
      if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
    delete env.PYTHONPYCACHEPREFIX;
    delete env.PYTHONDONTWRITEBYTECODE;
  }
  const exclusions = sandboxed ? CONFINED_EXCLUSIONS : [];
  console.log('Named test exclusions: ' + JSON.stringify(exclusions));
  for (const item of exclusions)
    assert.ok(files.includes(item.file), 'Excluded file must remain in the complete file set');
  try {
    const selected = groups[Number(arg)];
    const special = selected.filter((file) => exclusions.some((item) => item.file === file));
    const ordinary = selected.filter((file) => !special.includes(file));
    let status = 0;
    const run = (args) => {
      const result = spawnSync(process.execPath, ['--test', '--test-concurrency=4', ...args], {
        stdio: 'inherit',
        shell: false,
        env,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) status = result.status ?? 1;
    };
    if (ordinary.length) run(ordinary.map((file) => 'test/' + file));
    for (const file of special) {
      const escaped = exclusions
        .filter((item) => item.file === file)
        .map((item) => item.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      run(['--test-skip-pattern', '^(?:' + escaped.join('|') + ')$', 'test/' + file]);
    }
    process.exitCode = status;
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}
