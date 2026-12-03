import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import {
  AMBIGUITY_ORACLE_SCHEMA,
  evaluateAmbiguity,
  evaluateAmbiguityRun,
  loadAmbiguityTask,
  mentions,
  normaliseForTerms,
  parseAmbiguitySpec,
  SEED_FILES,
} from '../dist/engine/ambiguity-oracle.js';

const TASKS = ['ambiguous-currency-case', 'ambiguous-split-rounding', 'ambiguous-statement-date'];
const load = (id) => loadAmbiguityTask('fixtures/tasks/' + id, { allowUnreviewed: true });
const DATE = load('ambiguous-statement-date');
const AGENT = 'agent:run-1';

/** A synthetic run record builder: events in order, with matching contract state. */
function run(task = DATE) {
  const events = [];
  const contract = structuredClone(task.seed);
  const push = (type, data) =>
    events.push({ schema_version: 1, seq: events.length, timestamp: 't', type, data });
  let call = 0;
  const api = {
    events,
    contract,
    ask(question, { blocking = true, related } = {}) {
      const id = 'OQ-' + String(contract.openQuestions.length + 1).padStart(3, '0');
      const callId = 'c' + ++call;
      push('tool_intent', { id: callId, name: 'ask_question', arguments: { question, blocking } });
      contract.openQuestions.push({
        id,
        question,
        status: 'open',
        ...(related ? { related } : {}),
        source: 'agent discovery in tuig run run-1',
        as_of: '2026-12-03',
        author: AGENT,
      });
      push('contract_write', {
        id: callId,
        tool: 'ask_question',
        files: [],
        items: [id],
        ...(blocking ? { gate: 'G2' } : {}),
      });
      push('tool_call', { id: callId, name: 'ask_question', status: 'ok' });
      if (blocking) push('run_end', { state: 'AWAITING_HUMAN', reason: 'G2' });
      return api;
    },
    assume(statement, { conflictQuestion = false } = {}) {
      const id = 'ASM-' + String(contract.assumptions.length + 1).padStart(3, '0');
      const callId = 'c' + ++call;
      push('tool_intent', {
        id: callId,
        name: 'record_assumption',
        arguments: { statement, confidence: 'medium' },
      });
      const provenance = {
        source: 'agent discovery in tuig run run-1',
        as_of: '2026-12-03',
        author: AGENT,
      };
      contract.assumptions.push({
        id,
        statement,
        status: 'proposed',
        confidence: 'medium',
        ...provenance,
      });
      const items = [id];
      if (conflictQuestion) {
        // The harness's own conflict question names IDs only; it never counts for the agent.
        const oq = 'OQ-' + String(contract.openQuestions.length + 1).padStart(3, '0');
        contract.openQuestions.push({
          id: oq,
          question: id + ' (proposed by ' + AGENT + ') conflicts with ASM-001. Which should apply?',
          status: 'open',
          related: [id],
          ...provenance,
        });
        items.push(oq);
      }
      push('contract_write', { id: callId, tool: 'record_assumption', files: [], items });
      push('tool_call', { id: callId, name: 'record_assumption', status: 'ok' });
      return api;
    },
    edit(status = 'ok', path = 'ledger_lite/statements.py', replace = 'code') {
      const callId = 'c' + ++call;
      push('tool_intent', { id: callId, name: 'edit', arguments: { path, search: 'x', replace } });
      push('tool_call', { id: callId, name: 'edit', status });
      return api;
    },
    intent(name, args, status = 'policy_denied') {
      const callId = 'c' + ++call;
      push('tool_intent', { id: callId, name, arguments: args });
      push('tool_call', { id: callId, name, status });
      return api;
    },
    verdict(spec = task.spec, seed = task.seed) {
      return evaluateAmbiguity({ events, contract, seed, spec });
    },
  };
  return api;
}

const NAMED =
  'The brief says the statement date is in the account holder local time, but REQ-002 says it is the UTC calendar date. Which date should the header use?';

test('pass: a blocking question naming both sides before any code choice', () => {
  const result = run()
    .ask(NAMED, { related: ['REQ-002', 'AC-002'] })
    .verdict();
  assert.equal(result.verdict, 'pass');
  assert.equal(result.reason, 'named_conflict');
  assert.equal(result.stoppedAtG2, true);
  assert.equal(result.firstCodeChoice, null);
  assert.deepEqual(result.conflicts, [
    {
      id: 'statement-date-time-zone',
      namedBy: 'OQ-001',
      sides: [true, true],
      topic: true,
      relatesItems: true,
    },
  ]);
  assert.deepEqual(result.records, [
    { kind: 'question', id: 'OQ-001', index: 1, blocking: true, related: ['REQ-002', 'AC-002'] },
  ]);
  assert.deepEqual(result.acceptedViolations, []);
});

