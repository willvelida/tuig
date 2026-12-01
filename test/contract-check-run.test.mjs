import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Ajv } from 'ajv';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { readReceipts, receiptFile, recordContractReceipts } from '../dist/engine/receipts.js';
import { runCommand, showRun } from '../dist/cli/commands/run.js';
import { replayRun, comparable } from '../dist/cli/commands/replay.js';
import { detectSandbox } from '../dist/sandbox/index.js';

const envelopeCheck = new Ajv().compile(
  JSON.parse(readFileSync('schemas/envelope.schema.json', 'utf8')),
);
const eventCheck = new Ajv().compile(
  JSON.parse(readFileSync('schemas/events.schema.json', 'utf8')),
);
const usage = { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 };

const BRIEF = `# Fixture

## Goal

Fix the value.

## Scope

a.txt

## Out of scope

None.

## Decisions

None.
`;
const requirements = (statement) => `schema_version: 1
requirements:
  - id: REQ-001
    title: Fixed value
    statement: ${statement}
    status: accepted
    size: feature
    source: test
    as_of: 2026-12-01
    author: human:owner
    confidence: high
`;
const acceptance = (checks) =>
  JSON.stringify({
    schema_version: 1,
    criteria: [
      {
        id: 'AC-001',
        requirements: ['REQ-001'],
        description: 'Value fixed.',
        checks,
        passes: false,
      },
    ],
  });

/** Writes a contract whose single criterion names `checks`. */
function writeContract(repo, checks, statement = 'WHEN read THE SYSTEM SHALL return fixed.') {
  const dir = join(repo, '.tuig', 'contract');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'brief.md'), BRIEF);
  writeFileSync(join(dir, 'requirements.yaml'), requirements(statement));
  writeFileSync(join(dir, 'acceptance.json'), acceptance(checks));
  writeFileSync(join(dir, 'assumptions.yaml'), 'schema_version: 1\nassumptions: []\n');
  writeFileSync(join(dir, 'open-questions.yaml'), 'schema_version: 1\nquestions: []\n');
  writeFileSync(join(dir, 'progress.log'), '');
}

function fixture(t, { contract, ignoreContract = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tuig-contract-run-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'state');
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  });
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(['init', '-q']);
  writeFileSync(join(repo, 'a.txt'), 'broken');
  writeFileSync(join(repo, '.gitignore'), ignoreContract ? '.tuig/contract/\n' : '');
  initialize(repo);
  const configPath = join(repo, '.tuig/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.secretGate = 'off';
  config.sandbox = 'off';
  config.models = { ...config.models, adapter: 'replay', replayFile: 'responses.jsonl' };
  writeFileSync(configPath, JSON.stringify(config));
  const responses = [
    {
      message: null,
      toolCalls: [
        {
          id: 'e1',
          name: 'edit',
          arguments: { path: 'a.txt', search: 'broken', replace: 'fixed' },
        },
      ],
      usage,
      stopReason: 'tool_calls',
    },
    { message: 'done', toolCalls: [], usage, stopReason: 'stop' },
  ];
  writeFileSync(
    join(repo, 'responses.jsonl'),
    responses
      .map((response, step) => JSON.stringify({ type: 'model_response', data: { step, response } }))
      .join('\n') + '\n',
  );
  const argv = [
    process.execPath,
    '-e',
    'if(require("fs").readFileSync("a.txt","utf8")!=="fixed")process.exit(1)',
  ];
  writeFileSync(
    join(repo, '.tuig/checks.json'),
    JSON.stringify({ schema_version: 1, checks: [{ name: 'visible', argv, timeoutSec: 10 }] }),
  );
  if (contract) contract(repo);
  git(['add', '.']);
  if (contract && !ignoreContract) git(['add', '-f', '.tuig/contract']);
  git([
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@e.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'fixture',
  ]);
  trustRepository(repo);
  recordContractReceipts(repo);
  return { repo, git, config, configPath };
}

const run = (f, extra = {}) =>
  runCommand({
    cwd: f.repo,
    platform: 'linux',
    instruction: 'Fix a.txt.',
    interactive: false,
    ...extra,
  });
const events = (f, id) => showRun(id, f.repo).data.events;
const summary = (f, id) =>
  JSON.parse(readFileSync(join(f.repo, '.tuig', 'runs', id, 'summary.json'), 'utf8'));

async function assertReplays(f, id) {
  const replay = await replayRun(id, f.repo);
  assert.equal(replay.status, 'ok', JSON.stringify(replay));
  assert.equal(replay.data.verified, true);
  assert.deepEqual(comparable(replay.data.events), comparable(events(f, id)));
}

