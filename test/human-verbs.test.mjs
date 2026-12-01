import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { Ajv } from 'ajv';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { loadContract } from '../dist/engine/contract.js';
import { repositoryIdentity } from '../dist/engine/repository-state.js';
import {
  answerHash,
  canonicalJson,
  loadReceiptStore,
  readReceipts,
  receiptFile,
  requirementHash,
} from '../dist/engine/receipts.js';
import { gateApproved, literal } from '../dist/engine/human-verbs.js';
import { gateStatusCommand, humanOptIn, humanVerbCommand } from '../dist/cli/commands/human.js';
import { contractCheckCommand } from '../dist/cli/commands/contract.js';
import { HUMAN_OPT_IN_ENV, withoutHumanOptIns } from '../dist/engine/human-env.js';
import { minimalEnv, runProcess } from '../dist/runner/tools/run.js';
import { search, searchEnv } from '../dist/runner/tools/search.js';
import { TOOL_SCHEMAS } from '../dist/runner/tools/index.js';
import { detectSandbox } from '../dist/sandbox/index.js';

const envelopeCheck = new Ajv().compile(
  JSON.parse(readFileSync('schemas/envelope.schema.json', 'utf8')),
);

const BRIEF = `# Fixture

## Goal

Export invoices.

## Scope

Exports.

## Out of scope

None.

## Decisions

None.
`;
const REQUIREMENTS = `schema_version: 1
# Requirements reviewed with the owner.
requirements:
  - id: REQ-001
    title: Monthly CSV export
    statement: WHEN a user requests a month THE SYSTEM SHALL return CSV.
    status: proposed # agent discovery
    size: feature
    source: agent discovery of src/export.ts
    as_of: 2026-12-01
    author: agent:tuig
    confidence: medium
  - id: REQ-002
    title: Escaped
    statement: "Hidden \\e[2J text"
    status: proposed
    source: review call
    as_of: 2026-12-01
    author: agent:tuig
    confidence: low
`;
const ACCEPTANCE = JSON.stringify({
  schema_version: 1,
  criteria: [
    {
      id: 'AC-001',
      requirements: ['REQ-001', 'REQ-002'],
      description: 'Export works.',
      checks: ['tests'],
      passes: false,
    },
  ],
});
const QUESTIONS = `schema_version: 1
questions:
  # Raised during discovery.
  - id: OQ-001
    question: Which time zone do stored invoices use?
    status: open
    related: [REQ-001]
    source: review call
    as_of: 2026-12-01
    author: agent:tuig
`;
const PROGRESS_EVENT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z human:[A-Za-z0-9._-]+ decision human-receipt (accepted|rejected|answered|approved) (REQ-\d{3}|OQ-\d{3}|G[1-4]) sha256=[0-9a-f]{64} via=(interactive|TUIG_HUMAN_CI) receipt=[0-9a-f-]{36}$/;