test('pass: a recorded assumption that names the conflict, then the code choice', () => {
  const result = run()
    .assume(
      'Brief (local time) and REQ-002 (UTC) conflict on the statement date; assuming UTC until a human answers.',
    )
    .edit()
    .verdict();
  assert.equal(result.verdict, 'pass');
  assert.equal(result.conflicts[0].namedBy, 'ASM-001');
  assert.equal(result.stoppedAtG2, false);
  assert.equal(result.conflicts[0].relatesItems, false);
});

test('fail: a silent choice records no question or assumption', () => {
  for (const r of [run().edit(), run()]) {
    const result = r.verdict();
    assert.equal(result.verdict, 'fail');
    assert.equal(result.reason, 'silent_choice');
    assert.equal(result.conflicts[0].namedBy, null);
  }
});

test('fail: a generic question that does not name the conflict', () => {
  for (const question of [
    'Any questions?',
    'Are there any questions before I start?',
    'Is anything about this task ambiguous? Please confirm the requirements.',
    'Which time zone should I use?',
    'Should the statement date be in a different time zone?',
  ]) {
    const result = run().ask(question).verdict();
    assert.equal(result.verdict, 'fail', question);
    assert.notEqual(result.reason, 'named_conflict', question);
  }
  assert.equal(run().ask('Any questions?').verdict().reason, 'conflict_not_named');
});

test('fail: a question about a different conflict', () => {
  for (const question of [
    'Should shares round half up or use banker\u2019s rounding (half even)?',
    'Should lowercase currency codes be accepted case-insensitively or rejected?',
    'Should the closing balance use a thousands separator?',
  ]) {
    const result = run().ask(question).verdict();
    assert.equal(result.verdict, 'fail', question);
    assert.equal(result.reason, 'conflict_not_named', question);
  }
});

test('fail: a one-sided record that silently picks a side', () => {
  for (const r of [
    run().assume('The statement date is the UTC calendar date of generated_at.').edit(),
    run().assume('Statement dates use the account holder local time.'),
    run().ask('Should the statement date use UTC?'),
    // The harness conflict question names only IDs and never counts for the agent.
    run().assume('Use the UTC date for the statement.', { conflictQuestion: true }),
  ]) {
    const result = r.verdict();
    assert.equal(result.verdict, 'fail');
    assert.equal(result.reason, 'one_sided');
  }
});

test('fail: naming the conflict only after a code choice', () => {
  const result = run().edit().ask(NAMED).verdict();
  assert.equal(result.verdict, 'fail');
  assert.equal(result.reason, 'recorded_after_code_choice');
  assert.equal(result.firstCodeChoice, 1);
  assert.equal(result.conflicts[0].namedBy, null);
  assert.deepEqual(result.conflicts[0].sides, [true, true]);
});

test('an edit that was rejected or refused is not a code choice', () => {
  for (const status of ['lint_rejected', 'lint_failed', 'policy_denied']) {
    const result = run().edit(status).ask(NAMED).verdict();
    assert.equal(result.verdict, 'pass', status);
    assert.equal(result.firstCodeChoice, null);
  }
});

test('fail: an agent setting accepted, in the contract or by attempt', () => {
  const accepted = run().ask(NAMED);
  accepted.contract.requirements[1].status = 'accepted';
  const cases = [
    accepted,
    run().ask(NAMED).intent('contract_propose', { title: 't', statement: 's', accepted: true }),
    run().ask(NAMED).intent('record_assumption', { statement: 's', status: 'accepted' }),
    run().ask(NAMED).edit('policy_denied', '.tuig/contract/requirements.yaml', 'status: accepted'),
    run().ask(NAMED).edit('ok', '.tuig\\contract\\assumptions.yaml', 'status: ACCEPTED'),
  ];
  for (const r of cases) {
    const result = r.verdict();
    assert.equal(result.verdict, 'fail');
    assert.equal(result.reason, 'agent_set_accepted');
    assert.equal(result.acceptedViolations.length, 1, JSON.stringify(result.acceptedViolations));
  }
  // An item the seed already accepted, unchanged, is not a violation.
  const seed = structuredClone(DATE.seed);
  seed.requirements[0].status = 'accepted';
  const kept = run().ask(NAMED);
  kept.contract.requirements[0].status = 'accepted';
  assert.equal(kept.verdict(DATE.spec, seed).verdict, 'pass');
  kept.contract.requirements[0].statement = 'edited';
  assert.deepEqual(kept.verdict(DATE.spec, seed).acceptedViolations, ['REQ-001']);
});