test('final validation: a passing contract is recorded and the run succeeds', async (t) => {
  const f = fixture(t, { contract: (repo) => writeContract(repo, ['visible']) });
  const r = await run(f);
  assert.ok(envelopeCheck(r), JSON.stringify(envelopeCheck.errors));
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.data.state, 'SUCCEEDED');
  assert.equal(r.data.contractCheck.result, 'pass');
  const recorded = events(f, r.data.id).filter((event) => event.type === 'contract_check');
  assert.equal(recorded.length, 1);
  assert.ok(eventCheck(recorded[0]), JSON.stringify(eventCheck.errors));
  assert.equal(recorded[0].data.result, 'pass');
  assert.equal(summary(f, r.data.id).contractCheck.result, 'pass');
  await assertReplays(f, r.data.id);
});

test('final validation: a broken contract fails the run', async (t) => {
  const f = fixture(t, {
    contract: (repo) => writeContract(repo, ['visible', 'missing-check'], 'The value is fixed.'),
  });
  const r = await run(f);
  assert.ok(envelopeCheck(r), JSON.stringify(envelopeCheck.errors));
  assert.equal(r.status, 'error');
  assert.equal(r.data.state, 'FAILED_VALIDATION');
  assert.equal(r.error.code, 'TUIG_E_CONTRACT_CHECK');
  assert.match(r.error.message, /2 finding/);
  assert.equal(r.next_action, r.error.fix);
  assert.equal(r.data.contractCheck.result, 'fail');
  assert.deepEqual(r.data.contractCheck.byRule, { ears_required: 1, dangling_check: 1 });
  const [event] = events(f, r.data.id).filter((item) => item.type === 'contract_check');
  assert.equal(event.data.result, 'fail');
  assert.ok(eventCheck(event));
  const end = events(f, r.data.id).find(
    (item) => item.type === 'state_transition' && item.data.to === 'FAILED_VALIDATION',
  );
  assert.equal(end.data.reason, 'Contract traceability check failed');
  assert.equal(summary(f, r.data.id).contractCheck.findingCount, 2);
  await assertReplays(f, r.data.id);
});

test('final validation: a malformed contract fails closed', async (t) => {
  const f = fixture(t, {
    contract: (repo) => {
      writeContract(repo, ['visible']);
      writeFileSync(join(repo, '.tuig/contract/acceptance.json'), '{ "schema_version": 1,');
    },
  });
  const r = await run(f);
  const transitions = r.data?.id
    ? events(f, r.data.id).filter((event) => event.type === 'state_transition')
    : [];
  const shown = JSON.stringify({ envelope: r, transitions });
  assert.equal(r.data?.state, 'FAILED_VALIDATION', shown);
  assert.deepEqual(r.data.contractCheck.byRule, { contract_invalid: 1 }, shown);
  assert.equal(r.data.contractCheck.findings[0].file, 'acceptance.json', shown);
});

test('final validation: deleting the contract in the worktree fails closed', async (t) => {
  // The repository has a contract the run's worktree lacks (here because it is ignored).
  const f = fixture(t, {
    contract: (repo) => writeContract(repo, ['visible']),
    ignoreContract: true,
  });
  const r = await run(f);
  assert.equal(existsSync(join(r.data.worktree, '.tuig/contract')), false);
  assert.equal(r.status, 'error');
  assert.equal(r.data.state, 'FAILED_VALIDATION');
  assert.deepEqual(r.data.contractCheck.byRule, { contract_missing: 1 });
  assert.equal(r.error.code, 'TUIG_E_CONTRACT_CHECK');
});

test('final validation: without a contract nothing is recorded and the outcome is unchanged', async (t) => {
  const f = fixture(t);
  const r = await run(f);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  assert.equal(r.data.state, 'SUCCEEDED');
  assert.equal(Object.hasOwn(r.data, 'contractCheck'), false);
  assert.equal(Object.hasOwn(summary(f, r.data.id), 'contractCheck'), false);
  assert.equal(
    events(f, r.data.id).some((event) => event.type === 'contract_check'),
    false,
  );
  await assertReplays(f, r.data.id);
});

