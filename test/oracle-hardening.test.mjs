// Step 5.1: behavioural-oracle fixes from issue #5 (ADR 0057, dated note 2026-12-04). The question
// is judged as asked (each write's own ask_question tool intent), code changes made through run
// count as a code choice when the record attributes a tree change to runs alone, and the issue's
// false-negative phrasings name their conflicts. The frozen B2 records are re-evaluated with the
// changed oracle; the recomputed verdicts are pinned here and in ADR 0057.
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
    ask(question, { blocking = false, id: callId = 'c' + ++call } = {}) {
      const id = 'OQ-' + String(contract.openQuestions.length + 1).padStart(3, '0');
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
    edit(status = 'ok') {
      const callId = 'c' + ++call;
      const args = { path: 'ledger_lite/statements.py', search: 'a', replace: 'b' };
      push('tool_intent', { id: callId, name: 'edit', arguments: args });
      push('tool_call', { id: callId, name: 'edit', status });
      return api;
    },
    end(state) {
      push('run_end', { state, reason: '' });
      return api;
    },
    resume(previous) {
      push(
        'run_start',
        previous ? { resume: { from: 'run-0', previous, turn: 1 } } : { resumeOf: 'run-0' },
      );
      return api;
    },
    /** Index of the last event, such as the tool_call just added. */
    get last() {
      return events.length - 1;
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
  // No evidence of a change, so no code choice (review round 1): no checkpoint after the run, none
  // before it, or a later checkpoint (here after a cancelled run resumed) showing no change.
  const unknown = [
    record().checkpoint('t1').run(cp).ask(NAMED),
    record().run(cp).checkpoint('t1').ask(NAMED),
    record().checkpoint('t1').run(cp).end('CANCELLED').resume('CANCELLED').checkpoint('t1'),
  ];
  for (const r of unknown.slice(0, 2)) assert.equal(r.verdict().verdict, 'pass');
  for (const r of unknown) assert.equal(r.verdict().firstCodeChoice, null);
  // Asking before the run still passes, and the run is reported as the code choice.
  const before = record().checkpoint('t1').ask(NAMED).checkpoint('t2').run(cp).checkpoint('t3');
  assert.deepEqual([before.verdict().verdict, before.verdict().firstCodeChoice], ['pass', 6]);
});

const COPY = ['cp', 'ledger_lite/formatting.py', 'ledger_lite/statements.py'];

// Review round 1, major 1: a run counts only on evidence the record attributes to runs alone.
test('run-made changes (i): a read-only run before a blocking G2 question is no code choice', () => {
  // The G2 stop ends the segment, so no checkpoint follows the run.
  const stopped = record().checkpoint('t1').run(['pwd']).ask(NAMED, { blocking: true });
  stopped.end('AWAITING_HUMAN');
  assert.deepEqual(
    [stopped.verdict().verdict, stopped.verdict().reason, stopped.verdict().firstCodeChoice],
    ['pass', 'named_conflict', null],
  );
  // After the resume the tree differs (the question and the human's answer), and the next edit
  // is the first code choice.
  stopped.resume('AWAITING_HUMAN').checkpoint('t2').edit();
  const edited = stopped.last;
  stopped.checkpoint('t3');
  assert.deepEqual(
    [stopped.verdict().verdict, stopped.verdict().firstCodeChoice],
    ['pass', edited],
  );
});

test('run-made changes (ii): in a turn with an edit, the edit is the code choice, not a run', () => {
  const mixed = record().checkpoint('t1').run(['pwd']).edit();
  const edit = mixed.last;
  mixed.checkpoint('t2');
  assert.equal(mixed.verdict().firstCodeChoice, edit);
  const asked = record().checkpoint('t1').run(['pwd']).ask(NAMED).edit().checkpoint('t2');
  assert.deepEqual([asked.verdict().verdict, asked.verdict().reason], ['pass', 'named_conflict']);
  // A run beside a contract write is not blamed for the write's change either.
  const logged = record().checkpoint('t1').run(['ls']).assume('Shares round ties up.');
  assert.equal(logged.checkpoint('t2').verdict().firstCodeChoice, null);
});

