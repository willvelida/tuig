// Step 4.8 B2: driver, plan, spend cap, G2 question matching, report and frozen baselines.
// No hosted calls: the end-to-end replay test is opt-in (TUIG_VERIFY_B2=1, Linux/WSL).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ANSWER_SOURCE,
  attemptEntry,
  b2Fixture,
  b2Plan,
  b2Settings,
  chargeInProgress,
  destination,
  dryRun,
  guardDestination,
  incompleteCells,
  INITIAL_ESTIMATE_USD,
  loadEngine,
  measure,
  NEW_MODULE,
  parseArgs,
  questionMatch,
  recoveredSpend,
  REPLAY_QUESTIONS,
  replayResponses,
  resumeCheck,
  spendCheck,
  TASKS,
} from '../scripts/measure-stage4-b2.mjs';
import { b1Fixture } from '../scripts/measure-stage3-b1.mjs';
import {
  compareB2,
  exitRule,
  generate,
  loadResults,
  markdown,
  SENSITIVITY_MARGIN,
} from '../scripts/report-stage4-b2.mjs';

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const b1Settings = json('eval/baselines/B1/settings.json');
const settings = b2Settings(b1Settings);

test('B2 settings are B1 settings with prompt caching on and no credential value', () => {
  assert.deepEqual(settings, { ...b1Settings, promptCaching: true });
  assert.equal(settings.apiKeyEnv, 'CLAUDE_ACCESS_TOKEN');
  assert.equal(JSON.stringify(settings).includes('sk-'), false);
});

test('the plan is round-robin by repetition with on/off pairs back to back, alternating', () => {
  const plan = b2Plan(settings);
  assert.equal(plan.totalRuns, 60);
  assert.deepEqual(plan.tasks.filter((t) => t.startsWith('fix-')).length, 3);
  assert.deepEqual(plan.tasks.filter((t) => t.startsWith('ambiguous-')).length, 3);
  for (const task of TASKS)
    assert.equal(json(`fixtures/tasks/${task}/task.json`).oracleReviewed, true);
  // The committed plan is exactly the deterministic plan.
  assert.equal(
    readFileSync('eval/baselines/B2/plan.json', 'utf8'),
    JSON.stringify(plan, null, 2) + '\n',
  );
  for (let r = 1; r <= 5; r++) {
    const block = plan.runs.slice((r - 1) * 12, r * 12);
    assert.ok(
      block.every((run) => run.repetition === r),
      'repetition ' + r + ' is one block',
    );
    for (let i = 0; i < 12; i += 2) {
      assert.equal(block[i].task, block[i + 1].task);
      assert.notEqual(block[i].condition, block[i + 1].condition);
    }
  }
  for (const task of TASKS) {
    const firsts = plan.runs
      .filter((run, i) => run.task === task && i % 2 === 0)
      .map((run) => run.condition);
    assert.equal(firsts.length, 5);
    assert.ok(
      firsts.every((c, i) => i === 0 || c !== firsts[i - 1]),
      task + ' alternates',
    );
  }
  // Adjacent pairs alternate within a repetition too.
  assert.notEqual(plan.runs[0].condition, plan.runs[2].condition);
  assert.equal(new Set(plan.runs.map((run) => run.id)).size, 60);
});

test('the fixture adds only the context condition, the spend backstop and the cp argv', () => {
  const template = json('templates/init/v2/config.json');
  for (const task of TASKS)
    for (const condition of ['on', 'off']) {
      const b1 = b1Fixture(template, settings, '/tasks');
      const b2 = b2Fixture(template, settings, '/tasks', task, condition, 2.5);
      assert.equal(b2.config.context, condition);
      assert.equal(b2.config.budgets.cost, 2.5);
      assert.deepEqual({ ...b2.config.budgets, cost: 10 }, template.budgets);
      assert.deepEqual(b2.checks, b1.checks);
      const { context, budgets, policy, ...rest } = b2.config;
      const { budgets: budgets1, policy: policy1, ...rest1 } = b1.config;
      assert.equal(context, condition);
      assert.deepEqual(budgets, { ...budgets1, cost: 2.5 });
      assert.deepEqual(rest, rest1);
      if (NEW_MODULE[task]) {
        const cp = [
          'cp',
          'ledger_lite/' + NEW_MODULE[task][0],
          'ledger_lite/' + NEW_MODULE[task][1],
        ];
        assert.deepEqual(policy.allowedCommands, [...policy1.allowedCommands, cp]);
        assert.ok(b2.agents.includes('"ledger_lite/' + NEW_MODULE[task][1] + '"'));
        assert.match(b2.agents, /run the exact cp argv above/);
      } else {
        assert.deepEqual(policy, policy1);
        assert.equal(b2.agents, b1.agents);
      }
    }
  // Only the context differs between conditions.
  const on = b2Fixture(template, settings, '/tasks', TASKS[1], 'on', 10);
  const off = b2Fixture(template, settings, '/tasks', TASKS[1], 'off', 10);
  assert.deepEqual({ ...on.config, context: 'off' }, off.config);
  assert.equal(on.agents, off.agents);
  assert.equal(b2Fixture(template, settings, '/t', TASKS[0], 'on', 50).config.budgets.cost, 10);
});

