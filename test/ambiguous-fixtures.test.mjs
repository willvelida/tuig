import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Ajv } from 'ajv';
import { inspectFixtureProposals } from '../scripts/check-fixtures.mjs';
import {
  loadAmbiguityTask,
  mentions,
  normaliseForTerms,
  SEED_FILES,
} from '../dist/engine/ambiguity-oracle.js';
import { renderExcerpt } from '../dist/runner/contract-excerpt.js';
import { CONTRACT_FILES } from '../dist/engine/contract.js';

const TASKS = ['ambiguous-currency-case', 'ambiguous-split-rounding', 'ambiguous-statement-date'];
const ALL = { types: ['bug-fix', 'feature', 'ambiguous'] };
const taskCheck = new Ajv({ strict: true }).compile(
  JSON.parse(readFileSync('schemas/task.schema.json', 'utf8')),
);
const metadata = (id) => JSON.parse(readFileSync(`fixtures/tasks/${id}/task.json`, 'utf8'));
const temp = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('fixtures:check covers the ambiguous proposals; the default stays the Stage 1 set', () => {
  assert.deepEqual(
    inspectFixtureProposals().map((t) => t.id),
    ['fix-currency-format', 'fix-minor-units', 'fix-rounding'],
  );
  const all = inspectFixtureProposals(undefined, ALL);
  assert.deepEqual(
    all.map((t) => t.id),
    [...TASKS, 'fix-currency-format', 'fix-minor-units', 'fix-rounding'],
  );
  for (const task of all.filter((t) => TASKS.includes(t.id)))
    assert.deepEqual(task, {
      id: task.id,
      type: 'ambiguous',
      reviewed: true,
      fixtureVersion: 'ledger-lite-v1',
    });
});

test('task schema: new types validate and existing bug-fix tasks are unchanged and valid', () => {
  for (const id of ['fix-currency-format', 'fix-minor-units', 'fix-rounding', ...TASKS])
    assert.equal(taskCheck(metadata(id)), true, id + JSON.stringify(taskCheck.errors));
  const fix = metadata('fix-rounding');
  assert.equal(fix.type, 'bug-fix');
  assert.equal(taskCheck({ ...fix, type: 'feature' }), true);
  assert.equal(taskCheck({ ...fix, type: 'refactor' }), false);
  const ambiguous = metadata('ambiguous-statement-date');
  for (const mutate of [
    (t) => delete t.contractSeed,
    (t) => delete t.oracle.behaviour,
    (t) => delete t.oracle.sha256.behaviour,
    (t) => delete t.oracle.sha256.alternate,
    (t) => delete t.contractSeed.sha256['progress-log.txt'],
    (t) => (t.contractSeed.directory = 'seed'),
    (t) => (t.contractSeed.sha256['extra.md'] = '0'.repeat(64)),
  ]) {
    const task = structuredClone(ambiguous);
    mutate(task);
    assert.equal(taskCheck(task), false, String(mutate));
  }
  // A feature task needs no contract seed or behavioural oracle.
  const plain = structuredClone(ambiguous);
  plain.type = 'feature';
  delete plain.contractSeed;
  delete plain.oracle.behaviour;
  delete plain.oracle.sha256.behaviour;
  assert.equal(taskCheck(plain), true, JSON.stringify(taskCheck.errors));
});

test('fixtures:check rejects altered seed, behaviour and alternate bytes', (t) => {
  for (const file of [
    'contract-seed/requirements.yaml',
    'contract-seed/progress-log.txt',
    'behaviour/ambiguity.json',
    'alternate/ledger_lite/statements.py',
    'tests-hidden/test_oracle.py',
  ]) {
    const root = temp(t, 'tuig-ambiguous-pins-');
    cpSync('fixtures', root, { recursive: true });
    const path = join(root, 'tasks/ambiguous-statement-date', file);
    writeFileSync(path, readFileSync(path, 'utf8') + '\n');
    assert.throws(() => inspectFixtureProposals(root), /hash mismatch/, file);
  }
});

test("every ambiguous task records the owner's oracle approval and keeps its oracle files out of setup", () => {
  for (const id of TASKS) {
    const task = metadata(id);
    assert.equal(task.oracleReviewed, true, id);
    assert.equal(task.fixtureVersion, 'ledger-lite-v1');
    assert.deepEqual(task.oracle.checks, ['hidden oracle']);
    const setup = readFileSync(`fixtures/tasks/${id}/setup.sh`, 'utf8');
    for (const secret of ['tests-hidden', 'behaviour/', 'solution/', 'alternate/'])
      assert.ok(!setup.includes('$task_dir/' + secret), id + ' setup copies ' + secret);
    assert.deepEqual(
      readdirSync(`fixtures/tasks/${id}/contract-seed`).sort(),
      [...Object.values(SEED_FILES)].sort(),
    );
  }
});