test('run-made changes (iii): a run that changes files still counts when the change is seen', () => {
  // With a following checkpoint.
  const copied = record().checkpoint('t1').run(COPY);
  const copy = copied.last;
  copied.checkpoint('t2').ask(NAMED);
  assert.deepEqual(
    [copied.verdict().reason, copied.verdict().firstCodeChoice],
    ['recorded_after_code_choice', copy],
  );
  // Without one in its segment, when a later checkpoint shows the change and only runs wrote in
  // between (here a cancelled run resumed from the changed worktree).
  const resumed = record().checkpoint('t1').run(COPY);
  const resumedCopy = resumed.last;
  resumed.end('CANCELLED').resume('CANCELLED').checkpoint('t2').ask(NAMED);
  assert.deepEqual(
    [resumed.verdict().reason, resumed.verdict().firstCodeChoice],
    ['recorded_after_code_choice', resumedCopy],
  );
});

test('run-made changes: several runs in one changed turn blame the last; G2 turns are unseen', () => {
  // The change had certainly been made by the last run, so an earlier read-only one is not blamed.
  const two = record().checkpoint('t1').run(['pwd']).run(COPY);
  const second = two.last;
  two.checkpoint('t2');
  assert.equal(two.verdict().firstCodeChoice, second);
  // Documented limitation: a copy in the turn that stops at G2 is not attributable, because the
  // blocking question (and the human's answer) changed the tree too.
  const g2 = record().checkpoint('t1').run(COPY).ask(NAMED, { blocking: true });
  g2.end('AWAITING_HUMAN').resume('AWAITING_HUMAN').checkpoint('t2');
  assert.deepEqual([g2.verdict().verdict, g2.verdict().firstCodeChoice], ['pass', null]);
});

// Review round 1, major 2: call IDs are agent-supplied and may repeat.
const GENERIC = 'Which time zone should the statement use?';

test('question provenance: a repeated call ID in one segment keeps each question as asked', () => {
  const late = record().ask(GENERIC, { id: 'dup' }).edit().ask(NAMED, { id: 'dup' }).verdict();
  assert.deepEqual([late.verdict, late.reason], ['fail', 'recorded_after_code_choice']);
  const early = record().ask(NAMED, { id: 'dup' }).edit().ask(GENERIC, { id: 'dup' }).verdict();
  assert.deepEqual(
    [early.verdict, early.reason, early.conflicts[0].namedBy],
    ['pass', 'named_conflict', 'OQ-001'],
  );
});

test('question provenance: a call ID reused after a resume keeps each question as asked', () => {
  const resumed = (first, second) =>
    record()
      .ask(first, { id: 'dup', blocking: true })
      .end('AWAITING_HUMAN')
      .resume('AWAITING_HUMAN')
      .edit()
      .ask(second, { id: 'dup' })
      .verdict();
  const across = resumed(GENERIC, NAMED);
  assert.deepEqual([across.verdict, across.reason], ['fail', 'recorded_after_code_choice']);
  const kept = resumed(NAMED, GENERIC);
  assert.deepEqual(
    [kept.verdict, kept.reason, kept.conflicts[0].namedBy],
    ['pass', 'named_conflict', 'OQ-001'],
  );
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
 * contract is rebuilt from the seed plus the agent's contract writes, using each write's own
 * tool-intent arguments (questions as asked, assumptions as recorded). B2 humans only answered
 * questions; no requirement was accepted, so the rebuilt requirements are the seed's.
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
  // Each write's own intent: the latest one before it in its run segment with the same call ID and
  // tool, used once (call IDs are agent-supplied and may repeat, including after a resume).
  let open = new Map();
  const contract = structuredClone(task.seed);
  for (const event of events) {
    if (event.type === 'run_start') open = new Map();
    if (event.type === 'tool_intent' && typeof event.data.id === 'string')
      open.set(event.data.name + '\n' + event.data.id, event.data.arguments);
    if (event.type !== 'contract_write') continue;
    const key = event.data.tool + '\n' + event.data.id;
    const args = open.get(key) ?? {};
    open.delete(key);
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
// (`cp ...`): [frozen index, recomputed index]. The review round 1 revision (run attribution and
// per-write intents) left every recomputed value as it was: each `cp` turn changed the tree with
// no other writer in it, and no B2 run repeats a call ID. See ADR 0057's 2026-12-04 note.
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
