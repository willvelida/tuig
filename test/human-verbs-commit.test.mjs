// Step 4.3 attempt 4: a human verb commits as one unit under the user-level receipt lock, and
// no write may push the receipt store or a contract file past its read limit (ADR 0051).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { loadContract, MAX_CONTRACT_FILE_BYTES } from '../dist/engine/contract.js';
import { repositoryIdentity } from '../dist/engine/repository-state.js';
import {
  answerHash,
  loadReceiptStore,
  newReceipt,
  readReceipts,
  receiptLockFile,
} from '../dist/engine/receipts.js';
import { commitHumanVerb, prepareHumanVerb, progressLine } from '../dist/engine/human-verbs.js';
import { humanVerbCommand } from '../dist/cli/commands/human.js';
import { contractCheckCommand } from '../dist/cli/commands/contract.js';

const STORE_LIMIT = 16 * 1024 * 1024;
const AT = '2026-12-02T00:00:00.000Z';
const AUTHOR = 'human:owner';
const VIA = 'TUIG_HUMAN_CI';

const requirement = (n) => `  - id: REQ-00${n}
    title: Requirement ${n}
    statement: WHEN a user asks THE SYSTEM SHALL do thing ${n}.
    status: proposed
    source: review call
    as_of: 2026-12-01
    author: agent:tuig
    confidence: medium
`;
const FILES = {
  'brief.md':
    '# Fixture\n\n## Goal\n\nG.\n\n## Scope\n\nS.\n\n## Out of scope\n\nN.\n\n## Decisions\n\nNone.\n',
  'requirements.yaml':
    'schema_version: 1\nrequirements:\n' + [1, 2, 3, 4, 5].map(requirement).join(''),
  'acceptance.json': JSON.stringify({
    schema_version: 1,
    criteria: [
      {
        id: 'AC-001',
        requirements: ['REQ-001', 'REQ-002', 'REQ-003', 'REQ-004', 'REQ-005'],
        description: 'Works.',
        checks: ['tests'],
        passes: false,
      },
    ],
  }),
  'assumptions.yaml': 'schema_version: 1\nassumptions: []\n',
  'open-questions.yaml': `schema_version: 1
questions:
  # Raised during discovery.
  - id: OQ-001
    question: Which time zone do stored invoices use?
    status: open
    related: [REQ-001]
    source: review call
    as_of: 2026-12-01
    author: agent:tuig
`,
  'progress.log': '',
};

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tuig-commit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, 'state');
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = state;
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  });
  const root = join(dir, 'repo');
  mkdirSync(root);
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  initialize(root);
  writeFileSync(
    join(root, '.tuig/checks.json'),
    JSON.stringify({ schema_version: 1, checks: [{ name: 'tests', argv: ['npm', 'test'] }] }),
  );
  const contract = join(root, '.tuig', 'contract');
  mkdirSync(contract, { recursive: true });
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(contract, name), text);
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
  trustRepository(root);
  const env = { ...process.env, XDG_CONFIG_HOME: state };
  delete env.TUIG_HUMAN_CI;
  delete env.TUIG_TRUST_CI;
  const store = join(state, 'tuig', 'receipts.json');
  const path = (name) => join(contract, name);
  const read = (name) => readFileSync(path(name), 'utf8');
  // Raw bytes of every contract file and the store, for byte-identical comparisons.
  const bytes = () => ({
    contract: Object.fromEntries(
      readdirSync(contract).map((name) => [name, readFileSync(path(name)).toString('base64')]),
    ),
    store: existsSync(store) ? readFileSync(store).toString('base64') : null,
  });
  return { dir, root, state, env, store, contract, path, read, bytes };
}

const codeOf = (fn) => {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return 'no error';
};
const commit = (prepared, store, lock) =>
  commitHumanVerb(prepared, { via: VIA, author: AUTHOR, file: store, at: AT, lock });
const leftovers = (h) => {
  assert.deepEqual(readdirSync(h.contract).sort(), Object.keys(FILES).sort());
  assert.deepEqual(readdirSync(join(h.state, 'tuig')).sort(), [
    ...(existsSync(h.store) ? ['receipts.json'] : []),
    'trusted.json',
  ]);
};

