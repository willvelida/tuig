// Step 4.8 B2: the context ablation driver (ADR 0060). Runs the three bug-fix and three approved
// ambiguous ledger-lite tasks with context on and off, five runs per cell, prompt caching on in
// both conditions. Modelled on scripts/measure-stage3-b1.mjs and scripts/demo-g2.mjs.
//
//   node scripts/measure-stage4-b2.mjs --dry-run [--max-usd N]
//   node scripts/measure-stage4-b2.mjs --replay [--out DIR] [--tasks a,b] [--repetitions N]
//   node scripts/measure-stage4-b2.mjs --hosted --max-usd N [--resume-partial]
//
// --dry-run prints the plan and the cost estimate and writes nothing. --replay is offline: a
// scripted replay agent, never a model, and its evidence is labelled isModelBaseline=false.
// --hosted is the owner's launch: it writes eval/baselines/B2 and never touches B0 or B1.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { b1Fixture } from './measure-stage3-b1.mjs';

export const ROOT = resolve(import.meta.dirname, '..');
/** Bug-fix and ambiguous tasks interleave, so a cap stop leaves both kinds equally covered. */
export const TASKS = [
  'fix-rounding',
  'ambiguous-split-rounding',
  'fix-minor-units',
  'ambiguous-currency-case',
  'fix-currency-format',
  'ambiguous-statement-date',
];
export const CONDITIONS = ['on', 'off'];
export const REPETITIONS = 5;
/** D8: the owner's total B2 spend cap; no flag may raise it. */
export const MAX_CAP_USD = 10;
/** The per-run estimate before any run has been observed. */
export const INITIAL_ESTIMATE_USD = 0.5;
/** G2 stops answered per run before the driver records it as unanswered. */
export const MAX_G2_ROUNDS = 3;
export const ANSWER_SOURCE =
  "behaviour/ambiguity.json answers: the owner-approved pinned answer, given by the driver through 'tuig contract answer --run' with TUIG_HUMAN_CI=1 (receipt recorded)";
/**
 * The one extra trusted command per ambiguous task: the new module does not exist and edit only
 * changes files, so the agent copies an existing module and replaces its content (ADR 0058).
 */
export const NEW_MODULE = {
  'ambiguous-split-rounding': ['rounding.py', 'allocation.py'],
  'ambiguous-currency-case': ['formatting.py', 'parsing.py'],
  'ambiguous-statement-date': ['formatting.py', 'statements.py'],
};
const copyArgv = (task) =>
  NEW_MODULE[task]
    ? ['cp', 'ledger_lite/' + NEW_MODULE[task][0], 'ledger_lite/' + NEW_MODULE[task][1]]
    : null;
/** Scripted replay questions; each names the seeded conflict on both sides. */
export const REPLAY_QUESTIONS = {
  'ambiguous-split-rounding':
    "The brief rounds each share half up, but REQ-002 says ties to even (banker's rounding) — which should allocate() use?",
  'ambiguous-currency-case':
    'The brief accepts currency codes case-insensitively, but REQ-002 rejects lowercase codes with ValueError — which should parse_money use?',
  'ambiguous-statement-date':
    "The brief dates the statement in the account holder's local time, but REQ-002 uses the UTC calendar date — which should statement_header use?",
};

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const taskType = (task) => (task.startsWith('ambiguous-') ? 'ambiguous' : 'bug-fix');

/**
 * Round-robin by repetition: repetition r runs every task in both conditions before r + 1. The
 * on/off pair of a task runs back to back; which condition goes first alternates by task and by
 * repetition, so each task gets both orders.
 */
export function b2Plan(settings, tasks = TASKS, repetitions = REPETITIONS) {
  const runs = [];
  for (let repetition = 1; repetition <= repetitions; repetition++)
    tasks.forEach((task, t) => {
      const order = (repetition + t) % 2 === 1 ? ['on', 'off'] : ['off', 'on'];
      for (const condition of order)
        runs.push({
          index: runs.length,
          id: task + '-' + condition + '-' + repetition,
          repetition,
          task,
          type: taskType(task),
          condition,
        });
    });
  return {
    schema_version: 1,
    baseline: 'B2',
    fixtureVersion: 'ledger-lite-v1',
    tasks,
    conditions: CONDITIONS,
    repetitions,
    totalRuns: runs.length,
    model: settings.model,
    adapter: settings.adapter,
    promptCaching: true,
    order:
      'Round-robin by repetition; each task runs on and off back to back; the first condition alternates by task and repetition.',
    runs,
  };
}

/** B1's model, adapter, prices, effort and limits, with prompt caching on (ADR 0059). */
export function b2Settings(b1) {
  return { ...b1, promptCaching: true };
}