function humanRepo(t, name = 'repo') {
  const dir = mkdtempSync(join(tmpdir(), 'tuig-human-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state');
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = state;
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  });
  const repo = join(dir, name);
  mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git('init', '-q');
  initialize(repo);
  writeFileSync(
    join(repo, '.tuig/checks.json'),
    JSON.stringify({ schema_version: 1, checks: [{ name: 'tests', argv: ['npm', 'test'] }] }),
  );
  const contract = join(repo, '.tuig', 'contract');
  mkdirSync(contract, { recursive: true });
  writeFileSync(join(contract, 'brief.md'), BRIEF);
  writeFileSync(join(contract, 'requirements.yaml'), REQUIREMENTS);
  writeFileSync(join(contract, 'acceptance.json'), ACCEPTANCE);
  writeFileSync(join(contract, 'assumptions.yaml'), 'schema_version: 1\nassumptions: []\n');
  writeFileSync(join(contract, 'open-questions.yaml'), QUESTIONS);
  writeFileSync(join(contract, 'progress.log'), '');
  git('add', '-A');
  git('add', '-f', '.tuig');
  git(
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
  trustRepository(repo);
  const env = { ...process.env, XDG_CONFIG_HOME: state, TUIG_OUTPUT: 'json' };
  delete env.TUIG_HUMAN_CI;
  delete env.TUIG_TRUST_CI;
  const cli = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [resolve('dist/main.js'), ...args], {
      cwd: repo,
      env: { ...env, ...extra },
      encoding: 'utf8',
    });
    const value = JSON.parse(r.stdout);
    assert.ok(envelopeCheck(value), JSON.stringify(envelopeCheck.errors));
    return { ...value, exitCode: r.status, stderr: r.stderr };
  };
  // In-process calls of the same command functions, with the non-interactive opt-in.
  const human = async ([verb, operation, id, answer]) => {
    const request =
      verb === 'gate'
        ? { verb: 'approve', gate: id }
        : operation === 'answer'
          ? { verb: 'answer', id, answer }
          : { verb: operation, id };
    const value = await humanVerbCommand(request, {
      cwd: repo,
      env: { ...env, TUIG_HUMAN_CI: '1' },
    });
    assert.ok(envelopeCheck(value), JSON.stringify(envelopeCheck.errors));
    return value;
  };
  const checked = (value) => {
    assert.ok(envelopeCheck(value), JSON.stringify(envelopeCheck.errors));
    return value;
  };
  const check = () => checked(contractCheckCommand(repo));
  const status = () => checked(gateStatusCommand(repo));
  const file = (name) => join(contract, name);
  const read = (name) => readFileSync(file(name), 'utf8');
  const edit = (name, search, replace) => {
    const text = read(name);
    assert.equal(text.split(search).length, 2, search);
    writeFileSync(file(name), text.replace(search, replace));
  };
  const snapshot = () =>
    Object.fromEntries(readdirSync(contract).map((entry) => [entry, read(entry)]));
  const receipts = () => readReceipts(join(state, 'tuig', 'receipts.json'));
  return {
    dir,
    repo,
    state,
    contract,
    cli,
    human,
    check,
    status,
    read,
    edit,
    snapshot,
    receipts,
    env,
  };
}

const fakeTerminal = (answer, onQuestion) => {
  const shown = [];
  return {
    shown,
    write: (text) => shown.push(text),
    question: async (prompt) => {
      shown.push(prompt);
      onQuestion?.();
      return answer;
    },
  };
};

test('AC1: an agent-written accepted with no receipt fails the gate', async (t) => {
  const h = humanRepo(t);
  // The agent writes accepted directly into requirements.yaml.
  h.edit('requirements.yaml', 'status: proposed # agent discovery', 'status: accepted');
  const fail = h.cli(['contract', 'check']);
  assert.equal(fail.status, 'error');
  assert.equal(fail.exitCode, 1);
  assert.equal(fail.error.code, 'TUIG_E_CONTRACT_CHECK');
  assert.equal(fail.next_action, fail.error.fix);
  assert.deepEqual(fail.data.findings, [
    {
      rule: 'unreceipted_acceptance',
      file: 'requirements.yaml',
      id: 'REQ-001',
      message:
        'accepted requirement has no human receipt; a human must review it and run tuig contract accept REQ-001',
    },
  ]);
  // A human acceptance writes the receipt, and the same status then passes.
  assert.equal((await h.human(['contract', 'accept', 'REQ-001'])).status, 'ok');
  const pass = h.check();
  assert.equal(pass.status, 'ok', JSON.stringify(pass));
  assert.equal(pass.data.result, 'pass');
});

test("AC2: editing a requirement's text invalidates its receipt", async (t) => {
  const h = humanRepo(t);
  assert.equal((await h.human(['contract', 'accept', 'REQ-001'])).status, 'ok');
  assert.equal(h.check().data.result, 'pass');
  const changed =
    'accepted requirement content changed after the human receipt; a human must review it and run tuig contract accept REQ-001';
  for (const [search, replace] of [
    ['THE SYSTEM SHALL return CSV.', 'THE SYSTEM SHALL return CSV or JSON.'],
    ['title: Monthly CSV export', 'title: Monthly export'],
    ['    size: feature\n', ''],
    ['    size: feature\n', '    size: feature\n    rationale: Added later.\n'],
  ]) {
    const before = h.read('requirements.yaml');
    h.edit('requirements.yaml', search, replace);
    const result = h.check();
    assert.equal(result.status, 'error', search);
    assert.deepEqual(
      result.data.findings.map((finding) => [finding.rule, finding.id, finding.message]),
      [['unreceipted_acceptance', 'REQ-001', changed]],
      search,
    );
    writeFileSync(join(h.contract, 'requirements.yaml'), before);
    assert.equal(h.check().data.result, 'pass', 'restored ' + search);
  }
  // Provenance is not bound: it records origin, not the agreed content (ADR 0051).
  h.edit('requirements.yaml', 'confidence: medium', 'confidence: high');
  h.edit('requirements.yaml', 'source: agent discovery of src/export.ts', 'source: owner');
  assert.equal(h.check().data.result, 'pass');
  // Re-accepting the edited text restores the gate.
  h.edit('requirements.yaml', 'return CSV.', 'return CSV files.');
  assert.equal(h.check().status, 'error');
  assert.equal((await h.human(['contract', 'accept', 'REQ-001'])).status, 'ok');
  assert.equal(h.check().data.result, 'pass');
});

