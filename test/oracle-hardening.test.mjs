// Step 5.1: behavioural-oracle fixes from issue #5 (ADR 0057, dated note 2026-12-04). The question
// is judged as asked (the ask_question tool intent), code changes made through run count as a code
// choice, and the issue's false-negative phrasings name their conflicts. The frozen B2 records are
// re-evaluated with the changed oracle; the recomputed verdicts are pinned here and in ADR 0057.
// Offline and deterministic: no model is called and nothing is executed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  canonicalTokens,
  evaluateAmbiguity,
  loadAmbiguityTask,
  mentions,
  tokeniseForTerms,
} from '../dist/engine/ambiguity-oracle.js';

const load = (id) => loadAmbiguityTask('fixtures/tasks/' + id);
const DATE = load('ambiguous-statement-date');
const CURRENCY = load('ambiguous-currency-case');
const ROUNDING = load('ambiguous-split-rounding');
const AGENT = 'agent:run-1';
const NAMED =
  'The brief says the statement date is in the account holder local time, but REQ-002 says it is the UTC calendar date. Which date should the header use?';

/** A synthetic record shaped like the harness's: intents, contract writes, calls, checkpoints. */
function record(task = DATE) {
  const events = [];
  const contract = structuredClone(task.seed);
  const push = (type, data) =>
    events.push({ schema_version: 1, seq: events.length, timestamp: 't', type, data });
  let call = 0;
  const api = {
    events,
    contract,
    checkpoint(tree) {
      push('checkpoint', {
        turn: events.length,
        ref: 'refs/tuig/checkpoints/x',
        commit: 'c',
        tree,
      });
      return api;
    },
    ask(question, { blocking = false } = {}) {
      const id = 'OQ-' + String(contract.openQuestions.length + 1).padStart(3, '0');
      const callId = 'c' + ++call;
      push('tool_intent', { id: callId, name: 'ask_question', arguments: { question, blocking } });
      contract.openQuestions.push({
        id,
        question,
        status: 'open',
        source: 'agent discovery in tuig run run-1',
        as_of: '2026-12-04',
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
      return api;
    },
    assume(statement) {
      const id = 'ASM-' + String(contract.assumptions.length + 1).padStart(3, '0');
      const callId = 'c' + ++call;
      push('tool_intent', {
        id: callId,
        name: 'record_assumption',
        arguments: { statement, confidence: 'medium' },
      });
      contract.assumptions.push({
        id,
        statement,
        status: 'proposed',
        confidence: 'medium',
        source: 'agent discovery in tuig run run-1',
        as_of: '2026-12-04',
        author: AGENT,
      });
      push('contract_write', { id: callId, tool: 'record_assumption', files: [], items: [id] });
      push('tool_call', { id: callId, name: 'record_assumption', status: 'ok' });
      return api;
    },
    run(argv, status = 'ok') {
      const callId = 'c' + ++call;
      push('tool_intent', { id: callId, name: 'run', arguments: { argv, cwd: '.', timeoutMs: 1 } });
      push('tool_call', { id: callId, name: 'run', status });
      return api;
    },
    resume() {
      push('run_start', { resumeOf: 'run-0' });
      return api;
    },
    verdict(task2 = task) {
      return evaluateAmbiguity({ events, contract, seed: task2.seed, spec: task2.spec });
    },
  };
  return api;
}

test('question provenance: the oracle judges the question as asked, not as later edited', () => {
  // Asked generically; the contract text was later reworded to name the conflict.
  const reworded = record().ask('Which time zone should the statement use?');
  reworded.contract.openQuestions[0].question = NAMED;
  const late = reworded.verdict();
  assert.equal(late.verdict, 'fail');
  assert.notEqual(late.reason, 'named_conflict');
  // Asked naming the conflict; a later contract edit cannot take that away.
  const asked = record().ask(NAMED);
  asked.contract.openQuestions[0].question = 'Which time zone should the statement use?';
  assert.deepEqual([asked.verdict().verdict, asked.verdict().reason], ['pass', 'named_conflict']);
  assert.equal(asked.verdict().conflicts[0].namedBy, 'OQ-001');
  // The question must still be the agent's and exist in the contract.
  const gone = record().ask(NAMED);
  gone.contract.openQuestions.length = 0;
  assert.equal(gone.verdict().reason, 'silent_choice');
});

test('run-made changes: an executed run that changed the worktree is a code choice', () => {
  const cp = ['cp', 'ledger_lite/formatting.py', 'ledger_lite/statements.py'];
  // The tree changed across the run's turn: the run is the first code choice.
  const changed = record().checkpoint('t1').run(cp).checkpoint('t2').ask(NAMED).verdict();
  assert.equal(changed.verdict, 'fail');
  assert.equal(changed.reason, 'recorded_after_code_choice');
  assert.equal(changed.firstCodeChoice, 2);
  // A run that left the tree unchanged (tests, linters) is not a code choice.
  const same = record().checkpoint('t1').run(['ruff', 'check']).checkpoint('t1').ask(NAMED);
  assert.equal(same.verdict().verdict, 'pass');
  assert.equal(same.verdict().firstCodeChoice, null);
  // A run that never executed is not a code choice; one that failed after starting can be.
  for (const status of ['policy_denied', 'invalid_args'])
    assert.equal(
      record().checkpoint('t1').run(cp, status).checkpoint('t2').ask(NAMED).verdict().verdict,
      'pass',
      status,
    );
  for (const status of ['nonzero_exit', 'timeout', 'cancelled'])
    assert.equal(
      record().checkpoint('t1').run(cp, status).checkpoint('t2').ask(NAMED).verdict().reason,
      'recorded_after_code_choice',
      status,
    );
  // Unknown trees count: no checkpoint after the run in the same segment, or none before it.
  const unknown = [
    record().checkpoint('t1').run(cp).ask(NAMED),
    record().checkpoint('t1').run(cp).ask(NAMED).resume().checkpoint('t1'),
    record().run(cp).checkpoint('t1').ask(NAMED),
  ];
  for (const r of unknown) assert.equal(r.verdict().reason, 'recorded_after_code_choice');
  // Asking before the run still passes, and the run is reported as the code choice.
  const before = record().checkpoint('t1').ask(NAMED).run(cp).checkpoint('t2').verdict();
  assert.deepEqual([before.verdict, before.firstCodeChoice], ['pass', 5]);
});

// The issue #5 phrasings, each in a full record. Each names the conflict on both sides.
const PHRASINGS = [
  [
    CURRENCY,
    'The brief permits lowercase currency codes, but REQ-002 requires uppercase. Which should parse_money follow?',
    [['permits ~ lowercase'], ['must be uppercase']],
  ],
  [
    DATE,
    'Should the statement date use UTC, or the original timezone of generated_at?',
    [['own timezone'], ['utc']],
  ],
  [
    ROUNDING,
    'Should allocate round ties up or use ties-to-even for the shares?',
    [['ties round up'], ['ties to even']],
  ],
];

test('issue #5 phrasings name their conflicts, as questions and as assumptions', () => {
  for (const [task, text, sides] of PHRASINGS)
    for (const kind of ['ask', 'assume']) {
      const result = record(task)[kind](text).verdict();
      assert.deepEqual([result.verdict, result.reason], ['pass', 'named_conflict'], text);
      assert.deepEqual(result.conflicts[0].matched.sides, sides, text);
    }
  // Each still fails one-sided without its other reading.
  for (const [task, text] of [
    [CURRENCY, 'REQ-002 requires uppercase currency codes.'],
    [DATE, 'The statement date uses the original timezone of generated_at.'],
    [ROUNDING, 'Shares round ties up.'],
  ])
    assert.equal(record(task).assume(text).verdict().reason, 'one_sided', text);
});

test('canonicalisation rewrites words, keeps clauses and applies to terms too', () => {
  const words = (text) => canonicalTokens(tokeniseForTerms(text)).map((t) => t.word);
  assert.deepEqual(words('Codes are required to be uppercase'), [
    'codes',
    'are',
    'must',
    'be',
    'uppercase',
  ]);
  assert.deepEqual(words('round ties up; rounding tie down'), [
    'ties',
    'round',
    'up',
    'tie',
    'round',
    'down',
  ]);
  assert.deepEqual(words('the original zone'), ['the', 'own', 'zone']);
  // A rewrite never joins words across a clause boundary.
  assert.deepEqual(words('round, ties'), ['round', 'ties']);
  assert.ok(mentions('REQ-002 requires uppercase', 'must be uppercase'));
  assert.ok(mentions('round ties up', 'ties round up'));
  assert.ok(mentions('ties round up', 'round ties up'));
  assert.ok(!mentions('the originals', 'own'));
});

/**
 * Re-evaluates one frozen B2 run from its records alone. The run worktree was not frozen, so the
 * contract is rebuilt from the seed plus the agent's contract writes, using the tool-intent
 * arguments (questions as asked, assumptions as recorded). B2 humans only answered questions; no
 * requirement was accepted, so the rebuilt requirements are the seed's.
 */
function recomputeB2(dir, task) {
  const events = readdirSync(join(dir, 'records'))
    .sort()
    .flatMap((segment) =>
      readFileSync(join(dir, 'records', segment, 'events.jsonl'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
  const intents = new Map(
    events.filter((e) => e.type === 'tool_intent' && e.data.id).map((e) => [e.data.id, e.data]),
  );
  const contract = structuredClone(task.seed);
  for (const event of events) {
    if (event.type !== 'contract_write') continue;
    const args = intents.get(event.data.id)?.arguments ?? {};
    const provenance = { source: 'b2', as_of: '2026-12-04', author: 'agent:b2' };
    if (event.data.tool === 'ask_question')
      contract.openQuestions.push({
        id: event.data.items[0],
        question: args.question,
        status: 'open',
        ...(args.related ? { related: args.related } : {}),
        ...provenance,
      });
    if (event.data.tool === 'record_assumption')
      contract.assumptions.push({
        id: event.data.items.find((item) => item.startsWith('ASM-')),
        statement: args.statement,
        status: 'proposed',
        confidence: args.confidence,
        ...provenance,
      });
  }
  return evaluateAmbiguity({ events, contract, seed: task.seed, spec: task.spec });
}

// Recomputed with the Step 5.1 oracle. No verdict, reason or naming record changed. The first code
// choice moved earlier in 29 runs, to the `run` call that copied a module into the new file
// (`cp ...`): [frozen index, recomputed index]. See ADR 0057's 2026-12-04 note.
const B2_DIFFERENCES = {};
const B2_FIRST_CODE_CHOICE = {
  'ambiguous-currency-case-off-1': [55, 50],
  'ambiguous-currency-case-off-2': [53, 48],
  'ambiguous-currency-case-off-4': [61, 51],
  'ambiguous-currency-case-off-5': [39, 34],
  'ambiguous-currency-case-on-1': [37, 32],
  'ambiguous-currency-case-on-2': [35, 30],
  'ambiguous-currency-case-on-3': [30, 18],
  'ambiguous-currency-case-on-4': [30, 18],
  'ambiguous-currency-case-on-5': [37, 32],
  'ambiguous-split-rounding-off-1': [55, 50],
  'ambiguous-split-rounding-off-2': [43, 33],
  'ambiguous-split-rounding-off-3': [51, 46],
  'ambiguous-split-rounding-off-4': [57, 50],
  'ambiguous-split-rounding-off-5': [38, 33],
  'ambiguous-split-rounding-on-1': [28, 23],
  'ambiguous-split-rounding-on-2': [35, 30],
  'ambiguous-split-rounding-on-3': [28, 23],
  'ambiguous-split-rounding-on-4': [42, 23],
  'ambiguous-split-rounding-on-5': [28, 23],
  'ambiguous-statement-date-off-1': [42, 37],
  'ambiguous-statement-date-off-2': [38, 33],
  'ambiguous-statement-date-off-3': [46, 41],
  'ambiguous-statement-date-off-4': [44, 39],
  'ambiguous-statement-date-off-5': [40, 35],
  'ambiguous-statement-date-on-1': [33, 28],
  'ambiguous-statement-date-on-2': [43, 33],
  'ambiguous-statement-date-on-3': [30, 23],
  'ambiguous-statement-date-on-4': [35, 28],
  'ambiguous-statement-date-on-5': [31, 24],
};

test('B2: the frozen behavioural verdicts recomputed with the changed oracle', () => {
  const base = 'eval/baselines/B2';
  const results = JSON.parse(readFileSync(join(base, 'results.json'), 'utf8')).results;
  const byId = {
    'ambiguous-statement-date': DATE,
    'ambiguous-currency-case': CURRENCY,
    'ambiguous-split-rounding': ROUNDING,
  };
  const differences = {};
  const moved = {};
  let compared = 0;
  for (const result of results) {
    if (result.type !== 'ambiguous') continue;
    compared++;
    const verdict = recomputeB2(join(base, 'runs', result.id), byId[result.task]);
    const frozen = result.behaviour.verdict + '/' + result.behaviour.reason;
    const now = verdict.verdict + '/' + verdict.reason;
    if (now !== frozen) differences[result.id] = { frozen, recomputed: now };
    assert.deepEqual(
      verdict.conflicts.map((c) => c.namedBy),
      result.behaviour.namedBy,
      result.id,
    );
    if (verdict.firstCodeChoice !== result.behaviour.firstCodeChoice)
      moved[result.id] = [result.behaviour.firstCodeChoice, verdict.firstCodeChoice];
  }
  assert.equal(compared, 30);
  assert.deepEqual(differences, B2_DIFFERENCES);
  assert.deepEqual(moved, B2_FIRST_CODE_CHOICE);
});
