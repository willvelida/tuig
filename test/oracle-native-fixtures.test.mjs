import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { finalOracle, loadOracle } from '../dist/engine/oracle.js';
import { detectSandbox } from '../dist/sandbox/index.js';
import { inspectFixtureProposals } from '../scripts/check-fixtures.mjs';

test('native confined oracle imports each Stage 1 reference and rejects each original bug', async (t) => {
  const probe = spawnSync('python', ['-I', '-c', 'import pytest'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  if (
    probe.error?.code === 'ENOENT' ||
    // An uninstalled Windows Python execution alias reports EACCES.
    (process.platform === 'win32' && probe.error?.code === 'EACCES') ||
    /No module named ['"]?pytest/.test(probe.stderr ?? '')
  ) {
    assert.notEqual(
      process.env.TUIG_REQUIRE_PYTEST,
      '1',
      'TUIG_REQUIRE_PYTEST=1 requires real python/pytest',
    );
    t.skip('python/pytest absent; set TUIG_REQUIRE_PYTEST=1 to require them');
    return;
  }
  assert.equal(probe.status, 0, probe.stderr);
  const sandbox = detectSandbox();
  assert.ok(sandbox, 'real fixture oracle regression requires confinement');
  const directory = mkdtempSync(join(tmpdir(), 'tuig-native-oracle-fixtures-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const task of inspectFixtureProposals()) {
    assert.equal(task.reviewed, true);
    const taskDir = resolve('fixtures/tasks', task.id);
    const metadata = JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8'));
    for (const [variant, expected] of [
      ['bug', 'fail'],
      ['solution', 'pass'],
    ]) {
      await t.test(task.id + ' ' + variant, async () => {
        const workspace = join(directory, task.id + '-' + variant);
        cpSync(resolve('fixtures/repos/ledger-lite'), workspace, { recursive: true });
        cpSync(
          join(
            taskDir,
            variant,
            ...(variant === 'solution' ? ['ledger_lite'] : []),
            basename(metadata.oracle.reference),
          ),
          join(workspace, 'ledger_lite', basename(metadata.oracle.reference)),
        );
        const git = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q'], {
          cwd: workspace,
          encoding: 'utf8',
        });
        assert.equal(git.status, 0, git.stderr);
        mkdirSync(join(workspace, '.tuig'));
        const oracle = loadOracle(workspace, taskDir, metadata);
        const result = await finalOracle(workspace, oracle, { sandbox });
        assert.deepEqual(result, { verdict: expected, source: 'hidden_oracle' });
      });
    }
  }
});