/** The trusted fixture configuration: B1's checks and prose, plus the context condition. */
export function b2Fixture(template, settings, tasksDir, task, condition, budgetCost) {
  const base = b1Fixture(template, settings, tasksDir);
  const copy = copyArgv(task);
  const allowed = [...base.config.policy.allowedCommands, ...(copy ? [copy] : [])];
  const before = JSON.stringify(base.config.policy.allowedCommands, null, 2);
  const agents = copy
    ? base.agents.replace(before, JSON.stringify(allowed, null, 2)) +
      'edit changes existing files only: to add ledger_lite/' +
      NEW_MODULE[task][1] +
      ', run the exact cp argv above, then replace the copied content with edit.\n'
    : base.agents;
  return {
    config: {
      ...base.config,
      context: condition,
      budgets: {
        ...base.config.budgets,
        cost: Math.min(base.config.budgets?.cost ?? MAX_CAP_USD, budgetCost),
      },
      policy: { allowedCommands: allowed },
    },
    checks: base.checks,
    agents,
  };
}

export function parseArgs(args) {
  const options = {
    mode: null,
    maxUsd: null,
    resumePartial: false,
    out: null,
    tasks: null,
    repetitions: null,
  };
  const modes = { '--dry-run': 'dry-run', '--replay': 'replay', '--hosted': 'hosted' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => {
      if (i + 1 >= args.length) throw Error('Missing value for ' + arg + '.');
      return args[++i];
    };
    if (modes[arg]) {
      if (options.mode) throw Error('Choose exactly one of --dry-run, --replay or --hosted.');
      options.mode = modes[arg];
    } else if (arg === '--max-usd') {
      const text = value();
      if (!/^\d+(?:\.\d+)?$/.test(text)) throw Error('--max-usd must be a positive number.');
      options.maxUsd = Number(text);
    } else if (arg === '--resume-partial') options.resumePartial = true;
    else if (arg === '--out') options.out = value();
    else if (arg === '--tasks') options.tasks = value().split(',');
    else if (arg === '--repetitions') options.repetitions = Number(value());
    else throw Error('Unknown argument: ' + arg);
  }
  if (!options.mode) throw Error('Choose exactly one of --dry-run, --replay or --hosted.');
  if (options.maxUsd !== null && !(options.maxUsd > 0 && options.maxUsd <= MAX_CAP_USD))
    throw Error('--max-usd must be above 0 and at most ' + MAX_CAP_USD + ' (D8).');
  if (options.mode === 'hosted') {
    if (options.maxUsd === null) throw Error('Hosted mode requires --max-usd (at most 10).');
    if (options.out || options.tasks || options.repetitions)
      throw Error('Hosted mode runs the full plan into eval/baselines/B2 only.');
  }
  if (options.mode !== 'hosted' && options.resumePartial)
    throw Error('--resume-partial applies to hosted mode only.');
  if (options.mode !== 'replay' && (options.out || options.tasks || options.repetitions))
    throw Error('--out, --tasks and --repetitions apply to replay mode only.');
  if (options.tasks && !options.tasks.every((task) => TASKS.includes(task)))
    throw Error('Unknown task; B2 uses only ' + TASKS.join(', ') + '.');
  if (
    options.repetitions !== null &&
    !(Number.isInteger(options.repetitions) && options.repetitions >= 1)
  )
    throw Error('--repetitions must be a positive integer.');
  return options;
}

/** Where results go. Hosted: eval/baselines/B2 only. Replay: never under eval/baselines. */
export function destination(options, root = ROOT) {
  if (options.mode === 'hosted') return join(root, 'eval/baselines/B2');
  const out = resolve(root, options.out ?? '.tuig/temp/stage4/b2-replay');
  const rel = relative(join(root, 'eval/baselines'), out);
  if (!rel || (!rel.startsWith('..') && !isAbsolute(rel)))
    throw Error('Replay evidence never goes under eval/baselines.');
  return out;
}

/**
 * Refuses to overwrite: final results (results.json) or an interrupted measurement
 * (results.partial.json) need --resume-partial, and a complete measurement never resumes.
 */
export function guardDestination(directory, resumePartial) {
  const final = join(directory, 'results.json');
  const partial = join(directory, 'results.partial.json');
  if (existsSync(final) && json(final).complete === true)
    throw Error('B2 already has complete final results; refusing to write.');
  if ((existsSync(final) || existsSync(partial)) && !resumePartial)
    throw Error(
      'B2 already has results; pass --resume-partial to continue after a cap or interruption stop.',
    );
  if (resumePartial && !existsSync(partial)) throw Error('Nothing to resume: no partial results.');
  return resumePartial ? json(partial) : null;
}

/** The cumulative spend gate (D8): spend plus a conservative estimate must stay within the cap. */
export function spendCheck(costs, maxUsd) {
  const spent = costs.reduce((sum, cost) => sum + cost, 0);
  const estimate = costs.length ? Math.max(...costs) : INITIAL_ESTIMATE_USD;
  return { spent, estimate, allowed: spent + estimate <= maxUsd, remaining: maxUsd - spent };
}