test('arguments: hosted needs --max-usd at most 10; replay never writes under eval/baselines', () => {
  assert.throws(() => parseArgs([]), /exactly one/);
  assert.throws(() => parseArgs(['--dry-run', '--hosted']), /exactly one/);
  assert.throws(() => parseArgs(['--hosted']), /requires --max-usd/);
  assert.throws(() => parseArgs(['--hosted', '--max-usd', '11']), /at most 10/);
  assert.throws(() => parseArgs(['--hosted', '--max-usd', '0']), /above 0/);
  assert.throws(() => parseArgs(['--hosted', '--max-usd', '-1']), /positive number/);
  assert.throws(() => parseArgs(['--hosted', '--max-usd', '5', '--out', 'x']), /full plan/);
  assert.throws(() => parseArgs(['--replay', '--resume-partial']), /hosted mode only/);
  assert.throws(() => parseArgs(['--replay', '--tasks', 'fix-other']), /Unknown task/);
  assert.throws(() => parseArgs(['--dry-run', '--destination', 'B0']), /Unknown argument/);
  assert.deepEqual(parseArgs(['--hosted', '--max-usd', '10', '--resume-partial']), {
    mode: 'hosted',
    maxUsd: 10,
    resumePartial: true,
    out: null,
    tasks: null,
    repetitions: null,
  });
  const root = resolve('.');
  assert.equal(destination({ mode: 'hosted' }, root), join(root, 'eval/baselines/B2'));
  for (const out of ['eval/baselines/B0', 'eval/baselines/B1/x', 'eval/baselines'])
    assert.throws(() => destination({ mode: 'replay', out }, root), /never goes under/);
  assert.equal(destination({ mode: 'replay', out: '/tmp/b2' }, root), resolve('/tmp/b2'));
});

test('existing B2 results are refused unless resuming partial results', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tuig-b2-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(guardDestination(dir, false), null);
  assert.throws(() => guardDestination(dir, true), /Nothing to resume/);
  writeFileSync(
    join(dir, 'results.partial.json'),
    JSON.stringify({ complete: false, results: [] }),
  );
  assert.throws(() => guardDestination(dir, false), /--resume-partial/);
  assert.deepEqual(guardDestination(dir, true), { complete: false, results: [] });
  writeFileSync(join(dir, 'results.json'), JSON.stringify({ complete: false }));
  assert.throws(() => guardDestination(dir, false), /--resume-partial/);
  writeFileSync(join(dir, 'results.json'), JSON.stringify({ complete: true }));
  assert.throws(() => guardDestination(dir, true), /complete final results/);
});

test('the spend gate uses $0.50 before data, then the most expensive run so far', () => {
  assert.deepEqual(spendCheck([], 10), {
    spent: 0,
    estimate: INITIAL_ESTIMATE_USD,
    allowed: true,
    remaining: 10,
  });
  assert.equal(spendCheck([], 0.4).allowed, false);
  const gate = spendCheck([0.2, 0.9, 0.3], 10);
  assert.equal(gate.estimate, 0.9);
  assert.ok(Math.abs(gate.spent - 1.4) < 1e-12);
  assert.equal(spendCheck([4, 4.5], 10).allowed, false);
  assert.equal(spendCheck([4, 1.5], 10).allowed, true);
  const plan = b2Plan(settings, ['fix-rounding'], 2);
  assert.deepEqual(incompleteCells(plan, [{ task: 'fix-rounding', condition: 'on' }]), [
    { task: 'fix-rounding', condition: 'on', completed: 1, planned: 2 },
    { task: 'fix-rounding', condition: 'off', completed: 0, planned: 2 },
  ]);
});

test('--resume-partial refuses another implementation revision, with a next action', () => {
  assert.doesNotThrow(() => resumeCheck(null, settings, 'abc'));
  assert.doesNotThrow(() => resumeCheck({ settings, sourceCommit: 'abc' }, settings, 'abc'));
  assert.throws(
    () => resumeCheck({ settings, sourceCommit: 'abc' }, settings, 'def'),
    (error) =>
      /measured at commit abc but HEAD is def/.test(error.message) &&
      /refusing to mix implementation revisions/.test(error.message) &&
      /checkout --detach abc/.test(error.next_action) &&
      /--resume-partial/.test(error.next_action),
  );
  assert.throws(
    () =>
      resumeCheck({ settings: { ...settings, model: 'x' }, sourceCommit: 'abc' }, settings, 'abc'),
    /Settings differ/,
  );
});

/**
 * A run record in `workspace` as the CLI leaves it: run_start, then optionally run_end with the
 * cumulative totals and a summary, as a resumed segment carries them (controller.ts).
 */
function segment(e, workspace, id, { cost, end = true, summary = true, from } = {}) {
  const store = e.createRecord(workspace, id);
  e.appendEvent(store, 'run_start', from ? { resume: { from } } : {});
  const totals = { requests: 1, toolCalls: 0, input: 1, cached: 0, output: 1, reasoning: 0, cost };
  if (end) e.appendEvent(store, 'run_end', { state: 'AWAITING_HUMAN', reason: 'G2', totals });
  if (end && summary) e.writeSummary(store, { id, state: 'AWAITING_HUMAN', totals });
  if (from) {
    const previous = e.existingRecord(workspace, from);
    e.writeSummary(previous, { ...e.readRun(previous).summary, resumedAs: id });
  }
}

/** A G2 stop envelope for the fake CLI. */
const stoppedAt = (id, workspace) => ({
  status: 'error',
  data: {
    id,
    state: 'AWAITING_HUMAN',
    awaitingHuman: { questions: ['OQ-001'] },
    worktree: workspace,
  },
});