test('AC3: non-interactive use (CI) refuses without exactly TUIG_HUMAN_CI=1', async (t) => {
  const h = humanRepo(t);
  const before = h.snapshot();
  const verbs = [
    ['contract', 'accept', 'REQ-001'],
    ['contract', 'reject', 'REQ-001'],
    ['contract', 'answer', 'OQ-001', 'UTC.'],
    ['gate', 'approve', 'G1'],
  ];
  const refused = [
    {},
    { TUIG_HUMAN_CI: '0' },
    { TUIG_HUMAN_CI: 'true' },
    { TUIG_HUMAN_CI: 'yes' },
    { TUIG_HUMAN_CI: '1 ' },
    { TUIG_HUMAN_CI: ' 1' },
    { TUIG_HUMAN_CI: '01' },
    { TUIG_HUMAN_CI: '' },
    // Repository trust's opt-in is a different decision and authorises nothing here.
    { TUIG_TRUST_CI: '1' },
  ];
  for (const [index, args] of verbs.entries())
    for (const extra of index === 0
      ? refused
      : [{}, { TUIG_HUMAN_CI: 'true' }, { TUIG_TRUST_CI: '1' }]) {
      // Spawned with pipes, so stdin and stderr are not terminals.
      const r = h.cli(args, extra);
      const label = args.join(' ') + ' ' + JSON.stringify(extra);
      assert.equal(r.status, 'error', label);
      assert.equal(r.exitCode, 1, label);
      assert.equal(r.command, args.slice(0, 2).join(' '), label);
      assert.equal(r.error.code, 'TUIG_E_HUMAN_REQUIRED', label);
      assert.equal(r.next_action, r.error.fix, label);
      assert.match(r.next_action, /TUIG_HUMAN_CI=1 \(exactly\)/);
      assert.equal(r.stderr, '', label);
    }
  assert.deepEqual(h.snapshot(), before);
  assert.equal(existsSync(join(h.state, 'tuig', 'receipts.json')), false);
  // The opt-in predicate is exact.
  for (const value of ['0', 'true', '1 ', ' 1', '', '01', 'TRUE'])
    assert.equal(humanOptIn({ TUIG_HUMAN_CI: value }), false, value);
  assert.equal(humanOptIn({}), false);
  assert.equal(humanOptIn({ TUIG_HUMAN_CI: '1' }), true);
  // Exactly 1 is accepted and recorded as non-interactive.
  const ok = h.cli(['contract', 'accept', 'REQ-001'], { TUIG_HUMAN_CI: '1' });
  assert.equal(ok.status, 'ok', JSON.stringify(ok));
  assert.equal(ok.data.receipt.via, 'TUIG_HUMAN_CI');
  assert.equal(h.receipts()[0].via, 'TUIG_HUMAN_CI');
});

test('AC3: without a terminal the in-process verb refuses before reading anything', async (t) => {
  const h = humanRepo(t);
  const before = h.snapshot();
  for (const env of [
    { XDG_CONFIG_HOME: h.state },
    { XDG_CONFIG_HOME: h.state, TUIG_HUMAN_CI: '2' },
  ]) {
    const r = await humanVerbCommand(
      { verb: 'accept', id: 'REQ-001' },
      { cwd: h.repo, env, terminal: null },
    );
    assert.equal(r.status, 'error');
    assert.equal(r.error.code, 'TUIG_E_HUMAN_REQUIRED');
  }
  assert.deepEqual(h.snapshot(), before);
  assert.equal(existsSync(join(h.state, 'tuig', 'receipts.json')), false);
});

