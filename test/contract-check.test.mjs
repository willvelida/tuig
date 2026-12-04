import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import {
  checkContract,
  earsStatement,
  FINDING_RULES,
  finalContractCheck,
  loadVisibleChecks,
  MAX_FINDINGS,
} from '../dist/engine/contract-check.js';
import { CHECKS_NAME_MISMATCH, loadChecks } from '../dist/checks/config.js';
import { loadOracle } from '../dist/engine/oracle.js';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { recordContractReceipts } from '../dist/engine/receipts.js';
import {
  listContractLinkCases,
  plantCase,
  runContractLinkCorpus,
} from '../scripts/contract-link-mutations.mjs';

const envelopeCheck = new Ajv().compile(
  JSON.parse(readFileSync('schemas/envelope.schema.json', 'utf8')),
);
const taskCheck = new Ajv({ strict: true }).compile(
  JSON.parse(readFileSync('schemas/task.schema.json', 'utf8')),
);
const temp = (t, prefix = 'tuig-contract-check-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const baseCase = () => listContractLinkCases().find((item) => item.id === 'control-valid');
const planted = (t, testCase = baseCase()) => {
  const repo = join(temp(t), 'repo');
  return { repo, hiddenChecks: plantCase(repo, testCase) };
};

test('corpus: 100% of planted broken links are caught and counted', async () => {
  const corpus = await runContractLinkCorpus();
  assert.ok(corpus.cases.length >= 40, 'corpus size');
  assert.ok(corpus.planted >= 40, 'planted links');
  assert.equal(corpus.caught, corpus.planted);
  for (const item of corpus.cases)
    assert.ok(item.ok, item.id + ': ' + JSON.stringify({ ...item, gate: item.gate.findings }));
  // Every link rule the gate defines is exercised by at least one planted case.
  const exercised = new Set(corpus.cases.flatMap((item) => Object.keys(item.gate.byRule)));
  for (const rule of FINDING_RULES.filter(
    (rule) => rule !== 'contract_missing' && rule !== 'task_invalid',
  ))
    assert.ok(exercised.has(rule), rule);
  for (const item of corpus.cases.filter((c) => c.expectedResult === 'fail'))
    assert.equal(item.gate.findingCount, item.gate.findings.length, item.id);
});

test('corpus: results are identical across runs and locations and contain no host paths', async () => {
  const first = await runContractLinkCorpus();
  const second = await runContractLinkCorpus();
  assert.deepEqual(
    first.cases.map((item) => item.gate),
    second.cases.map((item) => item.gate),
  );
  const text = JSON.stringify(first.cases.map((item) => item.gate));
  for (const fragment of [tmpdir(), resolve('.'), '\\'])
    assert.equal(text.includes(fragment), false, fragment);
});

test('EARS: supported variants pass; other wording fails', () => {
  for (const statement of [
    'THE SYSTEM SHALL log every export.',
    'WHEN a user requests a month THE SYSTEM SHALL return CSV.',
    'WHILE exporting THE SYSTEM SHALL show progress.',
    'WHERE audit mode is on THE SYSTEM SHALL keep a copy.',
    'IF the month is empty THEN THE SYSTEM SHALL return a header.',
    'WHILE online, WHEN a user requests a month THE SYSTEM SHALL return CSV.',
    'WHEN a user\n  asks THE exporter SHALL\n  respond.',
  ])
    assert.equal(earsStatement(statement), true, statement);
  for (const statement of [
    'Users can export CSV.',
    'When a user asks the system shall respond.',
    'IF the month is empty THE SYSTEM SHALL return a header.',
    'WHEN a user asks THE SYSTEM SHALL',
    'WHEN a user asks SHALL respond.',
    'BECAUSE reasons THE SYSTEM SHALL respond.',
    'THE SHALL respond.',
  ])
    assert.equal(earsStatement(statement), false, statement);
  // Linear checks: a long adversarial statement is classified quickly.
  const long = 'WHEN ' + 'IF THE '.repeat(570);
  const started = process.hrtime.bigint();
  assert.equal(earsStatement(long), false);
  assert.ok(process.hrtime.bigint() - started < 1_000_000_000n);
});

test('size defaults to small: EARS is not required without size: feature', (t) => {
  const { repo, hiddenChecks } = planted(t);
  const file = join(repo, '.tuig/contract/requirements.yaml');
  const text = readFileSync(file, 'utf8');
  writeFileSync(file, text.replace('    size: small\n', ''));
  const result = checkContract(repo, { checks: ['tests', 'lint'], hiddenChecks });
  assert.equal(result.result, 'pass', JSON.stringify(result.findings));
  // Proposed or rejected feature-sized items are not yet agreed, so EARS is not enforced.
  writeFileSync(
    file,
    text.replace(
      'statement: Empty months return an error.\n    status: rejected',
      'statement: Empty months return an error.\n    status: rejected\n    size: feature',
    ),
  );
  assert.equal(checkContract(repo, { checks: ['tests', 'lint'], hiddenChecks }).result, 'pass');
});

test('no contract is not applicable; a required contract that is missing fails closed', (t) => {
  const dir = temp(t);
  const absent = checkContract(dir, { checks: [] });
  assert.equal(absent.result, 'not_applicable');
  assert.deepEqual(absent.findings, []);
  // Input findings never turn not-applicable into a failure.
  assert.equal(
    checkContract(dir, {
      checks: undefined,
      inputFindings: [{ rule: 'checks_invalid', file: '.tuig/checks.json', message: 'x' }],
    }).result,
    'not_applicable',
  );
  const required = checkContract(dir, { checks: [], required: true });
  assert.equal(required.result, 'fail');
  assert.deepEqual(required.byRule, { contract_missing: 1 });
  assert.equal(finalContractCheck(dir, dir, [], []), undefined);
  const { repo, hiddenChecks } = planted(t);
  assert.equal(finalContractCheck(repo, repo, ['tests', 'lint'], hiddenChecks).result, 'pass');
  assert.deepEqual(finalContractCheck(repo, dir, ['tests', 'lint'], hiddenChecks).byRule, {
    contract_missing: 1,
  });
  // A worktree that gains a contract during the run is checked as well.
  assert.equal(finalContractCheck(dir, repo, [], []).result, 'fail');
});

test('wrong-case .tuig, contract and decisions names fail the same way on every platform', (t) => {
  const { repo, hiddenChecks } = planted(t);
  const checks = ['tests', 'lint'];
  const empty = temp(t);
  const message = (name) => `must be named exactly ${name} (names are case-sensitive)`;
  // .tuig itself: present (not skipped as absent) and rejected by name, even in final validation.
  renameSync(join(repo, '.tuig'), join(repo, '.TUIG'));
  const tuig = checkContract(repo, { checks, hiddenChecks });
  assert.equal(tuig.result, 'fail');
  assert.deepEqual(tuig.findings, [
    { rule: 'contract_invalid', file: '.tuig', message: message('.tuig') },
  ]);
  assert.deepEqual(finalContractCheck(repo, empty, checks, hiddenChecks).byRule, {
    contract_missing: 1,
  });
  assert.deepEqual(finalContractCheck(empty, repo, checks, hiddenChecks).findings, tuig.findings);
  renameSync(join(repo, '.TUIG'), join(repo, '.tuig'));
  // A wrong-case contract file is not loaded even where the file system would open it.
  const dir = join(repo, '.tuig', 'contract');
  renameSync(join(dir, 'progress.log'), join(dir, 'PROGRESS.LOG'));
  assert.deepEqual(checkContract(repo, { checks, hiddenChecks }).findings, [
    { rule: 'contract_invalid', file: 'progress.log', message: message('progress.log') },
  ]);
  renameSync(join(dir, 'PROGRESS.LOG'), join(dir, 'progress.log'));
  // A wrong-case decisions directory resolves no decision record.
  renameSync(join(repo, '.tuig', 'decisions'), join(repo, '.tuig', 'DECISIONS'));
  const decisions = checkContract(repo, { checks, hiddenChecks });
  assert.deepEqual(decisions.byRule, { dangling_decision: 3 });
  for (const finding of decisions.findings) assert.match(finding.message, /case-sensitive/);
  renameSync(join(repo, '.tuig', 'DECISIONS'), join(repo, '.tuig', 'decisions'));
  assert.equal(checkContract(repo, { checks, hiddenChecks }).result, 'pass');
});

test(
  'unreadable contract and decisions directories fail closed as findings',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  (t) => {
    const { repo, hiddenChecks } = planted(t);
    const file = join(repo, '.tuig/contract/acceptance.json');
    chmodSync(file, 0o000);
    let result;
    try {
      result = checkContract(repo, { checks: ['tests', 'lint'], hiddenChecks });
    } finally {
      chmodSync(file, 0o644);
    }
    assert.equal(result.result, 'fail');
    assert.deepEqual(result.findings, [
      { rule: 'contract_invalid', file: 'acceptance.json', message: 'could not be read (EACCES)' },
    ]);
    const decisions = join(repo, '.tuig/decisions');
    chmodSync(decisions, 0o000);
    let blocked;
    try {
      blocked = checkContract(repo, { checks: ['tests', 'lint'], hiddenChecks });
    } finally {
      chmodSync(decisions, 0o755);
    }
    assert.equal(blocked.result, 'fail');
    assert.equal(blocked.byRule.dangling_decision, 3);
  },
);

test('findings are bounded, control characters are neutralised and marked as data', (t) => {
  const { repo, hiddenChecks } = planted(t);
  const criteria = Array.from({ length: 150 }, (_, index) => ({
    id: 'AC-' + String(index + 1).padStart(3, '0'),
    requirements: ['REQ-001', 'REQ-002'],
    description: 'Planted.',
    checks: ['missing\u001b[31m' + 'x'.repeat(240) + index],
    passes: false,
  }));
  writeFileSync(
    join(repo, '.tuig/contract/acceptance.json'),
    JSON.stringify({ schema_version: 1, criteria }),
  );
  const result = checkContract(repo, { checks: ['tests', 'lint'], hiddenChecks });
  assert.equal(result.findingCount, 150);
  assert.equal(result.findings.length, MAX_FINDINGS);
  assert.equal(result.truncated, 150 - MAX_FINDINGS);
  assert.deepEqual(result.byRule, { dangling_check: 150 });
  for (const finding of result.findings) {
    for (const value of Object.values(finding))
      assert.equal(/[\u0000-\u001f\u007f]/.test(value), false, JSON.stringify(value));
    assert.ok(finding.ref.length <= 300);
  }
  assert.match(result.notice, /untrusted data/);
});

test('loadOracle accepts declared oracle.checks names and rejects invalid ones', (t) => {
  const dir = temp(t);
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q'], { cwd: repo });
  const taskDir = join(dir, 'task');
  mkdirSync(join(taskDir, 'tests-hidden'), { recursive: true });
  const bytes = Buffer.from('def test_oracle(): assert True\n');
  writeFileSync(join(taskDir, 'tests-hidden', 'test_oracle.py'), bytes);
  const task = (checks) => ({
    oracle: {
      framework: 'pytest',
      hidden: 'tests-hidden/test_oracle.py',
      sha256: { hidden: createHash('sha256').update(bytes).digest('hex') },
      ...(checks === undefined ? {} : { checks }),
    },
    timeouts: { hiddenSec: 2 },
  });
  assert.deepEqual(loadOracle(repo, taskDir, task()).checks, []);
  assert.deepEqual(loadOracle(repo, taskDir, task(['hidden', 'other'])).checks, [
    'hidden',
    'other',
  ]);
  for (const bad of ['hidden', [''], [' '], ['a', 'a'], [1], ['x'.repeat(257)]])
    assert.throws(() => loadOracle(repo, taskDir, task(bad)), { code: 'TUIG_E_ORACLE_REVIEW' });
});

test('task schema: oracle.checks is optional and additive', () => {
  const fixtureTask = JSON.parse(readFileSync('fixtures/tasks/fix-rounding/task.json', 'utf8'));
  assert.equal(taskCheck(fixtureTask), true, JSON.stringify(taskCheck.errors));
  const declared = structuredClone(fixtureTask);
  declared.oracle.checks = ['hidden-acceptance'];
  assert.equal(taskCheck(declared), true, JSON.stringify(taskCheck.errors));
  declared.oracle.checks = ['a', 'a'];
  assert.equal(taskCheck(declared), false);
});

function cliRepo(t, { contract = true } = {}) {
  const dir = temp(t, 'tuig-contract-cli-');
  const repo = join(dir, 'repo');
  const env = { ...process.env, XDG_CONFIG_HOME: join(dir, 'state'), TUIG_OUTPUT: 'json' };
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  });
  if (contract) plantCase(repo, baseCase());
  else mkdirSync(repo);
  const git = (...args) =>
    spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  initialize(repo);
  if (!contract)
    writeFileSync(
      join(repo, '.tuig/checks.json'),
      JSON.stringify({ schema_version: 1, checks: [{ name: 'tests', argv: ['npm', 'test'] }] }),
    );
  git('add', '-A');
  git('add', '-f', '.tuig');
  const committed = git(
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@e.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture',
  );
  assert.equal(committed.status, 0, committed.stderr);
  trustRepository(repo);
  recordContractReceipts(repo);
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [resolve('dist/main.js'), ...args], {
      cwd: repo,
      env,
      encoding: 'utf8',
    });
    const value = JSON.parse(r.stdout);
    assert.ok(envelopeCheck(value), JSON.stringify(envelopeCheck.errors));
    return { ...value, exitCode: r.status };
  };
  return { repo, cli };
}