test('concurrent complete verbs on the same and different items lose no status change or event', async (t) => {
  const h = repo(t);
  const module = pathToFileURL(resolve('dist/cli/commands/human.js')).href;
  // A human who is told the contract changed reviews it and runs the verb again.
  const script = `import { humanVerbCommand } from ${JSON.stringify(module)};
const [cwd, ops] = [process.argv[1], JSON.parse(process.argv[2])];
for (const request of ops) {
  let done = false;
  for (let attempt = 0; attempt < 500 && !done; attempt++) {
    const r = await humanVerbCommand(request, { cwd, env: { ...process.env, TUIG_HUMAN_CI: '1' } });
    if (r.status === 'ok') done = true;
    else if (r.error.code !== 'TUIG_E_CONTRACT_CHANGED') {
      console.error(JSON.stringify(r));
      process.exit(1);
    }
  }
  if (!done) {
    console.error('gave up on ' + JSON.stringify(request));
    process.exit(1);
  }
}`;
  const CHILDREN = 4;
  const children = Array.from({ length: CHILDREN }, (_, c) => {
    const ops = [
      // A different item per child.
      { verb: 'accept', id: `REQ-00${c + 2}` },
      // The same items in every child.
      { verb: c % 2 ? 'reject' : 'accept', id: 'REQ-001' },
      { verb: 'answer', id: 'OQ-001', answer: `Answer from child ${c}.` },
      // A gate per child (no contract edit, only the event).
      { verb: 'approve', gate: `G${c + 1}` },
    ];
    return new Promise((done) => {
      const child = spawn(
        process.execPath,
        ['--input-type=module', '-e', script, h.root, JSON.stringify(ops)],
        { stdio: ['ignore', 'ignore', 'pipe'], env: h.env },
      );
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (code) => done({ code, stderr }));
    });
  });
  for (const result of await Promise.all(children)) assert.equal(result.code, 0, result.stderr);
  const receipts = readReceipts(h.store);
  assert.equal(receipts.length, CHILDREN * 4);
  // Receipts and events are written under the same lock, so the log matches the store exactly.
  assert.equal(h.read('progress.log'), receipts.map((r) => progressLine(r) + '\n').join(''));
  // The final contract matches the latest receipt for every item.
  const contract = loadContract(h.root);
  const latest = (kind, id) => receipts.filter((r) => r.kind === kind && r.id === id).at(-1);
  for (const item of contract.requirements)
    assert.equal(item.status, latest('requirement', item.id).decision, item.id);
  const question = contract.openQuestions[0];
  assert.equal(question.status, 'answered');
  assert.equal(latest('question', 'OQ-001').sha256, answerHash(question));
  assert.match(question.answer, /^Answer from child [0-3]\.$/);
  assert.equal(contractCheckCommand(h.root).data.result, 'pass');
  assert.equal(existsSync(receiptLockFile(h.store)), false);
  leftovers(h);
});

test('a contract change made while a verb waits for the lock is detected and nothing is written', (t) => {
  const h = repo(t);
  const lock = receiptLockFile(h.store);
  mkdirSync(join(h.state, 'tuig'), { recursive: true });
  const hold = () =>
    writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), token: 'other' }));
  // Another tuig process holds the lock; while REQ-001's accept waits, REQ-002 is edited.
  const prepared = prepareHumanVerb(h.root, { verb: 'accept', id: 'REQ-001' });
  hold();
  let waited = false;
  const edit = () => {
    waited = true;
    const text = h.read('requirements.yaml');
    writeFileSync(h.path('requirements.yaml'), text.replace('Requirement 2', 'Changed 2'));
    rmSync(lock);
  };
  const before = h.read('requirements.yaml').replace('Requirement 2', 'Changed 2');
  assert.equal(
    codeOf(() => commit(prepared, h.store, { timeoutMs: 5000, onBusy: edit })),
    'TUIG_E_CONTRACT_CHANGED',
  );
  assert.equal(waited, true);
  assert.equal(existsSync(h.store), false);
  assert.equal(h.read('requirements.yaml'), before);
  assert.equal(h.read('progress.log'), '');
  assert.equal(existsSync(lock), false);
  leftovers(h);
  // Another verb's event appended during the wait is kept, and this verb's event follows it.
  const again = prepareHumanVerb(h.root, { verb: 'accept', id: 'REQ-001' });
  const other = '2026-12-01T00:00:00Z human:other decision another verb\n';
  hold();
  const result = commit(again, h.store, {
    timeoutMs: 5000,
    onBusy: () => {
      writeFileSync(h.path('progress.log'), other);
      rmSync(lock);
    },
  });
  assert.equal(h.read('progress.log'), other + result.progressEvent + '\n');
  assert.equal(loadContract(h.root).requirements[0].status, 'accepted');
  assert.equal(readReceipts(h.store).length, 1);
  leftovers(h);
});