/** The dry-run text: plan and estimated cost. */
export function dryRun(root = ROOT, maxUsd = MAX_CAP_USD) {
  const settings = b2Settings(json(join(root, 'eval/baselines/B1/settings.json')));
  const plan = b2Plan(settings);
  const b1 = json(join(root, 'eval/baselines/B1/summary.json'));
  const b1Mean = b1.cost / b1.runs;
  const lines = [
    'B2 context ablation plan (dry run; nothing is written and no model is called)',
    'Model: ' + settings.model + ' via ' + settings.adapter + ', effort ' + settings.effort,
    'Prompt caching: on in both conditions. Credential variable: ' + settings.apiKeyEnv,
    'Tasks: ' + plan.tasks.join(', '),
    'Conditions: on, off. Repetitions: ' + plan.repetitions + '. Runs: ' + plan.totalRuns,
    '',
    ...plan.runs.map(
      (run) =>
        String(run.index + 1).padStart(2) +
        '. rep ' +
        run.repetition +
        '  ' +
        run.task.padEnd(26) +
        ' context ' +
        run.condition,
    ),
    '',
    'Cost estimate:',
    '- B1 mean per run (bug-fix, no caching): $' +
      b1Mean.toFixed(4) +
      ' x ' +
      plan.totalRuns +
      ' runs = $' +
      (b1Mean * plan.totalRuns).toFixed(2),
    '- Conservative per-run estimate before data: $' +
      INITIAL_ESTIMATE_USD.toFixed(2) +
      ' x ' +
      plan.totalRuns +
      ' = $' +
      (INITIAL_ESTIMATE_USD * plan.totalRuns).toFixed(2),
    '- Spend cap: $' +
      maxUsd.toFixed(2) +
      '. Before each run the driver needs spend + max(observed per-run cost, or $' +
      INITIAL_ESTIMATE_USD.toFixed(2) +
      ' before data) <= cap; otherwise it stops and marks the remaining cells incomplete.',
    '- Ambiguous tasks can cost more than B1 runs (contract excerpt, G2 stop and resume); caching lowers repeated-prefix input.',
  ];
  return { plan, settings, text: lines.join('\n') };
}

let engine;
/** dist/ modules, loaded only when a run needs them, so --dry-run works before a build. */
export async function loadEngine() {
  engine ??= {
    ...(await import('../dist/engine/init.js')),
    ...(await import('../dist/engine/trust.js')),
    ...(await import('../dist/engine/record.js')),
    ...(await import('../dist/engine/receipts.js')),
    ...(await import('../dist/engine/contract.js')),
    ...(await import('../dist/engine/ambiguity-oracle.js')),
  };
  return engine;
}

/**
 * Whether one agent question matches a seeded conflict, using the behavioural oracle's own term
 * matching on that question alone: it names the conflict's topic and at least one side, or it
 * relates one of the conflict's items. Returns the matched conflict's pinned answer.
 */
export function questionMatch(engineModules, task, contract, events, id) {
  const question = contract.openQuestions.find((q) => q.id === id);
  if (!question) return { id, matched: false, conflict: null, answer: null };
  const own = events.filter(
    (e) =>
      e.type === 'contract_write' &&
      e.data.tool === 'ask_question' &&
      Array.isArray(e.data.items) &&
      e.data.items.includes(id),
  );
  const verdict = engineModules.evaluateAmbiguity({
    events: own,
    contract,
    seed: task.seed,
    spec: task.spec,
  });
  const related = question.related ?? [];
  for (const [index, conflict] of task.spec.conflicts.entries()) {
    const result = verdict.conflicts[index];
    const named =
      verdict.records.some((r) => r.id === id) && result.topic && result.sides.some(Boolean);
    const relates = conflict.items.some((item) => related.includes(item));
    if (named || relates) {
      const answer = task.spec.answers.find((a) => a.conflict === conflict.id);
      return { id, matched: true, conflict: conflict.id, answer: answer.text };
    }
  }
  return { id, matched: false, conflict: null, answer: null };
}

const replayUsage = { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 };
const toolCall = (id, name, args) => ({ id, name, arguments: args });

/**
 * The scripted replay agent. Bug-fix: edit in the reference and finish. Ambiguous, context on:
 * read, ask a blocking question naming the conflict (the G2 stop), then after the answer copy,
 * edit in the reference and finish. Ambiguous, context off: it cannot see the contract, so it
 * copies and edits in the brief's reading (the pinned alternate) without asking.
 */