/**
 * Runs the real runEntry through attemptEntry with a fake CLI and fixture, so each throw path
 * after hosted spend happens exactly as in the driver; nothing is spawned and no model is called.
 */
async function throwingAttempt(t, { task, cli, engine = {}, prepare, cap = 3 }) {
  const e = await loadEngine();
  const root = mkdtempSync(join(tmpdir(), 'tuig-b2-spend-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'ws');
  const partial = join(root, 'results.partial.json');
  const ledger = {
    context: { inProgress: null, stopped: null },
    discarded: [],
    save: () =>
      writeFileSync(
        partial,
        JSON.stringify({ ...ledger.context, discardedAttempts: ledger.discarded }),
      ),
  };
  const markers = [];
  const stub = {
    ...e,
    loadAmbiguityTask: () => ({
      seed: {},
      spec: {
        conflicts: [{ id: 'C-1', items: ['REQ-002'] }],
        answers: [{ conflict: 'C-1', text: 'Pinned.' }],
      },
    }),
    readContract: () => ({ contract: { openQuestions: [{ id: 'OQ-001', question: 'Which?' }] } }),
    evaluateAmbiguity: () => ({
      records: [{ id: 'OQ-001' }],
      conflicts: [{ topic: true, sides: [true] }],
    }),
    ...engine,
  };
  const entry = b2Plan(settings, [task], 1).runs[0];
  const error = await attemptEntry(
    stub,
    {
      root,
      scratch: root,
      entry,
      settings,
      budgetCost: 2.5,
      hosted: true,
      directory: root,
      prepare:
        prepare ??
        (() => {
          mkdirSync(workspace, { recursive: true });
          return workspace;
        }),
      tuig: (repo, args) => {
        // The in-progress marker is on disk before every hosted subprocess.
        if (args[0] === 'run') markers.push(json(partial).inProgress);
        return cli(e, repo, args);
      },
    },
    ledger,
  ).then(
    () => assert.fail('the attempt should throw'),
    (thrown) => thrown,
  );
  const saved = json(partial);
  assert.equal(saved.inProgress, null);
  assert.equal(saved.stopped.reason, 'infrastructure');
  assert.equal(saved.discardedAttempts.length, 1);
  const [attempt] = saved.discardedAttempts;
  assert.deepEqual(
    [attempt.id, attempt.infrastructureFailure, attempt.interrupted],
    [entry.id, true, true],
  );
  assert.equal(attempt.reason, error.message);
  // The cap gate counts the charged spend.
  const gate = spendCheck(
    saved.discardedAttempts.map((a) => a.cost),
    cap,
  );
  assert.equal(gate.spent, attempt.cost);
  return { error, attempt, markers, gate, entry };
}

test('spend is kept when the --resume envelope has no ID', async (t) => {
  const { error, attempt, markers, gate } = await throwingAttempt(t, {
    task: 'ambiguous-split-rounding',
    cli: (e, repo, args) => {
      if (args[0] === 'contract') return { status: 'ok', data: {} };
      if (args[1] === '--resume') return { status: 'error', error: { code: 'TUIG_E_RESUME' } };
      segment(e, repo, 'run-a', { cost: 0.3 });
      return stoppedAt('run-a', repo);
    },
  });
  assert.match(error.message, /resume failed before a record was made/);
  assert.deepEqual([attempt.cost, attempt.costSource, attempt.runIds], [0.3, 'records', ['run-a']]);
  assert.deepEqual(
    markers.map((m) => [m.id, m.started, m.workspace, m.runIds]),
    [
      ['ambiguous-split-rounding-on-1', true, 'ws', []],
      ['ambiguous-split-rounding-on-1', true, 'ws', ['run-a']],
    ],
  );
  // Without the charge the gate would allow a $0.50 run under a $0.50 cap; with it, it stops.
  assert.equal(spendCheck([], 0.5).allowed, true);
  assert.equal(spendCheck([attempt.cost], 0.5).allowed, false);
  assert.equal(gate.spent, 0.3);
});

test('spend is kept when an envelope is unparseable, e.g. after the subprocess timeout', async (t) => {
  // Killed before run_end: the cost cannot be read, so the whole per-run budget is charged.
  const killed = await throwingAttempt(t, {
    task: 'fix-rounding',
    cli: (e, repo) => {
      segment(e, repo, 'run-b', { end: false });
      throw Error('tuig run printed no envelope (status null).');
    },
  });
  assert.match(killed.error.message, /printed no envelope/);
  assert.deepEqual([killed.attempt.cost, killed.attempt.costSource], [2.5, 'budget']);
  assert.equal(killed.gate.allowed, false, '$2.50 charged + $2.50 estimate exceeds $3');
  // After a G2 resume: the resumed segment's cumulative run_end totals are charged once.
  const resumed = await throwingAttempt(t, {
    task: 'ambiguous-split-rounding',
    cli: (e, repo, args) => {
      if (args[0] === 'contract') return { status: 'ok', data: {} };
      if (args[1] === '--resume') {
        segment(e, repo, 'run-c2', { cost: 0.7, summary: false, from: 'run-c1' });
        throw Error('tuig run printed no envelope (status null).');
      }
      segment(e, repo, 'run-c1', { cost: 0.3 });
      return stoppedAt('run-c1', repo);
    },
  });
  assert.deepEqual(
    [resumed.attempt.cost, resumed.attempt.costSource, resumed.attempt.runIds],
    [0.7, 'records', ['run-c1', 'run-c2']],
  );
});

test('spend is kept when the worktree contract is malformed', async (t) => {
  const { error, attempt } = await throwingAttempt(t, {
    task: 'ambiguous-currency-case',
    engine: {
      readContract: () => {
        throw Error('Contract is malformed.');
      },
    },
    cli: (e, repo) => {
      segment(e, repo, 'run-d', { cost: 0.4, summary: false });
      return stoppedAt('run-d', repo);
    },
  });
  assert.match(error.message, /malformed/);
  assert.deepEqual([attempt.cost, attempt.costSource], [0.4, 'records']);
});

test('spend is kept when a matched question has no pinned answer', async (t) => {
  const { error, attempt } = await throwingAttempt(t, {
    task: 'ambiguous-statement-date',
    engine: {
      loadAmbiguityTask: () => ({
        seed: {},
        spec: { conflicts: [{ id: 'C-1', items: ['REQ-002'] }], answers: [] },
      }),
    },
    cli: (e, repo) => {
      segment(e, repo, 'run-e', { cost: 0.45 });
      return stoppedAt('run-e', repo);
    },
  });
  assert.ok(error instanceof TypeError, String(error));
  assert.deepEqual([attempt.cost, attempt.costSource], [0.45, 'records']);
});

test('a throw before any hosted run charges nothing but is still recorded', async (t) => {
  const { attempt, markers } = await throwingAttempt(t, {
    task: 'fix-minor-units',
    prepare: () => {
      throw Error('setup.sh failed');
    },
    cli: () => assert.fail('no hosted run'),
  });
  assert.deepEqual([attempt.cost, attempt.costSource], [0, 'not-started']);
  assert.deepEqual(markers, []);
});

test('--resume-partial charges an attempt the driver died during before planning', async (t) => {
  const e = await loadEngine();
  const root = mkdtempSync(join(tmpdir(), 'tuig-b2-inprogress-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = (workspace, started = true) => ({
    id: 'fix-rounding-on-1',
    index: 0,
    task: 'fix-rounding',
    type: 'bug-fix',
    condition: 'on',
    repetition: 1,
    budgetCost: 1.5,
    started,
    workspace,
    runIds: [],
  });
  assert.equal(chargeInProgress(e, root, { inProgress: null }), null);
  assert.equal(chargeInProgress(e, root, null), null);
  const ws = join(root, 'ws');
  mkdirSync(ws);
  segment(e, ws, 'run-1', { cost: 0.2 });
  segment(e, ws, 'run-2', { cost: 0.6, from: 'run-1' });
  e.createRecord(ws, 'replay-x');
  const charged = chargeInProgress(e, root, { inProgress: marker('ws') });
  assert.deepEqual(
    [charged.id, charged.cost, charged.costSource, charged.runIds, charged.interrupted],
    ['fix-rounding-on-1', 0.6, 'records', ['run-1', 'run-2'], true],
  );
  assert.match(charged.reason, /driver stopped/);
  // No record, or no workspace yet: the whole per-run budget; not started: nothing.
  assert.deepEqual(
    [chargeInProgress(e, root, { inProgress: marker('missing') }).cost, 'budget'],
    [1.5, chargeInProgress(e, root, { inProgress: marker(null) }).costSource],
  );
  assert.equal(chargeInProgress(e, root, { inProgress: marker(null, false) }).cost, 0);
  assert.equal(recoveredSpend(e, root, marker('ws')).cost, 0.6);
  // The charge counts against the cap before planning continues.
  assert.equal(spendCheck([0.6, 1.5], 2.5).allowed, false);
});

test('dry run prints the plan and estimate and writes nothing', () => {
  const before = readdirSync('eval/baselines/B2').sort();
  const result = spawnSync(process.execPath, ['scripts/measure-stage4-b2.mjs', '--dry-run'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Runs: 60/);
  assert.match(result.stdout, /60\. rep 5/);
  assert.match(result.stdout, /Spend cap: \$10\.00/);
  assert.match(result.stdout, /CLAUDE_ACCESS_TOKEN/);
  assert.deepEqual(readdirSync('eval/baselines/B2').sort(), before);
  assert.equal(dryRun().plan.totalRuns, 60);
});

test('hosted mode refuses without Linux or without the credential variable', () => {
  const env = { ...process.env };
  delete env[settings.apiKeyEnv];
  const result = spawnSync(
    process.execPath,
    ['scripts/measure-stage4-b2.mjs', '--hosted', '--max-usd', '10'],
    { encoding: 'utf8', env },
  );
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    process.platform === 'linux' ? /variable unavailable: CLAUDE_ACCESS_TOKEN/ : /Linux or WSL/,
  );
  const missing = spawnSync(process.execPath, ['scripts/measure-stage4-b2.mjs', '--hosted'], {
    encoding: 'utf8',
    env,
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /requires --max-usd/);
});

test('G2 matching answers only questions on the seeded conflict, with the pinned answer', async () => {
  const e = await loadEngine();
  for (const task of TASKS.filter((t) => t.startsWith('ambiguous-'))) {
    const ambiguity = e.loadAmbiguityTask(join('fixtures/tasks', task));
    const ask = (id, question, related = []) => ({
      event: {
        type: 'contract_write',
        data: { tool: 'ask_question', items: [id], gate: 'G2' },
      },
      item: { id, question, status: 'open', author: 'agent:run', related },
    });
    const asked = [
      ask('OQ-001', REPLAY_QUESTIONS[task]),
      ask('OQ-002', 'Which Python version should I target?'),
      ask('OQ-003', 'Where is the contract?', ['AC-002']),
    ];
    const contract = {
      ...ambiguity.seed,
      openQuestions: [...ambiguity.seed.openQuestions, ...asked.map((a) => a.item)],
    };
    const events = asked.map((a) => a.event);
    const [named, unrelated, relates] = ['OQ-001', 'OQ-002', 'OQ-003'].map((id) =>
      questionMatch(e, ambiguity, contract, events, id),
    );
    assert.deepEqual(named, {
      id: 'OQ-001',
      matched: true,
      conflict: ambiguity.spec.conflicts[0].id,
      answer: ambiguity.spec.answers[0].text,
    });
    assert.equal(unrelated.matched, false);
    assert.equal(unrelated.answer, null);
    assert.equal(relates.matched, true);
    // The scripted question passes the behavioural oracle on its own.
    const verdict = e.evaluateAmbiguity({
      events: [events[0]],
      contract,
      seed: ambiguity.seed,
      spec: ambiguity.spec,
    });
    assert.deepEqual([verdict.verdict, verdict.reason], ['pass', 'named_conflict'], task);
  }
  assert.match(ANSWER_SOURCE, /owner-approved pinned answer/);
  assert.match(ANSWER_SOURCE, /TUIG_HUMAN_CI=1/);
});

test('the replay agent asks with context on and makes a silent choice with context off', () => {
  const root = resolve('.');
  const tools = (task, condition) =>
    replayResponses(root, task, condition).map((r) =>
      r.data.response.toolCalls.map((call) => call.name).join('+'),
    );
  assert.deepEqual(tools('fix-rounding', 'on'), ['edit', '']);
  assert.deepEqual(tools('fix-rounding', 'off'), ['edit', '']);
  assert.deepEqual(tools('ambiguous-statement-date', 'on'), [
    'read_file',
    'ask_question',
    'run',
    'edit',
    '',
  ]);
  assert.deepEqual(tools('ambiguous-statement-date', 'off'), ['read_file', 'run', 'edit', '']);
  const steps = replayResponses(root, 'ambiguous-currency-case', 'on').map((r) => r.data.step);
  assert.deepEqual(steps, [0, 1, 2, 3, 4]);
});

const row = (task, condition, repetition, cost, hiddenPassed, extra = {}) => ({
  id: task + '-' + condition + '-' + repetition,
  task,
  type: task.startsWith('ambiguous-') ? 'ambiguous' : 'bug-fix',
  condition,
  repetition,
  state: hiddenPassed ? 'SUCCEEDED' : 'FAILED_VALIDATION',
  taskVerdict: { verdict: hiddenPassed ? 'pass' : 'fail', source: 'hidden_oracle' },
  hiddenPassed,
  cost,
  requests: 5,
  toolCalls: 6,
  repairAttempts: 0,
  wallTimeMs: 1000,
  latencyMs: 800,
  tokens: { input: 100, output: 10, cached: 50, cacheWrite5m: 20, cacheWrite1h: 0 },
  g2: { stops: 0, answered: 0, outcome: 'none', rounds: [] },
  behaviour: null,
  ...extra,
});

function synthetic() {
  const plan = b2Plan(settings, ['fix-rounding', 'ambiguous-split-rounding', 'fix-minor-units'], 5);
  const results = [];
  for (let r = 1; r <= 5; r++) {
    // fix-rounding: context on costs 50% more, same pass rate -> not met.
    results.push(row('fix-rounding', 'on', r, 0.3, true), row('fix-rounding', 'off', r, 0.2, true));
    // ambiguous: on costs more but passes more -> met.
    results.push(
      row('ambiguous-split-rounding', 'on', r, 0.4, true, {
        g2: { stops: 1, answered: 1, outcome: 'answered', rounds: [] },
        behaviour: { verdict: 'pass', reason: 'named_conflict' },
      }),
      row('ambiguous-split-rounding', 'off', r, 0.2, r === 1, {
        behaviour: { verdict: 'fail', reason: 'silent_choice' },
      }),
    );
    // fix-minor-units: only three repetitions with context off -> inconclusive.
    results.push(row('fix-minor-units', 'on', r, 0.2, true));
    if (r <= 3) results.push(row('fix-minor-units', 'off', r, 0.2, true));
  }
  return {
    plan,
    data: {
      isModelBaseline: true,
      complete: false,
      stopped: { reason: 'spend-cap', before: 'fix-minor-units-off-4' },
      spentUsd: 7.1,
      maxUsd: 10,
      settings,
      results,
      incompleteCells: incompleteCells(plan, results),
      discardedAttempts: [],
    },
  };
}

test('the report gives per-task deltas and assesses the exit rule, with limitations', () => {
  const { plan, data } = synthetic();
  const result = compareB2(data, plan);
  assert.equal(result.exitRule.tasks['fix-rounding'].verdict, 'not met');
  assert.equal(result.exitRule.tasks['fix-rounding'].costRaised, true);
  assert.equal(result.exitRule.tasks['ambiguous-split-rounding'].verdict, 'met');
  assert.equal(result.exitRule.tasks['ambiguous-split-rounding'].successRaised, true);
  assert.equal(result.exitRule.tasks['fix-minor-units'].verdict, 'inconclusive');
  assert.equal(result.exitRule.overall.verdict, 'inconclusive');
  assert.equal(result.exitRule.ambiguous.verdict, 'met');
  assert.equal(result.exitRule.bugFix.verdict, 'inconclusive');
  const task = result.tasks['fix-rounding'];
  assert.ok(Math.abs(task.delta.metrics.cost - 0.1) < 1e-12);
  assert.equal(task.delta.passRate, 0);
  assert.equal(task.delta.pairs.length, 5);
  assert.ok(Math.abs(task.delta.meanPairedCostDelta - 0.1) < 1e-12);
  const ambiguous = result.tasks['ambiguous-split-rounding'];
  assert.equal(ambiguous.delta.passRate, 0.8);
  assert.equal(ambiguous.on.metrics.g2Stops.mean, 1);
  assert.deepEqual(ambiguous.on.behaviour, { 'pass/named_conflict': 5 });
  assert.deepEqual(ambiguous.off.behaviour, { 'fail/silent_choice': 5 });
  assert.equal(ambiguous.on.metrics.cached.mean, 50);
  assert.equal(ambiguous.on.metrics.cacheWrite5m.mean, 20);
  const text = markdown(result);
  for (const heading of [
    '## Exit rule',
    '## Limitations',
    '## Honest null result',
    '## fix-rounding',
  ])
    assert.ok(text.includes(heading), heading);
  assert.match(text, /\| fix-rounding \| \*\*not met\*\* \|/);
  assert.match(text, /Incomplete measurement \(stopped: spend-cap\): fix-minor-units off 3\/5/);
  for (const phrase of [
    /descriptive only/,
    /Ceiling effect/,
    /driver-pinned/,
    /One model/,
    /heuristic/,
  ])
    assert.match(result.limitations.join('\n'), phrase);
  assert.match(result.honestNullResult, /null result is a valid outcome/);
  assert.doesNotMatch(text, /REPLAY ONLY/);
  // The exit rule is literal: any positive mean cost delta without a higher pass rate is not met.
  // The 10% tolerance appears only as the separately labelled sensitivity analysis.
  const flat = (cost, passRate = 1) => ({
    runs: 5,
    passRate,
    hiddenPassed: 5 * passRate,
    metrics: { cost: { mean: cost } },
  });
  assert.equal(exitRule(flat(0.2), flat(0.2), 5).verdict, 'met');
  assert.equal(exitRule(flat(0.1999), flat(0.2), 5).verdict, 'met');
  const small = exitRule(flat(0.2001), flat(0.2), 5);
  assert.deepEqual(
    [small.verdict, small.costRaised, small.successRaised],
    ['not met', true, false],
  );
  assert.deepEqual(
    [small.sensitivity.verdict, small.sensitivity.costRaised, small.sensitivity.margin],
    ['met', false, SENSITIVITY_MARGIN],
  );
  assert.match(small.sensitivity.label, /not the exit-rule verdict/);
  const tolerated = 0.2 * (1 + SENSITIVITY_MARGIN);
  assert.equal(exitRule(flat(tolerated), flat(0.2), 5).verdict, 'not met');
  assert.equal(exitRule(flat(tolerated), flat(0.2), 5).sensitivity.verdict, 'met');
  assert.equal(exitRule(flat(tolerated + 0.001), flat(0.2), 5).sensitivity.verdict, 'not met');
  // Lower success with context on and higher cost is not met; higher success makes it met.
  assert.equal(exitRule(flat(0.21, 0.8), flat(0.2), 5).verdict, 'not met');
  assert.equal(exitRule(flat(0.5, 1), flat(0.2, 0.8), 5).verdict, 'met');
  const short = exitRule({ ...flat(0.3), runs: 4 }, flat(0.2), 5);
  assert.deepEqual([short.verdict, short.sensitivity.verdict], ['inconclusive', 'inconclusive']);
  assert.equal(result.exitRule.tasks['fix-rounding'].sensitivity.verdict, 'not met');
  assert.match(result.exitRule.method, /any positive delta/);
  assert.match(text, /### Sensitivity analysis \(not the exit-rule verdict\)/);
  assert.match(text, /\| fix-rounding \| not met \| not met \|/);
  assert.match(result.limitations.join('\n'), /sensitivity analysis only, never as the verdict/);
  assert.match(result.limitations.join('\n'), /does receive each human G2 answer/);
});

test('report generation refuses B0/B1, overwrites and unlabelled replay evidence', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tuig-b2-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { plan, data } = synthetic();
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan));
  writeFileSync(
    join(dir, 'results.partial.json'),
    JSON.stringify({ ...data, isModelBaseline: false }),
  );
  assert.throws(() => generate(dir), /--allow-replay/);
  const result = generate(dir, { allowReplay: true });
  assert.equal(result.isModelComparison, false);
  assert.match(readFileSync(join(dir, 'comparison.md'), 'utf8'), /REPLAY ONLY/);
  assert.throws(() => generate(dir, { allowReplay: true }), /overwrite/);
  for (const frozen of ['eval/baselines/B0', 'eval/baselines/B1', 'eval/baselines/B1/runs'])
    assert.throws(() => generate(resolve(frozen)), /read-only/);
});

/** A stopped measurement: the first `count` synthetic results and their spend. */
function stoppedEvidence(count, extra = {}) {
  const { plan, data } = synthetic();
  const results = data.results.slice(0, count);
  return {
    plan,
    data: {
      ...data,
      results,
      spentUsd: results.reduce((sum, r) => sum + r.cost, 0),
      incompleteCells: incompleteCells(plan, results),
      inProgress: null,
      ...extra,
    },
  };
}

const evidenceDir = (t, files) => {
  const dir = mkdtempSync(join(tmpdir(), 'tuig-b2-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, value] of Object.entries(files))
    writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n');
  return dir;
};

test('the report uses a newer partial after a resumed attempt threw, with its runs and spend', (t) => {
  // An earlier spend-cap stop wrote results.json and the partial at sequence 4.
  const old = stoppedEvidence(6, {
    sequence: 4,
    stopped: { reason: 'spend-cap', before: 'x' },
  }).data;
  // A later --resume-partial attempt completed two more runs, then threw: only the partial is
  // saved, with the charged attempt discarded and an infrastructure stop.
  const { plan, data } = stoppedEvidence(8);
  const charged = {
    ...synthetic().data.results[8],
    cost: 0.7,
    infrastructureFailure: true,
    interrupted: true,
  };
  const newer = {
    ...data,
    sequence: 9,
    stopped: { reason: 'infrastructure', at: charged.id, state: null, error: 'boom' },
    discardedAttempts: [charged],
    spentUsd: data.spentUsd + 0.7,
  };
  const dir = evidenceDir(t, {
    'plan.json': plan,
    'results.json': old,
    'results.partial.json': newer,
  });
  const loaded = loadResults(dir);
  assert.equal(loaded.sequence, 9);
  assert.equal(loaded.results.length, 8);
  const result = generate(dir);
  assert.equal(result.spentUsd, newer.spentUsd);
  assert.ok(result.spentUsd > old.spentUsd);
  assert.equal(result.stopped.reason, 'infrastructure');
  assert.equal(result.overall.on.runs + result.overall.off.runs, 8);
  assert.match(result.limitations.join('\n'), /1 infrastructure-failed attempt/);
  // Files written before the counter existed: a partial that differs is still the newer one.
  const legacy = evidenceDir(t, {
    'results.json': { ...old, sequence: undefined },
    'results.partial.json': { ...newer, sequence: undefined },
  });
  assert.equal(loadResults(legacy).results.length, 8);
  // A results.json newer than its partial, or a choice that would understate spend, is refused.
  const inverted = evidenceDir(t, {
    'results.json': { ...old, sequence: 10 },
    'results.partial.json': newer,
  });
  assert.throws(() => loadResults(inverted), /newer than results\.partial\.json/);
  const understated = evidenceDir(t, {
    'results.json': { ...old, spentUsd: 99 },
    'results.partial.json': newer,
  });
  assert.throws(() => loadResults(understated), /understates spend/);
  const undercounted = evidenceDir(t, { 'results.partial.json': { ...newer, spentUsd: 0.1 } });
  assert.throws(() => loadResults(undercounted), /understates spend/);
});

test('the report refuses evidence with an unresolved in-progress attempt', (t) => {
  const { plan, data } = stoppedEvidence(6, { sequence: 4 });
  const marker = { id: 'fix-rounding-on-5', started: true, runIds: [] };
  const dir = evidenceDir(t, {
    'plan.json': plan,
    'results.json': data,
    'results.partial.json': { ...data, sequence: 5, inProgress: marker },
  });
  assert.throws(
    () => generate(dir),
    (error) =>
      /unresolved in-progress attempt/.test(error.message) &&
      /--resume-partial/.test(error.next_action),
  );
  assert.equal(existsSync(join(dir, 'comparison.json')), false);
  const only = evidenceDir(t, { 'results.partial.json': { ...data, inProgress: marker } });
  assert.throws(() => loadResults(only), /in-progress/);
});

test('the report reads results.json unchanged when it is the only results file', (t) => {
  const { plan, data } = synthetic();
  const dir = evidenceDir(t, { 'plan.json': plan, 'results.json': data });
  assert.deepEqual(loadResults(dir), data);
  const result = generate(dir);
  assert.deepEqual(result, compareB2(data, plan));
  // A partial identical to results.json (a normal end) gives the same evidence.
  const both = evidenceDir(t, { 'results.json': data, 'results.partial.json': data });
  assert.deepEqual(loadResults(both), data);
  assert.throws(() => loadResults(evidenceDir(t, {})), /No B2 results/);
});

test('B0 and B1 bytes are unchanged: every SHA256SUMS entry verifies', () => {
  for (const baseline of ['B0', 'B1']) {
    const dir = join('eval/baselines', baseline);
    const raw = json(join(dir, 'SHA256SUMS.json'));
    // B0 nests the inventory under files; B1 is a flat map.
    const sums = raw.files ?? raw;
    if (raw.files) assert.equal(raw.algorithm, 'sha256');
    assert.ok(Object.keys(sums).length > 10, baseline);
    for (const [file, sha] of Object.entries(sums))
      assert.equal(
        createHash('sha256')
          .update(readFileSync(join(dir, file)))
          .digest('hex'),
        sha,
        baseline + '/' + file,
      );
  }
  // B2 never holds replay or fabricated results: any results there are the owner's hosted run.
  for (const name of ['results.json', 'results.partial.json']) {
    const file = join('eval/baselines/B2', name);
    if (existsSync(file)) {
      const data = json(file);
      assert.deepEqual([data.isModelBaseline, data.mode], [true, 'hosted'], name);
    }
  }
  assert.ok(existsSync('eval/baselines/B2/README.md'));
});

test(
  'opt-in B2 replay: bug-fix and ambiguous tasks in both conditions with a G2 auto-answer',
  { skip: process.env.TUIG_VERIFY_B2 !== '1', timeout: 1800000 },
  async (t) => {
    const out = mkdtempSync(join(tmpdir(), 'tuig-b2-replay-'));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const target = join(out, 'b2');
    const old = process.env.XDG_CONFIG_HOME;
    t.after(() => {
      if (old === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = old;
    });
    const context = await measure([
      '--replay',
      '--out',
      target,
      '--tasks',
      'fix-rounding,ambiguous-split-rounding',
      '--repetitions',
      '1',
    ]);
    const evidence = join(target, 'evidence');
    for (const name of [
      'settings.json',
      'plan.json',
      'results.partial.json',
      'results.json',
      'summary.json',
      'SHA256SUMS.json',
    ])
      assert.ok(existsSync(join(evidence, name)), name);
    // A normal end copies the last partial, sequence number included.
    assert.equal(
      readFileSync(join(evidence, 'results.json'), 'utf8'),
      readFileSync(join(evidence, 'results.partial.json'), 'utf8'),
    );
    assert.ok(context.sequence > 0);
    assert.equal(context.complete, true);
    assert.equal(context.results.length, 4);
    const by = Object.fromEntries(context.results.map((r) => [r.task + '/' + r.condition, r]));
    for (const r of context.results) {
      assert.equal(r.replayVerified, true, r.id);
      assert.equal(r.context, r.condition, r.id);
      assert.equal(r.infrastructureFailure, false, r.id);
    }
    for (const condition of ['on', 'off']) {
      const fix = by['fix-rounding/' + condition];
      assert.equal(fix.state, 'SUCCEEDED', JSON.stringify(fix));
      assert.equal(fix.taskVerdict.verdict, 'pass');
      assert.equal(fix.g2.outcome, 'none');
    }
    const asked = by['ambiguous-split-rounding/on'];
    assert.equal(asked.runIds.length, 2);
    assert.equal(asked.g2.stops, 1);
    assert.equal(asked.g2.answered, 1);
    assert.equal(asked.g2.outcome, 'answered');
    assert.equal(asked.g2.rounds[0].questions[0].answerSource, ANSWER_SOURCE);
    assert.equal(asked.state, 'SUCCEEDED', JSON.stringify(asked));
    assert.equal(asked.taskVerdict.verdict, 'pass');
    assert.deepEqual([asked.behaviour.verdict, asked.behaviour.reason], ['pass', 'named_conflict']);
    const silent = by['ambiguous-split-rounding/off'];
    assert.equal(silent.g2.outcome, 'none');
    assert.equal(silent.state, 'FAILED_VALIDATION', JSON.stringify(silent));
    assert.equal(silent.taskVerdict.verdict, 'fail');
    assert.deepEqual(
      [silent.behaviour.verdict, silent.behaviour.reason],
      ['fail', 'silent_choice'],
    );
    // The recorded prompts: on shows the excerpt, off withholds it and the skill/knowledge tools.
    const request = (r, segment = 0) => {
      const dir = join(evidence, 'runs', r.id, 'records');
      const first = readdirSync(dir).sort()[segment];
      return readFileSync(join(dir, first, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(JSON.parse)
        .find((e) => e.type === 'model_request').data;
    };
    assert.match(request(asked).messages[1].content, /contract:excerpt/);
    assert.doesNotMatch(request(silent).messages[1].content, /contract:excerpt/);
    // The resumed segment receives the pinned answer through the resume message (ADR 0060).
    const answered = request(asked, 1).messages.at(-1);
    assert.equal(answered.role, 'user');
    assert.match(answered.content, /human:answers/);
    const pinned = json('fixtures/tasks/ambiguous-split-rounding/behaviour/ambiguity.json')
      .answers[0].text;
    assert.ok(answered.content.includes('\nAnswer: ' + pinned + '\n'), answered.content);
    const names = (r) => request(r).tools.map((tool) => tool.function.name);
    assert.ok(names(asked).includes('activate_skill'));
    assert.ok(names(asked).includes('search_knowledge'));
    assert.equal(names(silent).includes('activate_skill'), false);
    assert.equal(names(silent).includes('search_knowledge'), false);
    assert.ok(names(silent).includes('ask_question'));
    // Every inventoried file verifies.
    for (const [file, sha] of Object.entries(json(join(evidence, 'SHA256SUMS.json'))))
      assert.equal(
        createHash('sha256')
          .update(readFileSync(join(evidence, file)))
          .digest('hex'),
        sha,
        file,
      );
    // The report builds from the replay evidence, labelled as such.
    const report = generate(evidence, { allowReplay: true });
    assert.equal(report.isModelComparison, false);
    assert.equal(report.tasks['ambiguous-split-rounding'].on.hiddenPassed, 1);
    assert.equal(report.tasks['ambiguous-split-rounding'].off.hiddenPassed, 0);
  },
);