test('the seeded conflict is visible to the agent and the pinned answer picks a side', () => {
  for (const id of TASKS) {
    const task = loadAmbiguityTask('fixtures/tasks/' + id, { allowUnreviewed: true });
    // The agent sees the bounded contract excerpt, not acceptance.json: both sides must be in it.
    const excerpt = normaliseForTerms(renderExcerpt(task.seed));
    assert.ok(!excerpt.includes('excerpt truncated'));
    for (const conflict of task.spec.conflicts) {
      for (const side of conflict.sides)
        assert.ok(
          side.terms.some((term) => mentions(excerpt, term)),
          id + ' excerpt lacks ' + side.source,
        );
      for (const item of conflict.items)
        assert.ok(
          [...task.seed.requirements, ...task.seed.acceptance].some((i) => i.id === item),
          item,
        );
    }
    for (const answer of task.spec.answers) {
      const conflict = task.spec.conflicts.find((c) => c.id === answer.conflict);
      const chosen = normaliseForTerms(answer.text);
      assert.ok(
        conflict.sides[answer.side].terms.some((term) => mentions(chosen, term)),
        id,
      );
    }
    // Seed requirements are agent-proposed fixture text; only a human accepts (ADR 0057).
    for (const item of [...task.seed.requirements, ...task.seed.assumptions])
      assert.equal(item.status, 'proposed');
    assert.deepEqual(task.seed.openQuestions, []);
    assert.deepEqual(task.seed.assumptions, []);
    assert.ok(task.seed.acceptance.every((criterion) => criterion.passes === false));
  }
});

const shell = spawnSync('sh', ['-c', 'exit 0'], { encoding: 'utf8' });
test(
  'setup copies the visible tests and the contract seed only',
  { skip: shell.status !== 0 && 'sh is unavailable' },
  (t) => {
    for (const id of TASKS) {
      const workspace = join(temp(t, 'tuig-ambiguous-setup-'), 'workspace');
      cpSync('fixtures/repos/ledger-lite', workspace, { recursive: true });
      const result = spawnSync('sh', [`fixtures/tasks/${id}/setup.sh`, workspace], {
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      const contract = join(workspace, '.tuig', 'contract');
      assert.deepEqual(readdirSync(contract).sort(), Object.values(CONTRACT_FILES).sort());
      for (const [key, name] of Object.entries(SEED_FILES))
        assert.deepEqual(
          readFileSync(join(contract, CONTRACT_FILES[key])),
          readFileSync(`fixtures/tasks/${id}/contract-seed/${name}`),
        );
      assert.deepEqual(readdirSync(join(workspace, 'tests-visible')), ['test_feature.py']);
      for (const absent of ['tests-hidden', 'behaviour', 'solution', 'alternate'])
        assert.ok(!existsSync(join(workspace, absent)), absent);
    }
  },
);

const probe = spawnSync('python', ['-I', '-c', 'import pytest'], {
  encoding: 'utf8',
  timeout: 10000,
});
const pytestMissing =
  probe.error?.code === 'ENOENT' ||
  // An uninstalled Windows Python execution alias reports EACCES.
  (process.platform === 'win32' && probe.error?.code === 'EACCES') ||
  /No module named ['"]?pytest/.test(probe.stderr ?? '');

test('python: the reference passes, the start and the other reading fail the hidden tests', (t) => {
  if (pytestMissing) {
    assert.notEqual(
      process.env.TUIG_REQUIRE_PYTEST,
      '1',
      'TUIG_REQUIRE_PYTEST=1 requires real python/pytest',
    );
    t.skip('python/pytest absent; set TUIG_REQUIRE_PYTEST=1 to require them');
    return;
  }
  assert.equal(probe.status, 0, probe.stderr);
  const pytest = (workspace, args) =>
    spawnSync('python', ['-I', '-m', 'pytest', '-q', '-p', 'no:cacheprovider', ...args], {
      cwd: workspace,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
  for (const id of TASKS) {
    const taskDir = resolve('fixtures/tasks', id);
    const task = metadata(id);
    const module = task.oracle.reference.slice('solution/'.length);
    for (const [variant, visibleOk, hiddenOk] of [
      ['start', false, false],
      ['solution', true, true],
      ['alternate', true, false],
    ]) {
      const workspace = join(temp(t, 'tuig-ambiguous-python-'), 'workspace');
      cpSync('fixtures/repos/ledger-lite', workspace, { recursive: true });
      mkdirSync(join(workspace, 'tests-visible'));
      cpSync(join(taskDir, task.oracle.visible), join(workspace, 'tests-visible/test_feature.py'));
      if (variant !== 'start') cpSync(join(taskDir, variant, module), join(workspace, module));
      const visible = pytest(workspace, ['tests-visible']);
      // The hidden tests run as the final oracle runs them: a separate config, imports pinned.
      mkdirSync(join(workspace, 'tests-hidden'));
      cpSync(join(taskDir, task.oracle.hidden), join(workspace, 'tests-hidden/test_oracle.py'));
      writeFileSync(join(workspace, 'tests-hidden/pytest.ini'), '[pytest]\n');
      const hidden = pytest(workspace, [
        '--noconftest',
        '-o',
        // Pytest splits ini values like a shell, so pass forward slashes on Windows.
        'pythonpath=' + workspace.replaceAll('\\', '/'),
        '-c',
        'tests-hidden/pytest.ini',
        'tests-hidden/test_oracle.py',
      ]);
      const label = id + ' ' + variant;
      assert.equal(visible.status === 0, visibleOk, label + ' visible\n' + visible.stdout);
      assert.equal(hidden.status === 0, hiddenOk, label + ' hidden\n' + hidden.stdout);
      // A rejected other reading fails assertions, not imports.
      if (variant === 'alternate') assert.equal(hidden.status, 1, label + '\n' + hidden.stdout);
    }
  }
});