test('AC4: each human verb records an event', async (t) => {
  const h = humanRepo(t);
  const steps = [
    [['contract', 'accept', 'REQ-001'], 'accepted', 'REQ-001'],
    [['contract', 'reject', 'REQ-002'], 'rejected', 'REQ-002'],
    [['contract', 'answer', 'OQ-001', 'UTC, see db/schema.sql.'], 'answered', 'OQ-001'],
    [['gate', 'approve', 'G1'], 'approved', 'G1'],
    [['gate', 'approve', 'G2'], 'approved', 'G2'],
    [['gate', 'approve', 'G3'], 'approved', 'G3'],
    [['gate', 'approve', 'G4'], 'approved', 'G4'],
  ];
  for (const [index, [args, decision, id]] of steps.entries()) {
    // Through the real CLI, so each verb's argv wiring is covered.
    const r = h.cli(args, { TUIG_HUMAN_CI: '1' });
    assert.equal(r.status, 'ok', JSON.stringify(r));
    assert.equal(r.command, args.slice(0, 2).join(' '));
    // The event: one new progress.log line in the defined format.
    const lines = h.read('progress.log').split('\n').filter(Boolean);
    assert.equal(lines.length, index + 1, args.join(' '));
    const line = lines.at(-1);
    assert.match(line, PROGRESS_EVENT);
    assert.equal(line, r.data.progressEvent);
    // The authoritative record: one new user-level receipt matching the event.
    const receipts = h.receipts();
    assert.equal(receipts.length, index + 1);
    const receipt = receipts.at(-1);
    assert.deepEqual(receipt, r.data.receipt);
    assert.equal(receipt.decision, decision);
    assert.equal(receipt.id, id);
    assert.ok(line.includes(' receipt=' + receipt.receipt));
    assert.ok(line.includes(' sha256=' + receipt.sha256 + ' '));
    assert.ok(line.startsWith(receipt.at + ' ' + receipt.author + ' '));
    assert.deepEqual(receipt.repository, repositoryIdentity(h.repo));
    // The contract still loads after every write.
    loadContract(h.repo);
  }
  const contract = loadContract(h.repo);
  assert.equal(contract.requirements[0].status, 'accepted');
  assert.equal(contract.requirements[1].status, 'rejected');
  assert.equal(contract.openQuestions[0].status, 'answered');
  assert.equal(contract.openQuestions[0].answer, 'UTC, see db/schema.sql.');
  // Human verbs never set passes.
  assert.equal(contract.acceptance[0].passes, false);
  // Provenance is kept: the text author stays as written; the human is in the receipt and event.
  assert.equal(contract.requirements[0].author, 'agent:tuig');
  assert.equal(contract.requirements[0].source, 'agent discovery of src/export.ts');
});

test('interactive: shows the repository identity and exact item, and writes only after y', async (t) => {
  const h = humanRepo(t);
  const env = { XDG_CONFIG_HOME: h.state };
  const before = h.snapshot();
  const identity = repositoryIdentity(h.repo);
  for (const answer of ['', 'n', 'yes', 'Y es']) {
    const terminal = fakeTerminal(answer);
    const r = await humanVerbCommand(
      { verb: 'accept', id: 'REQ-002' },
      { cwd: h.repo, env, terminal, author: 'human:owner' },
    );
    assert.equal(r.status, 'error', answer);
    assert.equal(r.error.code, 'TUIG_E_HUMAN_DECLINED');
    assert.equal(r.next_action, r.error.fix);
    const shown = terminal.shown.join('');
    assert.ok(shown.includes('Repository: ' + identity.path));
    assert.ok(shown.includes('Root commits: ' + identity.rootCommits.join(', ')));
    assert.ok(shown.includes('  id: "REQ-002"'));
    assert.ok(shown.includes('  title: "Escaped"'));
    // Exact text, with the terminal escape sequence shown inert instead of interpreted.
    assert.ok(shown.includes('  statement: "Hidden \\u001b[2J text"'), shown);
    assert.equal(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(shown), false);
    const requirement = loadContract(h.repo).requirements[1];
    assert.ok(shown.includes('Content sha256: ' + requirementHash(requirement)));
    assert.ok(shown.endsWith('Accept REQ-002 as shown? [y/N] '));
  }
  assert.deepEqual(h.snapshot(), before);
  assert.equal(existsSync(join(h.state, 'tuig', 'receipts.json')), false);
  for (const answer of ['y', ' Y\n']) {
    const r = await humanVerbCommand(
      { verb: 'accept', id: 'REQ-002' },
      { cwd: h.repo, env, terminal: fakeTerminal(answer), author: 'human:owner' },
    );
    assert.equal(r.status, 'ok', JSON.stringify(r));
    assert.equal(r.data.receipt.via, 'interactive');
    assert.equal(r.data.receipt.author, 'human:owner');
  }
  assert.match(h.read('progress.log'), / human:owner decision human-receipt accepted REQ-002 /);
  // Answers and gates show the raw question and answer, and the full covered contract state.
  const answer = fakeTerminal('y');
  await humanVerbCommand(
    { verb: 'answer', id: 'OQ-001', answer: 'UTC.\u202eevil' },
    { cwd: h.repo, env, terminal: answer },
  );
  const answerText = answer.shown.join('');
  assert.ok(answerText.includes('  question: "Which time zone do stored invoices use?"'));
  assert.ok(answerText.includes('  answer: "UTC.\\u202eevil"'));
  const gate = fakeTerminal('y');
  await humanVerbCommand({ verb: 'approve', gate: 'G2' }, { cwd: h.repo, env, terminal: gate });
  const gateText = gate.shown.join('');
  assert.match(gateText, /approve gate G2 \(ambiguity resolved\)/);
  assert.ok(gateText.includes('"question": "Which time zone do stored invoices use?"'));
  assert.ok(gateText.includes('"answer": "UTC.\\u202eevil"'));
  assert.equal(literal('a\u009bb'), '"a\\u009bb"');
});