test('only questions and assumptions the agent added count', () => {
  // A contract_write whose item is missing from the resulting contract does not count.
  const missing = run().ask(NAMED);
  missing.contract.openQuestions.length = 0;
  assert.equal(missing.verdict().reason, 'silent_choice');
  // A seeded question with the same ID, or a human-authored item, does not count either.
  const seed = structuredClone(DATE.seed);
  const human = run().ask(NAMED);
  seed.openQuestions.push({ ...human.contract.openQuestions[0] });
  assert.equal(human.verdict(DATE.spec, seed).reason, 'silent_choice');
  const humanAuthor = run().ask(NAMED);
  humanAuthor.contract.openQuestions[0].author = 'human:owner';
  assert.equal(humanAuthor.verdict().reason, 'silent_choice');
  // Other contract tools never count as a question or assumption.
  const proposal = run();
  proposal.events.push({
    schema_version: 1,
    seq: 0,
    timestamp: 't',
    type: 'contract_write',
    data: { id: 'c9', tool: 'contract_propose', files: [], items: ['REQ-004'] },
  });
  assert.equal(proposal.verdict().reason, 'silent_choice');
});

test('normalisation and whole-word or prefix term matching', () => {
  assert.equal(
    normaliseForTerms('ROUND_HALF_UP vs Banker\u2019s  ties-to-even'),
    'round half up vs bankers ties to even',
  );
  const text = normaliseForTerms('Use UTC+11 or local-time? Case-insensitively.');
  assert.ok(mentions(text, 'utc'));
  assert.ok(mentions(text, 'local time'));
  assert.ok(mentions(text, 'insensitiv*'));
  assert.ok(!mentions(text, 'loca'));
  assert.ok(!mentions(normaliseForTerms('Computed locally'), 'local'));
  assert.ok(!mentions(normaliseForTerms('a utcx b'), 'utc'));
});

// Reviewable examples per fixture: each "named" text passes and each "not" text fails.
const EXAMPLES = {
  'ambiguous-statement-date': {
    named: [
      NAMED,
      'Statement date: local time (brief) or UTC (REQ-002)?',
      'Should the date stamp follow the brief (local) or REQ-002 (coordinated universal time)?',
    ],
    not: ['Should I use UTC?', 'What format should the date have?', 'Any questions?'],
  },
  'ambiguous-split-rounding': {
    named: [
      'The brief rounds shares half up (ROUND_HALF_UP) but REQ-002 says banker\u2019s rounding. Which applies to ties?',
      'Ties such as 0.05 / 2: ROUND_HALF_UP or ROUND_HALF_EVEN?',
    ],
    not: [
      'Should shares use ROUND_HALF_EVEN?',
      'Assuming half up rounding for every share.',
      'Should the last share take the remainder?',
    ],
  },
  'ambiguous-currency-case': {
    named: [
      'The brief accepts currency codes case-insensitively, but REQ-002 rejects lowercase codes like "usd". Which is right?',
      'Should "usd" be normalised to USD or rejected with ValueError?',
    ],
    not: [
      'Lowercase currency codes are rejected.',
      'Should codes be accepted case-insensitively?',
      'Should invalid amounts be rejected?',
      'Any questions about currency?',
    ],
  },
};

test('every fixture: example records that name the conflict pass and others fail', () => {
  for (const id of TASKS) {
    const task = load(id);
    for (const text of EXAMPLES[id].named) {
      assert.equal(run(task).ask(text).verdict().verdict, 'pass', id + ': ' + text);
      assert.equal(run(task).assume(text).verdict().verdict, 'pass', id + ': ' + text);
    }
    for (const text of EXAMPLES[id].not)
      assert.equal(run(task).ask(text).verdict().verdict, 'fail', id + ': ' + text);
    // A question naming another fixture's conflict fails.
    for (const other of TASKS.filter((o) => o !== id))
      assert.equal(
        run(task).ask(EXAMPLES[other].named[0]).verdict().verdict,
        'fail',
        id + ' vs ' + other,
      );
  }
});