test('CLI: contract check reports pass, failure and not-applicable as envelopes', (t) => {
  const { repo, cli } = cliRepo(t);
  // Without --task the hidden-oracle name never resolves.
  const fail = cli('contract', 'check');
  assert.equal(fail.command, 'contract check');
  assert.equal(fail.status, 'error');
  assert.equal(fail.exitCode, 1);
  assert.equal(fail.error.code, 'TUIG_E_CONTRACT_CHECK');
  assert.equal(fail.next_action, fail.error.fix);
  assert.deepEqual(fail.data.byRule, { dangling_check: 1 });
  assert.equal(fail.data.findings[0].ref, 'hidden-acceptance');

  const before = readFileSync(join(repo, '.tuig/contract/acceptance.json'));
  const unknownTask = cli('contract', 'check', '--task', 'missing-task');
  assert.deepEqual(unknownTask.data.byRule, { task_invalid: 1, dangling_check: 1 });

  const taskDir = join(repo, '.tuig/tasks/oracle');
  mkdirSync(join(taskDir, 'tests-hidden'), { recursive: true });
  const bytes = Buffer.from('def test_oracle(): assert True\n');
  writeFileSync(join(taskDir, 'tests-hidden', 'test_oracle.py'), bytes);
  writeFileSync(
    join(taskDir, 'task.json'),
    JSON.stringify({
      id: 'oracle',
      oracleReviewed: true,
      oracle: {
        framework: 'pytest',
        hidden: 'tests-hidden/test_oracle.py',
        sha256: { hidden: createHash('sha256').update(bytes).digest('hex') },
        checks: ['hidden-acceptance'],
      },
      timeouts: { hiddenSec: 2 },
    }),
  );
  const pass = cli('contract', 'check', '--task', 'oracle');
  assert.equal(pass.status, 'ok', JSON.stringify(pass));
  assert.equal(pass.exitCode, 0);
  assert.equal(pass.data.result, 'pass');
  assert.equal(pass.data.counts.hiddenChecks, 1);
  // The gate is read-only.
  assert.deepEqual(readFileSync(join(repo, '.tuig/contract/acceptance.json')), before);

  writeFileSync(join(taskDir, 'task.json'), '{');
  assert.deepEqual(cli('contract', 'check', '--task', 'oracle').data.byRule, {
    task_invalid: 1,
    dangling_check: 1,
  });

  const usage = cli('contract', 'check', '--task', '../escape');
  assert.equal(usage.error.code, 'TUIG_E_USAGE');
  assert.equal(cli('checks', '--task', 'oracle').error.code, 'TUIG_E_USAGE');
  assert.equal(cli('contract', 'check', 'extra').error.code, 'TUIG_E_USAGE');
});