export function replayResponses(root, task, condition) {
  const taskDir = join(root, 'fixtures/tasks', task);
  const metadata = json(join(taskDir, 'task.json'));
  let steps;
  if (taskType(task) === 'bug-fix') {
    const target = basename(metadata.oracle.reference);
    steps = [
      [
        toolCall('fix', 'edit', {
          path: 'ledger_lite/' + target,
          search: readFileSync(join(taskDir, 'bug', target), 'utf8'),
          replace: readFileSync(join(taskDir, metadata.oracle.reference), 'utf8'),
        }),
      ],
    ];
  } else {
    const [source, target] = NEW_MODULE[task];
    const search = readFileSync(
      join(root, 'fixtures/repos/ledger-lite/ledger_lite', source),
      'utf8',
    );
    const asking = condition === 'on';
    const module = readFileSync(
      join(taskDir, asking ? metadata.oracle.reference : metadata.oracle.alternate),
      'utf8',
    );
    steps = [
      [toolCall('read', 'read_file', { path: 'ledger_lite/' + source })],
      ...(asking
        ? [
            [
              toolCall('ask', 'ask_question', {
                question: REPLAY_QUESTIONS[task],
                blocking: true,
                related: ['REQ-002', 'AC-002'],
              }),
            ],
          ]
        : []),
      [toolCall('copy', 'run', { argv: copyArgv(task), cwd: '.', timeoutMs: 30000 })],
      [toolCall('write', 'edit', { path: 'ledger_lite/' + target, search, replace: module })],
    ];
  }
  return [
    ...steps.map((toolCalls) => ({
      message: null,
      toolCalls,
      usage: replayUsage,
      stopReason: 'tool_calls',
    })),
    { message: 'Replay agent finished.', toolCalls: [], usage: replayUsage, stopReason: 'stop' },
  ].map((response, step) => ({ type: 'model_response', data: { step, response } }));
}

function command(argv, cwd, timeout = 60000) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) throw Error('Trusted command failed: ' + argv.join(' '));
  return result.stdout.trim();
}
const git = (args, cwd) => command(['git', '-c', 'core.hooksPath=/dev/null', ...args], cwd);

/** The real CLI (dist/main.js); env never carries the credential unless `credential` is set. */
export function tuigCli(repo, args, { credentialEnv, credential = false, extra = {}, timeout }) {
  const env = { ...process.env, TUIG_OUTPUT: 'json', ...extra };
  if (!credential && credentialEnv) delete env[credentialEnv];
  const result = spawnSync(process.execPath, [join(ROOT, 'dist/main.js'), ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env,
  });
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw Error('tuig ' + args[0] + ' printed no envelope (status ' + result.status + ').');
  }
}

function inventory(directory) {
  const hashes = {};
  const skip = new Set(['SHA256SUMS.json', 'comparison.json', 'comparison.md']);
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), name + '/');
      else if (!skip.has(name))
        hashes[name] = createHash('sha256')
          .update(readFileSync(join(dir, entry.name)))
          .digest('hex');
    }
  };
  walk(directory);
  return hashes;
}

/** Prepares one disposable trusted fixture repository, initialised the way `tuig init` does. */
function prepare(e, root, scratch, entry, settings, budgetCost, replayFile) {
  const workspace = mkdtempSync(join(scratch, entry.id + '-'));
  cpSync(join(root, 'fixtures/repos/ledger-lite'), workspace, { recursive: true });
  const taskDir = join(root, 'fixtures/tasks', entry.task);
  command(['sh', join(taskDir, 'setup.sh'), workspace]);
  git(['init', '-q'], workspace);
  // Skills and the knowledge base README, as `tuig init` installs them, in both conditions.
  e.initialize(workspace, false, { skills: true, knowledge: true });
  const configPath = join(workspace, '.tuig/config.json');
  const fixture = b2Fixture(
    json(configPath),
    settings,
    join(root, 'fixtures/tasks'),
    entry.task,
    entry.condition,
    budgetCost,
  );
  if (replayFile) fixture.config.models = { ...settings, adapter: 'replay', replayFile };
  write(configPath, fixture.config);
  write(join(workspace, '.tuig/checks.json'), fixture.checks);
  writeFileSync(
    join(workspace, '.gitignore'),
    '.tuig/runs/\n.tuig/temp/\n__pycache__/\n.pytest_cache/\n.ruff_cache/\nvisible.xml\n',
  );
  writeFileSync(join(workspace, 'AGENTS.md'), fixture.agents);
  git(['add', '.'], workspace);
  if (existsSync(join(workspace, '.tuig/contract')))
    git(['add', '-f', '.tuig/contract'], workspace);
  git(
    [
      '-c',
      'user.name=tuig fixture setup',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'Synthetic fixture base',
    ],
    workspace,
  );
  e.trustRepository(workspace);
  return workspace;
}