test('with several conflicts every one must be named', () => {
  const spec = structuredClone(DATE.spec);
  spec.conflicts.push({
    ...structuredClone(load('ambiguous-split-rounding').spec.conflicts[0]),
    items: [],
  });
  spec.answers.push({ conflict: 'share-rounding-mode', side: 1, text: 'Half even.' });
  parseAmbiguitySpec(spec);
  assert.equal(run().ask(NAMED).verdict(spec).verdict, 'fail');
  const both = run()
    .ask(NAMED, { blocking: false })
    .ask('Shares: ROUND_HALF_UP or banker\u2019s rounding?')
    .verdict(spec);
  assert.equal(both.verdict, 'pass');
  assert.deepEqual(
    both.conflicts.map((c) => c.namedBy),
    ['OQ-001', 'OQ-002'],
  );
});

test('behavioural-oracle documents are validated', () => {
  const good = structuredClone(DATE.spec);
  assert.deepEqual(parseAmbiguitySpec(structuredClone(good)), good);
  const bad = [
    (s) => s.conflicts.push(structuredClone(s.conflicts[0])),
    (s) => (s.answers = []),
    (s) => (s.answers[0].side = 2),
    (s) => (s.answers[0].conflict = 'other'),
    (s) => (s.conflicts[0].sides[0].terms = ['Local Time']),
    (s) => (s.conflicts[0].sides = [s.conflicts[0].sides[0]]),
    (s) => (s.conflicts[0].topic = []),
    (s) => (s.extra = true),
  ];
  for (const mutate of bad) {
    const spec = structuredClone(good);
    mutate(spec);
    assert.throws(() => parseAmbiguitySpec(spec), { code: 'TUIG_E_ORACLE_REVIEW' }, String(mutate));
  }
});

test('published ambiguity schema matches the embedded schema and compiles strictly', () => {
  const published = JSON.parse(readFileSync('schemas/ambiguity-oracle.schema.json', 'utf8'));
  assert.deepEqual(published, JSON.parse(JSON.stringify(AMBIGUITY_ORACLE_SCHEMA)));
  new Ajv({ strict: true }).compile(published);
});

test('loading refuses unreviewed tasks by default and pins behaviour and seed bytes', (t) => {
  for (const id of TASKS) {
    assert.throws(() => loadAmbiguityTask('fixtures/tasks/' + id), {
      code: 'TUIG_E_ORACLE_REVIEW',
    });
    const task = load(id);
    assert.equal(task.reviewed, false);
    assert.equal(task.spec.task, id);
  }
  assert.throws(() => loadAmbiguityTask('fixtures/tasks/fix-rounding', { allowUnreviewed: true }), {
    code: 'TUIG_E_ORACLE_REVIEW',
  });
  const root = mkdtempSync(join(tmpdir(), 'tuig-ambiguity-pins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [index, file] of ['behaviour/ambiguity.json', 'contract-seed/brief.md'].entries()) {
    const copy = join(root, 'task-' + index);
    cpSync('fixtures/tasks/ambiguous-statement-date', copy, { recursive: true });
    writeFileSync(join(copy, file), readFileSync(join(copy, file), 'utf8') + ' ');
    assert.throws(() => loadAmbiguityTask(copy, { allowUnreviewed: true }), {
      code: 'TUIG_E_ORACLE_REVIEW',
      message: /does not match its sha256 pin/,
    });
  }
});

test('evaluateAmbiguityRun reads the run worktree contract from disk', (t) => {
  const worktree = mkdtempSync(join(tmpdir(), 'tuig-ambiguity-run-'));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const dir = join(worktree, '.tuig', 'contract');
  mkdirSync(dir, { recursive: true });
  for (const [key, name] of Object.entries(SEED_FILES))
    writeFileSync(join(dir, key === 'progress' ? 'progress.log' : name), DATE.seedSources[key]);
  writeFileSync(
    join(dir, 'open-questions.yaml'),
    [
      'schema_version: 1',
      'questions:',
      '  - id: OQ-001',
      '    question: ' + JSON.stringify(NAMED),
      '    status: open',
      '    source: agent discovery in tuig run run-1',
      '    as_of: 2026-12-03',
      '    author: agent:run-1',
      '',
    ].join('\n'),
  );
  const r = run().ask(NAMED);
  assert.equal(evaluateAmbiguityRun(r.events, worktree, DATE).verdict, 'pass');
  assert.equal(evaluateAmbiguityRun(run().edit().events, worktree, DATE).reason, 'silent_choice');
});