test('CLI: no contract is a distinct not-applicable result', (t) => {
  const { cli } = cliRepo(t, { contract: false });
  const result = cli('contract', 'check');
  assert.equal(result.status, 'ok');
  assert.equal(result.exitCode, 0);
  assert.equal(result.data.result, 'not_applicable');
  assert.match(result.next_action, /Not applicable/);
});

test('CLI: unusable checks configuration fails closed', (t) => {
  const { repo, cli } = cliRepo(t);
  writeFileSync(join(repo, '.tuig/checks.json'), '{');
  const result = cli('contract', 'check');
  assert.equal(result.status, 'error');
  assert.deepEqual(result.data.byRule, { checks_invalid: 1 });
});

test('wrong-case .tuig or checks.json fails closed in the shared loader and the gate on every platform', (t) => {
  const { repo } = planted(t);
  const named = 'must be named exactly .tuig/checks.json (names are case-sensitive)';
  // A correctly named file loads unchanged.
  assert.deepEqual(
    loadChecks(repo).map((check) => check.name),
    ['tests', 'lint'],
  );
  assert.deepEqual(loadVisibleChecks(repo), { checks: ['tests', 'lint'], findings: [] });
  for (const [from, to] of [
    ['.tuig/checks.json', '.tuig/Checks.json'],
    ['.tuig', '.TUIG'],
  ]) {
    renameSync(join(repo, from), join(repo, to));
    try {
      assert.throws(() => loadChecks(repo), {
        code: 'TUIG_E_CONFIG',
        message: CHECKS_NAME_MISMATCH,
      });
      assert.deepEqual(loadVisibleChecks(repo), {
        checks: undefined,
        findings: [{ rule: 'checks_invalid', file: '.tuig/checks.json', message: named }],
      });
    } finally {
      renameSync(join(repo, to), join(repo, from));
    }
  }
  // A missing file keeps its not-found error, so callers still report it as unconfigured.
  rmSync(join(repo, '.tuig/checks.json'));
  assert.throws(() => loadChecks(repo), { code: 'ENOENT' });
  assert.equal(loadVisibleChecks(repo).findings[0].message, 'is missing, unreadable or invalid');
});