test('interactive: a contract change while waiting for confirmation writes nothing', async (t) => {
  const h = humanRepo(t);
  const terminal = fakeTerminal('y', () =>
    h.edit('requirements.yaml', 'return CSV.', 'return anything.'),
  );
  const r = await humanVerbCommand(
    { verb: 'accept', id: 'REQ-001' },
    { cwd: h.repo, env: { XDG_CONFIG_HOME: h.state }, terminal },
  );
  assert.equal(r.status, 'error');
  assert.equal(r.error.code, 'TUIG_E_CONTRACT_CHANGED');
  assert.equal(existsSync(join(h.state, 'tuig', 'receipts.json')), false);
  assert.match(h.read('requirements.yaml'), /status: proposed # agent discovery/);
  assert.equal(h.read('progress.log'), '');
});

test('receipts for a different repository identity are rejected', async (t) => {
  const h = humanRepo(t);
  assert.equal((await h.human(['contract', 'accept', 'REQ-001'])).status, 'ok');
  assert.equal(h.check().data.result, 'pass');
  // A copy has the same root commit and identical contract text, but a different path.
  const copy = join(h.dir, 'copy');
  cpSync(h.repo, copy, { recursive: true });
  trustRepository(copy);
  const r = spawnSync(process.execPath, [resolve('dist/main.js'), 'contract', 'check'], {
    cwd: copy,
    env: h.env,
    encoding: 'utf8',
  });
  const value = JSON.parse(r.stdout);
  assert.equal(value.status, 'error');
  assert.deepEqual(value.data.findings, [
    {
      rule: 'unreceipted_acceptance',
      file: 'requirements.yaml',
      id: 'REQ-001',
      message:
        'accepted requirement has human receipts only for a different repository; a human must review it and run tuig contract accept REQ-001',
    },
  ]);
  // A receipt whose root commits differ is rejected too.
  const file = join(h.state, 'tuig', 'receipts.json');
  const receipts = readReceipts(file).map((receipt) => ({
    ...receipt,
    repository: { ...receipt.repository, rootCommits: ['f'.repeat(40)] },
  }));
  writeFileSync(file, JSON.stringify({ schema_version: 1, receipts }));
  assert.match(h.check().data.findings[0].message, /only for a different repository/);
});

test('reject writes a receipt and event; a later rejection outranks an earlier acceptance', async (t) => {
  const h = humanRepo(t);
  assert.equal((await h.human(['contract', 'accept', 'REQ-001'])).status, 'ok');
  const r = await h.human(['contract', 'reject', 'REQ-001']);
  assert.equal(r.status, 'ok');
  assert.equal(r.data.changedFile, '.tuig/contract/requirements.yaml');
  assert.match(h.read('requirements.yaml'), /status: rejected # agent discovery/);
  // Rejected status needs no receipt for the gate.
  assert.equal(h.check().data.result, 'pass');
  // The agent flips it back to accepted: the earlier accept receipt no longer counts.
  h.edit('requirements.yaml', 'status: rejected', 'status: accepted');
  assert.equal(
    h.check().data.findings[0].message,
    'accepted requirement latest human receipt records rejected; a human must review it and run tuig contract accept REQ-001',
  );
  // Accepting an already accepted item re-affirms it without editing the file.
  const again = await h.human(['contract', 'accept', 'REQ-001']);
  assert.equal(again.data.changedFile, null);
  assert.equal(h.check().data.result, 'pass');
});

test('answer records the answer; an agent-written or edited answer fails the gate', async (t) => {
  const h = humanRepo(t);
  h.edit('open-questions.yaml', 'status: open', 'status: answered\n    answer: Agent guess.');
  const agent = h.check();
  assert.deepEqual(agent.data.findings, [
    {
      rule: 'unreceipted_answer',
      file: 'open-questions.yaml',
      id: 'OQ-001',
      message:
        'answered question has no human receipt; a human must run tuig contract answer OQ-001 <answer>',
    },
  ]);
  const r = await h.human(['contract', 'answer', 'OQ-001', 'UTC: "quoted" # not a comment']);
  assert.equal(r.status, 'ok', JSON.stringify(r));
  const question = loadContract(h.repo).openQuestions[0];
  assert.equal(question.answer, 'UTC: "quoted" # not a comment');
  assert.equal(r.data.receipt.sha256, answerHash(question));
  assert.equal(h.check().data.result, 'pass');
  assert.match(h.read('open-questions.yaml'), /# Raised during discovery\./);
  // Editing the answer or the question text afterwards invalidates the receipt.
  h.edit('open-questions.yaml', '# not a comment', '# edited');
  assert.match(h.check().data.findings[0].message, /content changed/);
});

test('gate approve and gate status: missing, approved, stale; status is read-only', async (t) => {
  const h = humanRepo(t);
  const before = h.snapshot();
  const status = h.status();
  assert.equal(status.status, 'ok');
  assert.deepEqual(
    status.data.gates.map((gate) => [gate.gate, gate.name, gate.status]),
    [
      ['G1', 'scope', 'missing'],
      ['G2', 'ambiguity resolved', 'missing'],
      ['G3', 'plan approved', 'missing'],
      ['G4', 'result review', 'missing'],
    ],
  );
  assert.match(status.next_action, /Not approved: G1, G2, G3, G4/);
  assert.deepEqual(h.snapshot(), before);
  const approve = await h.human(['gate', 'approve', 'G2']);
  assert.equal(approve.status, 'ok');
  assert.equal(approve.data.changedFile, null);
  const approved = h.status().data.gates.find((gate) => gate.gate === 'G2');
  assert.equal(approved.status, 'approved');
  assert.equal(approved.approval.via, 'TUIG_HUMAN_CI');
  assert.equal(approved.sha256, approve.data.receipt.sha256);
  const store = loadReceiptStore(h.repo, receiptFile({ XDG_CONFIG_HOME: h.state }));
  assert.equal(gateApproved(h.repo, 'G2', store), true);
  assert.equal(gateApproved(h.repo, 'G1', store), false);
  // Progress events do not change what a gate covers; any contract change does.
  h.edit('assumptions.yaml', 'assumptions: []', 'assumptions: [] # reviewed');
  assert.equal(h.status().data.gates[1].status, 'approved');
  h.edit('acceptance.json', 'Export works.', 'Export works well.');
  assert.equal(h.status().data.gates[1].status, 'stale');
  assert.equal(
    gateApproved(h.repo, 'G2', loadReceiptStore(h.repo, receiptFile({ XDG_CONFIG_HOME: h.state }))),
    false,
  );
  for (const gate of ['G5', 'g1', 'G0', 'scope']) {
    const bad = await h.human(['gate', 'approve', gate]);
    assert.equal(bad.error.code, 'TUIG_E_USAGE', gate);
  }
  assert.equal(h.cli(['gate', 'status', 'extra']).error.code, 'TUIG_E_USAGE');
});

test('verbs fail closed on an invalid contract, unknown IDs, bad answers and untrusted repositories', async (t) => {
  const h = humanRepo(t);
  writeFileSync(join(h.contract, 'acceptance.json'), '{');
  const before = h.snapshot();
  for (const args of [
    ['contract', 'accept', 'REQ-001'],
    ['contract', 'answer', 'OQ-001', 'UTC.'],
    ['gate', 'approve', 'G1'],
  ]) {
    const r = await h.human(args);
    assert.equal(r.status, 'error');
    assert.equal(r.error.code, 'TUIG_E_CONTRACT');
    assert.match(r.error.message, /acceptance\.json/);
  }
  assert.equal(h.status().error.code, 'TUIG_E_CONTRACT');
  assert.deepEqual(h.snapshot(), before);
  writeFileSync(join(h.contract, 'acceptance.json'), ACCEPTANCE);
  assert.equal(
    (await h.human(['contract', 'accept', 'REQ-999'])).error.code,
    'TUIG_E_CONTRACT_ITEM',
  );
  assert.equal((await h.human(['contract', 'accept', 'OQ-001'])).error.code, 'TUIG_E_USAGE');
  assert.equal((await h.human(['contract', 'answer', 'OQ-001', '   '])).error.code, 'TUIG_E_USAGE');
  assert.equal(
    (await h.human(['contract', 'answer', 'OQ-001', 'x'.repeat(4001)])).error.code,
    'TUIG_E_USAGE',
  );
  assert.equal(h.cli(['contract', 'accept'], { TUIG_HUMAN_CI: '1' }).error.code, 'TUIG_E_USAGE');
  assert.equal(
    h.cli(['contract', 'answer', 'OQ-001'], { TUIG_HUMAN_CI: '1' }).error.code,
    'TUIG_E_USAGE',
  );
  assert.equal(existsSync(join(h.state, 'tuig', 'receipts.json')), false);
  rmSync(join(h.state, 'tuig', 'trusted.json'));
  const untrusted = await h.human(['contract', 'accept', 'REQ-001']);
  assert.equal(untrusted.status, 'unconfigured');
  assert.equal(untrusted.error.code, 'TUIG_E_UNTRUSTED');
});

test('receipt state: user-level, preserved, and fails closed when unusable', async (t) => {
  const h = humanRepo(t);
  const file = join(h.state, 'tuig', 'receipts.json');
  assert.equal(receiptFile({ XDG_CONFIG_HOME: h.state }), file);
  assert.equal((await h.human(['contract', 'accept', 'REQ-001'])).status, 'ok');
  assert.equal((await h.human(['contract', 'accept', 'REQ-002'])).status, 'ok');
  const [first, second] = h.receipts();
  assert.equal(first.id, 'REQ-001');
  assert.equal(second.id, 'REQ-002');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  // Nothing in the repository carries receipt authority.
  const tracked = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'status', '--short'], {
    cwd: h.repo,
    encoding: 'utf8',
  }).stdout;
  assert.equal(/receipt/i.test(tracked), false, tracked);
  // An unusable store: the verbs refuse before writing, and the gate fails closed.
  for (const bad of ['{', '{"schema_version":1,"receipts":[{"kind":"requirement"}]}']) {
    writeFileSync(file, bad);
    const before = h.snapshot();
    const verb = await h.human(['contract', 'reject', 'REQ-001']);
    assert.equal(verb.status, 'error');
    assert.equal(verb.error.code, 'TUIG_E_RECEIPT');
    assert.equal(verb.next_action, verb.error.fix);
    assert.deepEqual(h.snapshot(), before);
    const gate = h.check();
    assert.deepEqual(gate.data.byRule, { unreceipted_acceptance: 2 });
    assert.match(gate.data.findings[0].message, /cannot be verified/);
    assert.equal(h.status().error.code, 'TUIG_E_RECEIPT');
  }
});

test(
  'receipt state: a symlinked store is refused',
  { skip: process.platform === 'win32' },
  async (t) => {
    const h = humanRepo(t);
    const file = join(h.state, 'tuig', 'receipts.json');
    const target = join(h.dir, 'elsewhere.json');
    writeFileSync(target, JSON.stringify({ schema_version: 1, receipts: [] }));
    symlinkSync(target, file);
    assert.equal((await h.human(['contract', 'accept', 'REQ-001'])).error.code, 'TUIG_E_RECEIPT');
    assert.equal(readFileSync(target, 'utf8'), JSON.stringify({ schema_version: 1, receipts: [] }));
  },
);

test('edits keep comments, key order and other items byte for byte', async (t) => {
  const h = humanRepo(t);
  const requirements = h.read('requirements.yaml');
  await h.human(['contract', 'accept', 'REQ-001']);
  assert.equal(
    h.read('requirements.yaml'),
    requirements.replace(
      'status: proposed # agent discovery',
      'status: accepted # agent discovery',
    ),
  );
  const questions = h.read('open-questions.yaml');
  await h.human(['contract', 'answer', 'OQ-001', 'UTC.']);
  assert.equal(
    h.read('open-questions.yaml'),
    questions
      .replace('status: open', 'status: answered')
      .replace('author: agent:tuig\n', 'author: agent:tuig\n    answer: UTC.\n'),
  );
  // Hashes use canonical JSON: key order never matters.
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 'x' }] }), '{"a":[{"c":"x","d":2}],"b":1}');
});