/** A valid progress.log of exactly size bytes. */
function progressOf(size) {
  const prefix = '2026-12-01T00:00:00Z agent:tuig note ';
  const line = (length) => prefix + 'x'.repeat(length) + '\n';
  let remaining = size;
  const lines = [];
  while (remaining > 1000) {
    lines.push(line(500));
    remaining -= prefix.length + 501;
  }
  lines.push(line(remaining - prefix.length - 1));
  const text = lines.join('');
  assert.equal(Buffer.byteLength(text), size);
  return text;
}

test('receipt store: a receipt that fits at exactly 16 MiB is written; one byte over is refused before any write', async (t) => {
  const h = repo(t);
  const identity = repositoryIdentity(h.root);
  const filler = (length) =>
    newReceipt(
      {
        kind: 'gate',
        id: 'G2',
        decision: 'approved',
        sha256: 'a'.repeat(64),
        repository: { path: '/' + 'p'.repeat(length), rootCommits: ['c'.repeat(40)] },
        author: AUTHOR,
        via: VIA,
      },
      AT,
    );
  // The appended receipt has the same serialised length as this one (UUID and timestamp widths
  // are fixed), so the store size after the append is known exactly.
  const prepared = prepareHumanVerb(h.root, { verb: 'approve', gate: 'G1' });
  const template = newReceipt(
    {
      kind: 'gate',
      id: 'G1',
      decision: 'approved',
      sha256: prepared.sha256,
      repository: identity,
      author: AUTHOR,
      via: VIA,
    },
    AT,
  );
  const after = (length) =>
    Buffer.byteLength(
      JSON.stringify({ schema_version: 1, receipts: [filler(length), template] }, null, 2) + '\n',
    );
  const exact = STORE_LIMIT - after(1) + 1;
  assert.equal(after(exact), STORE_LIMIT);
  mkdirSync(join(h.state, 'tuig'), { recursive: true });
  const seed = (length) =>
    writeFileSync(
      h.store,
      JSON.stringify({ schema_version: 1, receipts: [filler(length)] }, null, 2) + '\n',
    );
  // One byte over: refused with a next_action, and every file is byte-identical.
  seed(exact + 1);
  const before = h.bytes();
  const refused = await humanVerbCommand(
    { verb: 'approve', gate: 'G1' },
    { cwd: h.root, env: { ...h.env, TUIG_HUMAN_CI: '1' }, author: AUTHOR },
  );
  assert.equal(refused.status, 'error');
  assert.equal(refused.error.code, 'TUIG_E_RECEIPT_TOO_LARGE');
  assert.equal(refused.next_action, refused.error.fix);
  assert.deepEqual(h.bytes(), before);
  assert.equal(readReceipts(h.store).length, 1);
  assert.equal(existsSync(receiptLockFile(h.store)), false);
  leftovers(h);
  // Exactly at the limit: written, still readable, and the gate sees it.
  seed(exact);
  const result = commit(prepareHumanVerb(h.root, { verb: 'approve', gate: 'G1' }), h.store);
  assert.equal(statSync(h.store).size, STORE_LIMIT);
  assert.deepEqual(readReceipts(h.store).at(-1), result.receipt);
  assert.equal(loadReceiptStore(h.root, h.store).problem, undefined);
  assert.equal(h.read('progress.log'), result.progressEvent + '\n');
  leftovers(h);
});