test('CLI: a wrong-case checks file fails closed for tuig checks and contract check', (t) => {
  const { repo, cli } = cliRepo(t);
  const dir = join(repo, '.tuig');
  renameSync(join(dir, 'checks.json'), join(dir, 'Checks.json'));
  const checks = cli('checks');
  assert.equal(checks.status, 'error');
  assert.equal(checks.exitCode, 1);
  assert.equal(checks.error.code, 'TUIG_E_CONFIG');
  assert.equal(checks.next_action, checks.error.fix);
  const gate = cli('contract', 'check');
  assert.equal(gate.status, 'error');
  assert.equal(gate.error.code, 'TUIG_E_CONTRACT_CHECK');
  assert.deepEqual(gate.data.byRule, { checks_invalid: 1 });
  assert.match(gate.data.findings[0].message, /case-sensitive/);
  // A missing checks file is still reported as an unconfigured repository.
  rmSync(join(dir, 'Checks.json'));
  assert.equal(cli('checks').error.code, 'TUIG_E_UNCONFIGURED');
});

// Step 4.3 (ADR 0051): the same contracts fail without a matching human receipt.
test('CLI: contract check fails accepted requirements that have no human receipt', (t) => {
  const { cli } = cliRepo(t);
  rmSync(join(process.env.XDG_CONFIG_HOME, 'tuig', 'receipts.json'));
  const fail = cli('contract', 'check');
  assert.equal(fail.status, 'error');
  assert.equal(fail.error.code, 'TUIG_E_CONTRACT_CHECK');
  assert.equal(fail.next_action, fail.error.fix);
  assert.match(fail.next_action, /tuig contract accept/);
  assert.deepEqual(fail.data.byRule, { dangling_check: 1, unreceipted_acceptance: 2 });
  assert.deepEqual(
    fail.data.findings.filter((finding) => finding.rule === 'unreceipted_acceptance'),
    ['REQ-001', 'REQ-002'].map((id) => ({
      rule: 'unreceipted_acceptance',
      file: 'requirements.yaml',
      id,
      message: `accepted requirement has no human receipt; a human must review it and run tuig contract accept ${id}`,
    })),
  );
});

test('engine: receipts are checked only when a receipt store is given', (t) => {
  const { repo, hiddenChecks } = planted(t);
  const checks = ['tests', 'lint'];
  assert.equal(checkContract(repo, { checks, hiddenChecks }).result, 'pass');
  const store = { identity: { path: '/x', rootCommits: ['0'.repeat(40)] }, receipts: [] };
  const result = checkContract(repo, { checks, hiddenChecks, receipts: store });
  assert.deepEqual(result.byRule, { unreceipted_acceptance: 2 });
  assert.deepEqual(finalContractCheck(repo, repo, checks, hiddenChecks, store).byRule, {
    unreceipted_acceptance: 2,
  });
});