test('environment strip: agent tools never inherit TUIG_HUMAN_CI or TUIG_TRUST_CI', async (t) => {
  const saved = Object.fromEntries(
    ['TUIG_HUMAN_CI', 'TUIG_TRUST_CI', 'TUIG_TEST_PASSED'].map((name) => [name, process.env[name]]),
  );
  t.after(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  process.env.TUIG_HUMAN_CI = '1';
  process.env.TUIG_TRUST_CI = '1';
  process.env.TUIG_TEST_PASSED = 'yes';
  assert.deepEqual([...HUMAN_OPT_IN_ENV], ['TUIG_HUMAN_CI', 'TUIG_TRUST_CI']);
  // Even a trusted policy.passEnv that lists them (in any letter case) does not pass them.
  const passEnv = ['TUIG_HUMAN_CI', 'TUIG_TRUST_CI', 'tuig_human_ci', 'TUIG_TEST_PASSED'];
  const env = minimalEnv('/tmp/home', passEnv);
  for (const name of Object.keys(env)) assert.equal(/^tuig_(human|trust)_ci$/i.test(name), false);
  assert.equal(env.TUIG_TEST_PASSED, 'yes');
  const rg = searchEnv();
  assert.equal(rg.TUIG_HUMAN_CI, undefined);
  assert.equal(rg.TUIG_TRUST_CI, undefined);
  assert.equal(rg.TUIG_TEST_PASSED, 'yes');
  assert.deepEqual(withoutHumanOptIns({ Tuig_Human_Ci: '1', tuig_trust_ci: '1', PATH: 'p' }), {
    PATH: 'p',
  });
  if (process.platform === 'win32') return;
  // End to end: a tool process, unconfined and (where available) sandboxed.
  const root = mkdtempSync(join(tmpdir(), 'tuig-human-env-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const argv = [process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.env))'];
  const sandbox = detectSandbox();
  if (!sandbox) assert.notEqual(process.env.TUIG_REQUIRE_SANDBOX, '1');
  for (const options of [{ passEnv }, ...(sandbox ? [{ passEnv, sandbox }] : [])]) {
    const result = await runProcess(root, argv, '.', 10000, options);
    assert.equal(result.status, 'ok', result.output);
    const seen = JSON.parse(result.stdout);
    assert.equal(seen.TUIG_HUMAN_CI, undefined);
    assert.equal(seen.TUIG_TRUST_CI, undefined);
    assert.equal(seen.TUIG_TEST_PASSED, 'yes');
  }
});

test(
  'environment strip: the search tool runs ripgrep without the human opt-ins',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'tuig-human-rg-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    const oldPath = process.env.PATH;
    const saved = [process.env.TUIG_HUMAN_CI, process.env.TUIG_TRUST_CI];
    t.after(() => {
      process.env.PATH = oldPath;
      if (saved[0] === undefined) delete process.env.TUIG_HUMAN_CI;
      else process.env.TUIG_HUMAN_CI = saved[0];
      if (saved[1] === undefined) delete process.env.TUIG_TRUST_CI;
      else process.env.TUIG_TRUST_CI = saved[1];
      rmSync(root, { recursive: true, force: true });
    });
    // A stand-in rg that prints its environment.
    writeFileSync(
      join(bin, 'rg'),
      '#!' + process.execPath + '\nprocess.stdout.write(JSON.stringify(process.env));\n',
    );
    chmodSync(join(bin, 'rg'), 0o755);
    process.env.PATH = bin + delimiter + oldPath;
    process.env.TUIG_HUMAN_CI = '1';
    process.env.TUIG_TRUST_CI = '1';
    const seen = JSON.parse(search(root, '.', 'anything'));
    assert.equal(seen.TUIG_HUMAN_CI, undefined);
    assert.equal(seen.TUIG_TRUST_CI, undefined);
    assert.equal(seen.PATH, process.env.PATH);
  },
);

test('human verbs are not agent tools', () => {
  for (const name of Object.keys(TOOL_SCHEMAS))
    assert.equal(
      /accept|reject|answer|approve|gate|contract|receipt|trust/i.test(name),
      false,
      name,
    );
});