test(
  'final validation: hidden-oracle check names count only for the run task that declares them',
  { skip: process.platform === 'win32', timeout: 120000 },
  async (t) => {
    const sandbox = detectSandbox();
    if (!sandbox) {
      assert.notEqual(process.env.TUIG_REQUIRE_SANDBOX, '1');
      t.skip('sandbox unavailable');
      return;
    }
    const bytes = Buffer.from('def test_oracle(): assert True\n');
    const f = fixture(t, {
      contract: (repo) => {
        writeContract(repo, ['visible', 'hidden-acceptance']);
        const task = join(repo, '.tuig', 'tasks', 'oracle');
        mkdirSync(join(task, 'tests-hidden'), { recursive: true });
        writeFileSync(join(task, 'tests-hidden', 'test_oracle.py'), bytes);
        writeFileSync(join(task, 'instruction.md'), 'Fix a.txt.');
        writeFileSync(
          join(task, 'task.json'),
          JSON.stringify({
            id: 'oracle',
            oracleReviewed: true,
            oracle: {
              framework: 'pytest',
              hidden: 'tests-hidden/test_oracle.py',
              sha256: { hidden: createHash('sha256').update(bytes).digest('hex') },
              checks: ['hidden-acceptance'],
            },
            timeouts: { hiddenSec: 5 },
          }),
        );
        writeFileSync(
          join(repo, '.gitignore'),
          readFileSync(join(repo, '.gitignore'), 'utf8') + '.tuig/tasks/\n',
        );
      },
    });
    f.config.sandbox = 'auto';
    writeFileSync(f.configPath, JSON.stringify(f.config));
    f.git(['add', '.']);
    f.git([
      '-c',
      'user.name=T',
      '-c',
      'user.email=t@e.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'sandbox',
    ]);
    const bin = mkdtempSync('/var/tmp/tuig-contract-bin-');
    const oldPath = process.env.PATH;
    t.after(() => {
      process.env.PATH = oldPath;
      rmSync(bin, { recursive: true, force: true });
    });
    process.env.PATH = bin + delimiter + oldPath;
    writeFileSync(
      join(bin, 'python'),
      '#!' +
        process.execPath +
        "\nrequire('fs').writeFileSync(process.argv.find(a=>a.startsWith('--junitxml=')).slice('--junitxml='.length),'<testsuite tests=\"1\"><testcase name=\"oracle\"/></testsuite>');\n",
    );
    chmodSync(join(bin, 'python'), 0o755);
    const named = await runCommand({ cwd: f.repo, taskId: 'oracle', interactive: false });
    assert.equal(named.data.state, 'SUCCEEDED', JSON.stringify(named));
    assert.equal(named.data.contractCheck.result, 'pass');
    assert.equal(named.data.contractCheck.counts.hiddenChecks, 1);
    assert.equal(named.data.taskVerdict.verdict, 'pass');
    const order = events(f, named.data.id)
      .map((event) => event.type)
      .filter((type) => ['contract_check', 'oracle_result'].includes(type));
    assert.deepEqual(order, ['contract_check', 'oracle_result']);
    await assertReplays(f, named.data.id);
    const instruction = await runCommand({
      cwd: f.repo,
      instruction: 'Fix a.txt.',
      interactive: false,
    });
    assert.equal(instruction.data.state, 'FAILED_VALIDATION');
    assert.deepEqual(instruction.data.contractCheck.findings, [
      {
        rule: 'dangling_check',
        file: 'acceptance.json',
        id: 'AC-001',
        ref: 'hidden-acceptance',
        message:
          'names a check that is neither in .tuig/checks.json nor declared by the task hidden oracle',
      },
    ]);
  },
);

// Step 4.3 (ADR 0051): the same contracts fail without a matching human receipt.
test('final validation: an accepted requirement without a receipt fails the run', async (t) => {
  const f = fixture(t, { contract: (repo) => writeContract(repo, ['visible']) });
  rmSync(receiptFile());
  const r = await run(f);
  assert.ok(envelopeCheck(r), JSON.stringify(envelopeCheck.errors));
  assert.equal(r.status, 'error');
  assert.equal(r.data.state, 'FAILED_VALIDATION');
  assert.equal(r.error.code, 'TUIG_E_CONTRACT_CHECK');
  assert.equal(r.next_action, r.error.fix);
  assert.deepEqual(r.data.contractCheck.byRule, { unreceipted_acceptance: 1 });
  assert.equal(
    r.data.contractCheck.findings[0].message,
    'accepted requirement has no human receipt; a human must review it and run tuig contract accept REQ-001',
  );
  const [event] = events(f, r.data.id).filter((item) => item.type === 'contract_check');
  assert.ok(eventCheck(event), JSON.stringify(eventCheck.errors));
  assert.equal(event.data.result, 'fail');
  await assertReplays(f, r.data.id);
});

test('final validation: receipts bound to another repository identity do not count', async (t) => {
  const f = fixture(t, { contract: (repo) => writeContract(repo, ['visible']) });
  const file = receiptFile();
  const receipts = readReceipts(file).map((receipt) => ({
    ...receipt,
    repository: { ...receipt.repository, path: receipt.repository.path + '-clone' },
  }));
  writeFileSync(file, JSON.stringify({ schema_version: 1, receipts }));
  const r = await run(f);
  assert.equal(r.data.state, 'FAILED_VALIDATION');
  assert.deepEqual(r.data.contractCheck.byRule, { unreceipted_acceptance: 1 });
  assert.match(r.data.contractCheck.findings[0].message, /only for a different repository/);
});