test('progress.log: an event that fits at exactly 1 MiB is written; one byte over is refused before the receipt', (t) => {
  const h = repo(t);
  const prepared = prepareHumanVerb(h.root, { verb: 'approve', gate: 'G1' });
  const event = progressLine(
    newReceipt(
      {
        kind: 'gate',
        id: 'G1',
        decision: 'approved',
        sha256: prepared.sha256,
        repository: repositoryIdentity(h.root),
        author: AUTHOR,
        via: VIA,
      },
      AT,
    ),
  );
  const room = MAX_CONTRACT_FILE_BYTES - Buffer.byteLength(event + '\n');
  // The receipt store already holds a receipt, so "byte-identical" covers an existing store.
  commit(prepareHumanVerb(h.root, { verb: 'approve', gate: 'G2' }), h.store);
  writeFileSync(h.path('progress.log'), progressOf(room + 1));
  const before = h.bytes();
  const error = (() => {
    try {
      commit(prepareHumanVerb(h.root, { verb: 'approve', gate: 'G1' }), h.store);
    } catch (caught) {
      return caught;
    }
  })();
  assert.equal(error?.code, 'TUIG_E_CONTRACT_TOO_LARGE');
  assert.match(error.message, /progress\.log would exceed 1 MiB/);
  assert.ok(error.fix);
  assert.deepEqual(h.bytes(), before);
  assert.equal(readReceipts(h.store).length, 1);
  leftovers(h);
  writeFileSync(h.path('progress.log'), progressOf(room));
  const result = commit(prepareHumanVerb(h.root, { verb: 'approve', gate: 'G1' }), h.store);
  assert.equal(statSync(h.path('progress.log')).size, MAX_CONTRACT_FILE_BYTES);
  assert.ok(h.read('progress.log').endsWith(result.progressEvent + '\n'));
  assert.equal(loadContract(h.root).progress.length, progressOf(room).split('\n').length);
  assert.equal(readReceipts(h.store).length, 2);
  leftovers(h);
});

test('contract edit: an answer that fits at exactly 1 MiB is written; one byte over is refused before the receipt', async (t) => {
  const h = repo(t);
  const original = h.read('open-questions.yaml');
  const padded = (length) =>
    writeFileSync(
      h.path('open-questions.yaml'),
      original.replace(
        '# Raised during discovery.',
        '# Raised during discovery. ' + 'x'.repeat(length),
      ),
    );
  const request = { verb: 'answer', id: 'OQ-001', answer: 'UTC.' };
  padded(1000);
  const measured = Buffer.byteLength(prepareHumanVerb(h.root, request).edit.text);
  const exact = 1000 + MAX_CONTRACT_FILE_BYTES - measured;
  // The receipt store already holds a receipt, so "byte-identical" covers an existing store.
  commit(prepareHumanVerb(h.root, { verb: 'approve', gate: 'G2' }), h.store);
  padded(exact + 1);
  const before = h.bytes();
  const refused = await humanVerbCommand(request, {
    cwd: h.root,
    env: { ...h.env, TUIG_HUMAN_CI: '1' },
    author: AUTHOR,
  });
  assert.equal(refused.status, 'error');
  assert.equal(refused.error.code, 'TUIG_E_CONTRACT_TOO_LARGE');
  assert.match(refused.error.message, /open-questions\.yaml would exceed 1 MiB/);
  assert.equal(refused.next_action, refused.error.fix);
  assert.deepEqual(h.bytes(), before);
  assert.equal(readReceipts(h.store).length, 1);
  leftovers(h);
  padded(exact);
  const result = commit(prepareHumanVerb(h.root, request), h.store);
  assert.equal(result.changedFile, '.tuig/contract/open-questions.yaml');
  assert.equal(statSync(h.path('open-questions.yaml')).size, MAX_CONTRACT_FILE_BYTES);
  assert.equal(loadContract(h.root).openQuestions[0].answer, 'UTC.');
  assert.equal(readReceipts(h.store).length, 2);
  leftovers(h);
});

test('a contract file that cannot be replaced after the receipt gives a coded error and leaves no temp file', (t) => {
  const h = repo(t);
  const prepared = prepareHumanVerb(h.root, { verb: 'reject', id: 'REQ-001' });
  // A directory where the rename would land makes the replacement fail after the receipt.
  const target = h.path('requirements.yaml');
  const text = h.read('requirements.yaml');
  const error = (() => {
    try {
      commit(prepared, h.store, {
        onWritten: () => {
          rmSync(target);
          mkdirSync(target);
          writeFileSync(join(target, 'keep'), '');
        },
      });
    } catch (caught) {
      return caught;
    }
  })();
  assert.equal(error?.code, 'TUIG_E_CONTRACT_WRITE');
  assert.ok(error.fix);
  // The receipt stands, so a rejection is the latest decision and the gate fails closed.
  assert.equal(readReceipts(h.store).at(-1).decision, 'rejected');
  assert.equal(h.read('progress.log'), '');
  rmSync(target, { recursive: true });
  writeFileSync(target, text.replace('status: proposed', 'status: accepted'));
  const check = contractCheckCommand(h.root);
  assert.equal(check.data.result, 'fail');
  assert.match(check.data.findings[0].message, /latest human receipt records rejected/);
  assert.deepEqual(
    readdirSync(h.contract).filter((name) => name.endsWith('.tmp')),
    [],
  );
});