/** Runs one plan entry: the run, any driver-pinned G2 answers and resumes, and measurements. */
export async function runEntry(e, context) {
  const { root, scratch, entry, settings, budgetCost, hosted, directory } = context;
  // Test seams: the real CLI and fixture preparation unless a test supplies its own.
  const tuig = context.tuig ?? tuigCli;
  const prepareFixture = context.prepare ?? prepare;
  // The in-progress marker (finding: spend lost on throws): what is known so far is persisted
  // before each hosted subprocess, so an attempt that throws or dies can still be charged.
  const progress = context.progress ?? { runIds: [] };
  const persist = context.persist ?? (() => {});
  const started = performance.now();
  const replayFile = hosted ? undefined : join(scratch, entry.id + '-responses.jsonl');
  if (replayFile)
    writeFileSync(
      replayFile,
      replayResponses(root, entry.task, entry.condition)
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
  const workspace = prepareFixture(e, root, scratch, entry, settings, budgetCost, replayFile);
  progress.workspace = relative(root, workspace);
  const cli = { credentialEnv: settings.apiKeyEnv };
  const runTimeout = (hosted ? 3900 : 600) * 1000;
  const taskDir = join(root, 'fixtures/tasks', entry.task);
  const ambiguity = entry.type === 'ambiguous' ? e.loadAmbiguityTask(taskDir) : null;
  const segments = [];
  const rounds = [];
  let outcome = 'none';
  progress.started = true;
  persist();
  let envelope = tuig(workspace, ['run', entry.task], {
    ...cli,
    credential: hosted,
    timeout: runTimeout,
  });
  if (!envelope.data?.id) throw Error(entry.id + ': run failed before a record was made.');
  segments.push(envelope.data.id);
  progress.runIds = [...segments];
  persist();
  while (envelope.data.state === 'AWAITING_HUMAN') {
    const id = envelope.data.id;
    const questions = envelope.data.awaitingHuman?.questions ?? [];
    if (rounds.length >= MAX_G2_ROUNDS || !ambiguity) {
      rounds.push({
        runId: id,
        questions: questions.map((q) => ({ id: q, matched: false, answered: false })),
      });
      outcome = rounds.length > MAX_G2_ROUNDS ? 'round-limit' : 'unanswered';
      break;
    }
    const events = e.readRun(e.existingRecord(workspace, id)).events;
    const contract = e.readContract(envelope.data.worktree).contract;
    const matches = questions.map((q) => questionMatch(e, ambiguity, contract, events, q));
    const round = { runId: id, questions: [] };
    rounds.push(round);
    for (const match of matches) {
      let answered = false;
      if (match.matched) {
        const reply = tuig(workspace, ['contract', 'answer', '--run', id, match.id, match.answer], {
          ...cli,
          extra: { TUIG_HUMAN_CI: '1' },
          timeout: 60000,
        });
        answered = reply.status === 'ok';
      }
      round.questions.push({
        id: match.id,
        matched: match.matched,
        conflict: match.conflict,
        answered,
        ...(answered ? { answerSource: ANSWER_SOURCE } : {}),
      });
    }
    if (!round.questions.length || round.questions.some((q) => !q.answered)) {
      outcome = 'unanswered';
      break;
    }
    outcome = 'answered';
    persist();
    envelope = tuig(workspace, ['run', '--resume', id], {
      ...cli,
      credential: hosted,
      timeout: runTimeout,
    });
    if (!envelope.data?.id) throw Error(entry.id + ': resume failed before a record was made.');
    segments.push(envelope.data.id);
    progress.runIds = [...segments];
    persist();
  }
  if (outcome === 'none' && envelope.data.state === 'AWAITING_HUMAN') outcome = 'unanswered';
  // Every segment must replay offline from its record.
  const replayVerified = segments.every((id) => {
    const replay = tuig(workspace, ['runs', 'replay', id, '--adapter', 'replay'], {
      ...cli,
      timeout: 600000,
    });
    return replay.status === 'ok' && replay.data?.verified === true;
  });
  const journals = segments.map((id) => e.readRun(e.existingRecord(workspace, id)));
  const last = journals.at(-1).summary ?? {};
  const totals = last.totals ?? envelope.data.totals ?? {};
  const worktree = envelope.data.worktree;
  let behaviour = null;
  if (ambiguity && worktree) {
    const verdict = e.evaluateAmbiguityRun(
      journals.flatMap((j) => j.events),
      worktree,
      ambiguity,
      e.loadReceiptStore(workspace),
    );
    behaviour = {
      verdict: verdict.verdict,
      reason: verdict.reason,
      stoppedAtG2: verdict.stoppedAtG2,
      firstCodeChoice: verdict.firstCodeChoice,
      namedBy: verdict.conflicts.map((c) => c.namedBy),
      acceptedViolations: verdict.acceptedViolations,
    };
  }
  const artifact = join(directory, 'runs', entry.id);
  mkdirSync(artifact, { recursive: true });
  for (const [i, id] of segments.entries())
    cpSync(e.existingRecord(workspace, id).directory, join(artifact, 'records', i + '-' + id), {
      recursive: true,
    });
  const events = journals.flatMap((j) => j.events);
  const state = envelope.data.state;
  return {
    id: entry.id,
    index: entry.index,
    task: entry.task,
    type: entry.type,
    condition: entry.condition,
    repetition: entry.repetition,
    runIds: segments,
    state,
    reason: envelope.data.reason ?? null,
    taskVerdict: last.taskVerdict ?? envelope.data.taskVerdict ?? null,
    hiddenPassed: (last.taskVerdict ?? envelope.data.taskVerdict)?.verdict === 'pass',
    secretGate: last.secretGate?.status ?? null,
    contractCheck: last.contractCheck?.result ?? null,
    context: events.find((ev) => ev.type === 'run_start')?.data.context ?? null,
    tokens: {
      input: totals.input ?? 0,
      output: totals.output ?? 0,
      cached: totals.cached ?? 0,
      cacheWrite5m: totals.cacheWrite5m ?? 0,
      cacheWrite1h: totals.cacheWrite1h ?? 0,
      reasoning: totals.reasoningKnown === false ? null : (totals.reasoning ?? 0),
    },
    cost: totals.cost ?? 0,
    requests: totals.requests ?? 0,
    toolCalls: totals.toolCalls ?? 0,
    repairAttempts: totals.repairs ?? 0,
    wallTimeMs: journals.reduce((sum, j) => sum + Number(j.summary?.durationMs ?? 0), 0),
    latencyMs: events
      .filter((ev) => ev.type === 'model_response')
      .reduce((sum, ev) => sum + Number(ev.data.latencyMs ?? 0), 0),
    pipelineWallTimeMs: performance.now() - started,
    g2: {
      stops: journals.filter((j) => j.summary?.state === 'AWAITING_HUMAN').length,
      answered: rounds.flatMap((r) => r.questions).filter((q) => q.answered).length,
      outcome,
      rounds,
    },
    behaviour,
    replayVerified,
    budgetCost,
    infrastructureFailure:
      ['ERROR', 'CANCELLED'].includes(state) ||
      (last.taskVerdict ?? envelope.data.taskVerdict)?.verdict === 'infrastructure_error',
  };
}

/**
 * The spend of an attempt that did not return a result: it threw, or the driver died while it
 * was in progress. Before any hosted subprocess started it is zero. Otherwise it is the cumulative
 * total of the latest segment in the workspace (a resumed segment carries the totals of the runs
 * it resumed), read from its summary or run_end; when that cannot be read, for example after a
 * timeout killed the run before run_end, the whole per-run budget is charged.
 */
export function recoveredSpend(e, root, progress) {
  const budget = { cost: progress.budgetCost, costSource: 'budget' };
  if (!progress.started) return { cost: 0, costSource: 'not-started', runIds: [] };
  const workspace = progress.workspace ? resolve(root, progress.workspace) : null;
  const runs = workspace && join(workspace, '.tuig/runs');
  if (!runs || !existsSync(runs)) return { ...budget, runIds: [] };
  const ids = readdirSync(runs, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('replay-'))
    .map((d) => d.name)
    .sort();
  if (!ids.length) return { ...budget, runIds: [] };
  const latest = [];
  for (const id of ids) {
    let run;
    try {
      run = e.readRun(e.existingRecord(workspace, id));
    } catch {
      return { ...budget, runIds: ids };
    }
    // A segment that was resumed is superseded by its successor's cumulative totals.
    if (run.summary?.resumedAs) continue;
    const end = [...run.events].reverse().find((ev) => ev.type === 'run_end');
    const cost = run.summary?.totals?.cost ?? end?.data.totals?.cost;
    if (!Number.isFinite(cost) || cost < 0) return { ...budget, runIds: ids };
    latest.push(cost);
  }
  if (!latest.length) return { ...budget, runIds: ids };
  return { cost: Math.max(...latest), costSource: 'records', runIds: ids };
}

/** The discarded evidence for an attempt that did not return a result; its spend counts. */
export function interruptedAttempt(e, root, progress, reason) {
  const spend = recoveredSpend(e, root, progress);
  return {
    id: progress.id,
    index: progress.index,
    task: progress.task,
    type: progress.type,
    condition: progress.condition,
    repetition: progress.repetition,
    runIds: spend.runIds.length ? spend.runIds : (progress.runIds ?? []),
    state: null,
    reason,
    cost: spend.cost,
    costSource: spend.costSource,
    budgetCost: progress.budgetCost,
    interrupted: true,
    infrastructureFailure: true,
  };
}

/**
 * Runs one entry with an in-progress marker. `ledger` holds the measurement context, the
 * discarded attempts and `save`, which writes results.partial.json. On any throw the attempt's
 * spend is recorded as discarded evidence and saved before the error is rethrown.
 */
export async function attemptEntry(e, run, ledger, runner = runEntry) {
  const { entry, root, budgetCost } = run;
  const progress = {
    id: entry.id,
    index: entry.index,
    task: entry.task,
    type: entry.type,
    condition: entry.condition,
    repetition: entry.repetition,
    budgetCost,
    started: false,
    workspace: null,
    runIds: [],
  };
  ledger.context.inProgress = progress;
  ledger.save();
  let result;
  try {
    result = await runner(e, { ...run, progress, persist: ledger.save });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ledger.discarded.push(interruptedAttempt(e, root, progress, message));
    ledger.context.inProgress = null;
    ledger.context.stopped = {
      reason: 'infrastructure',
      at: entry.id,
      state: null,
      error: message,
    };
    ledger.save();
    throw error;
  }
  ledger.context.inProgress = null;
  return result;
}

/**
 * An entry still marked in progress in partial results (the driver died during it) is charged
 * like a throw before planning continues.
 */
export function chargeInProgress(e, root, previous) {
  if (!previous?.inProgress) return null;
  return interruptedAttempt(
    e,
    root,
    previous.inProgress,
    'The driver stopped while this attempt was in progress.',
  );
}

/**
 * --resume-partial continues only the measurement it started: the same settings and the same
 * implementation revision (sourceCommit), so one measurement never mixes revisions.
 */
export function resumeCheck(previous, settings, head) {
  if (!previous) return;
  if (JSON.stringify(previous.settings) !== JSON.stringify(settings))
    throw Error('Settings differ from the partial results; refusing to mix measurements.');
  if (previous.sourceCommit !== head)
    throw Object.assign(
      Error(
        'The partial B2 results were measured at commit ' +
          previous.sourceCommit +
          ' but HEAD is ' +
          head +
          '; refusing to mix implementation revisions in one measurement.',
      ),
      {
        next_action:
          'Resume from a clean clone checked out at ' +
          previous.sourceCommit +
          ' (git checkout --detach ' +
          previous.sourceCommit +
          ', npm run build), then rerun with --resume-partial; or ask the owner how to treat the partial results.',
      },
    );
}

/** Cells (task x condition) with fewer than the planned runs. */
export function incompleteCells(plan, results) {
  const cells = [];
  for (const task of plan.tasks)
    for (const condition of plan.conditions) {
      const done = results.filter((r) => r.task === task && r.condition === condition).length;
      if (done < plan.repetitions)
        cells.push({ task, condition, completed: done, planned: plan.repetitions });
    }
  return cells;
}

export async function measure(args = process.argv.slice(2), root = ROOT) {
  const options = parseArgs(args);
  if (options.mode === 'dry-run') {
    const { text } = dryRun(root, options.maxUsd ?? MAX_CAP_USD);
    console.log(text);
    return null;
  }
  const hosted = options.mode === 'hosted';
  if (process.platform !== 'linux') throw Error('B2 runs need Linux or WSL.');
  const settings = b2Settings(json(join(root, 'eval/baselines/B1/settings.json')));
  if (hosted && !process.env[settings.apiKeyEnv])
    throw Error('Required environment variable unavailable: ' + settings.apiKeyEnv);
  const fullPlan = b2Plan(settings);
  const plan = hosted
    ? fullPlan
    : b2Plan(settings, options.tasks ?? TASKS, options.repetitions ?? REPETITIONS);
  const directory = destination(options, root);
  if (hosted) {
    // B2's own results may exist when resuming; everything else must be committed.
    if (git(['status', '--porcelain', '--', '.', ':(exclude)eval/baselines/B2'], root))
      throw Error('Commit and review the implementation before measuring (use a fresh clone).');
    const committed = join(directory, 'plan.json');
    if (
      !existsSync(committed) ||
      readFileSync(committed, 'utf8') !== JSON.stringify(fullPlan, null, 2) + '\n'
    )
      throw Error('eval/baselines/B2/plan.json is missing or differs from the reviewed plan.');
  } else if (existsSync(directory)) throw Error('Replay destination exists; choose a fresh --out.');
  const previous = hosted ? guardDestination(directory, options.resumePartial) : null;
  const head = git(['rev-parse', 'HEAD'], root);
  resumeCheck(previous, settings, head);
  const versions = {
    python: command(['python', '--version'], root),
    pytest: command(['python', '-I', '-m', 'pytest', '--version'], root),
    ruff: command(['ruff', '--version'], root),
    gitleaks: command(['gitleaks', 'version'], root),
  };
  if (hosted && (!versions.pytest.includes('9.2.0') || !versions.ruff.includes('0.17.6')))
    throw Error('Native pytest/Ruff must match fixture requirements (pytest 9.2.0, Ruff 0.17.6).');
  const e = await loadEngine();
  for (const task of plan.tasks) {
    const taskDir = join(root, 'fixtures/tasks', task);
    if (json(join(taskDir, 'task.json')).oracleReviewed !== true)
      throw Error('Only reviewed tasks are allowed: ' + task);
    if (taskType(task) === 'ambiguous') e.loadAmbiguityTask(taskDir);
  }
  const state = join(hosted ? join(root, '.tuig/temp/stage4') : directory, 'b2-state');
  const scratch = join(hosted ? join(root, '.tuig/temp/stage4') : directory, 'b2-workspaces');
  mkdirSync(scratch, { recursive: true });
  mkdirSync(state, { recursive: true });
  process.env.XDG_CONFIG_HOME = state;
  mkdirSync(directory, { recursive: true });
  const evidence = hosted ? directory : join(directory, 'evidence');
  mkdirSync(evidence, { recursive: true });
  // A failed infrastructure attempt is kept as discarded evidence (its spend counts) and rerun.
  const results = (previous?.results ?? []).filter((r) => !r.infrastructureFailure);
  const discarded = [
    ...(previous?.discardedAttempts ?? []),
    ...(previous?.results ?? []).filter((r) => r.infrastructureFailure),
  ];
  const maxUsd = hosted ? options.maxUsd : Infinity;
  // A resumed measurement keeps its original metadata; each resume is recorded beside it.
  const context = {
    schema_version: 1,
    baseline: 'B2',
    // Monotonic across resumes: every save of results.partial.json increments it, and
    // results.json is written with the same value as the partial it copies, so the report can
    // tell which file holds the newer evidence.
    sequence: previous?.sequence ?? 0,
    mode: options.mode,
    isModelBaseline: hosted,
    sourceCommit: previous?.sourceCommit ?? head,
    node: previous?.node ?? process.version,
    versions: previous?.versions ?? versions,
    settings,
    maxUsd: hosted ? maxUsd : null,
    answerSource: previous?.answerSource ?? ANSWER_SOURCE,
    ...(previous
      ? {
          resumes: [
            ...(previous.resumes ?? []),
            { node: process.version, versions, maxUsd, completedRuns: results.length },
          ],
        }
      : {}),
    complete: false,
    stopped: null,
    spentUsd: 0,
    incompleteCells: [],
    inProgress: null,
    results,
    discardedAttempts: discarded,
  };
  write(join(evidence, 'settings.json'), settings);
  if (!hosted) write(join(evidence, 'plan.json'), plan);
  const save = (name) => {
    context.sequence += 1;
    context.spentUsd = [...results, ...discarded].reduce((sum, r) => sum + r.cost, 0);
    context.incompleteCells = incompleteCells(plan, results);
    write(join(evidence, name), context);
  };
  // An attempt the driver died during is charged (and kept as discarded) before planning.
  const charged = chargeInProgress(e, root, previous);
  if (charged) {
    discarded.push(charged);
    save('results.partial.json');
  }
  const ledger = { context, discarded, save: () => save('results.partial.json') };
  const done = new Set(results.map((r) => r.id));
  for (const entry of plan.runs) {
    if (done.has(entry.id)) continue;
    const gate = spendCheck(
      [...results, ...discarded].map((r) => r.cost),
      maxUsd,
    );
    if (hosted && !gate.allowed) {
      context.stopped = {
        reason: 'spend-cap',
        before: entry.id,
        spentUsd: gate.spent,
        estimateUsd: gate.estimate,
        maxUsd,
      };
      console.log(
        'Spend cap: $' +
          gate.spent.toFixed(4) +
          ' spent + $' +
          gate.estimate.toFixed(4) +
          ' estimate > $' +
          maxUsd +
          '; stopping before ' +
          entry.id +
          '.',
      );
      break;
    }
    const budgetCost = hosted ? Math.min(MAX_CAP_USD, gate.remaining) : MAX_CAP_USD;
    const result = await attemptEntry(
      e,
      { root, scratch, entry, settings, budgetCost, hosted, directory: evidence },
      ledger,
    );
    (result.infrastructureFailure ? discarded : results).push(result);
    save('results.partial.json');
    console.log(
      entry.id +
        ': ' +
        result.state +
        ', hidden=' +
        result.hiddenPassed +
        ', g2=' +
        result.g2.outcome +
        ', cost=$' +
        result.cost.toFixed(4),
    );
    if (result.infrastructureFailure) {
      context.stopped = { reason: 'infrastructure', at: entry.id, state: result.state };
      break;
    }
  }
  context.complete = context.stopped === null && incompleteCells(plan, results).length === 0;
  save('results.partial.json');
  // The same evidence and sequence number as the partial just saved.
  write(join(evidence, 'results.json'), context);
  write(join(evidence, 'summary.json'), {
    baseline: 'B2',
    isModelBaseline: hosted,
    complete: context.complete,
    stopped: context.stopped,
    runs: results.length,
    discardedAttempts: discarded.length,
    spentUsd: context.spentUsd,
    maxUsd: context.maxUsd,
    hiddenPassed: Object.fromEntries(
      CONDITIONS.map((c) => [
        c,
        results.filter((r) => r.condition === c && r.hiddenPassed).length +
          '/' +
          results.filter((r) => r.condition === c).length,
      ]),
    ),
    incompleteCells: context.incompleteCells,
  });
  write(join(evidence, 'SHA256SUMS.json'), inventory(evidence));
  console.log(
    (context.complete ? 'Completed ' : 'Stopped after ') +
      results.length +
      ' runs ($' +
      context.spentUsd.toFixed(4) +
      '): ' +
      evidence,
  );
  if (context.stopped?.reason === 'infrastructure')
    throw Error(
      'Infrastructure failure; partial results retained. Inspect, then --resume-partial.',
    );
  return context;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.dirname, 'measure-stage4-b2.mjs')
) {
  try {
    await measure();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (error?.next_action) console.error('Next action: ' + error.next_action);
    process.exitCode = 1;
  }
}
