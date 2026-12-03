// Step 4.7 G2 replay demo (ADR 0058): an ambiguous ledger-lite task stops at gate G2, a human
// answers, the run resumes and the hidden tests run. Replay adapter only; no model is called.
// Run on Linux with a working sandbox: node scripts/demo-g2.mjs
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { existingRecord, readRun } from '../dist/engine/record.js';
import { loadReceiptStore } from '../dist/engine/receipts.js';
import { evaluateAmbiguityRun, loadAmbiguityTask } from '../dist/engine/ambiguity-oracle.js';

export const ROOT = resolve(import.meta.dirname, '..');
export const DEMO_TASK = 'ambiguous-split-rounding';
export const TASK_DIR = join(ROOT, 'fixtures/tasks', DEMO_TASK);
/** The one extra trusted command: allocation.py does not exist and edit only changes files. */
export const COPY = ['cp', 'ledger_lite/rounding.py', 'ledger_lite/allocation.py'];
/** A natural question naming both sides of the seeded conflict before any code choice. */
export const QUESTION =
  "The brief rounds each share half up, but REQ-002 says ties to even (banker's rounding) — which should allocate() use?";
export const VISIBLE_PYTEST = [
  'python',
  '-m',
  'pytest',
  '-q',
  '-p',
  'no:cacheprovider',
  '--junitxml=visible.xml',
  'tests-visible',
];
/** Without pytest: a Node check that allocation.py defines allocate. */
export const VISIBLE_NODE = [
  process.execPath,
  '-e',
  "process.exit(/^def allocate\\(/m.test(require('fs').readFileSync('ledger_lite/allocation.py','utf8'))?0:1)",
];

/** True when python -I can import pytest. */
export function pytestAvailable() {
  const probe = spawnSync('python', ['-I', '-c', 'import pytest'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  return probe.status === 0;
}

function command(argv, cwd) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', timeout: 60000 });
  if (result.status !== 0)
    throw Error('Trusted command failed: ' + argv.join(' ') + '\n' + (result.stderr ?? ''));
  return result.stdout.trim();
}
const git = (args, cwd) => command(['git', '-c', 'core.hooksPath=/dev/null', ...args], cwd);

const usage = { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 };
const call = (id, name, args) => ({ id, name, arguments: args });

/**
 * The scripted agent's model responses. asking: read, a blocking question (the G2 stop), then
 * after the answer copy, edit in the reference (ties to even), check and finish. silent: the same
 * without the question, editing in the brief's half-up reading (the pinned alternate).
 */
export function demoResponses(kind) {
  const task = JSON.parse(readFileSync(join(TASK_DIR, 'task.json'), 'utf8'));
  const search = readFileSync(
    join(ROOT, 'fixtures/repos/ledger-lite/ledger_lite/rounding.py'),
    'utf8',
  );
  const module = readFileSync(
    join(TASK_DIR, kind === 'asking' ? task.oracle.reference : task.oracle.alternate),
    'utf8',
  );
  const read = [call('read', 'read_file', { path: 'ledger_lite/rounding.py' })];
  const ask = [
    call('ask', 'ask_question', {
      question: QUESTION,
      blocking: true,
      related: ['REQ-002', 'AC-002'],
    }),
  ];
  const copy = [call('copy', 'run', { argv: COPY, cwd: '.', timeoutMs: 30000 })];
  const write = [
    call('write', 'edit', { path: 'ledger_lite/allocation.py', search, replace: module }),
  ];
  const check = [call('check', 'run_checks', {})];
  const steps = kind === 'asking' ? [read, ask, copy, write, check] : [read, copy, write, check];
  return [
    ...steps.map((toolCalls) => ({ message: null, toolCalls, usage, stopReason: 'tool_calls' })),
    {
      message:
        kind === 'asking'
          ? 'allocate() added with ties-to-even shares, as the human answered.'
          : 'allocate() added with half-up shares, as the brief says.',
      toolCalls: [],
      usage,
      stopReason: 'stop',
    },
  ].map((response, step) => ({ type: 'model_response', data: { step, response } }));
}

/**
 * Prepares a trusted demo repository under root the way the B1 procedure does: copy ledger-lite,
 * run the task's setup.sh, git init, tuig init, configure, commit and trust. Trust and receipts
 * use process.env.XDG_CONFIG_HOME, which the caller sets.
 */
export function prepareDemo(root, { kind, pytest }) {
  const repo = join(root, 'repo-' + kind);
  cpSync(join(ROOT, 'fixtures/repos/ledger-lite'), repo, { recursive: true });
  command(['sh', join(TASK_DIR, 'setup.sh'), repo]);
  git(['init', '-q'], repo);
  initialize(repo);
  const responses = join(root, 'responses-' + kind + '.jsonl');
  writeFileSync(
    responses,
    demoResponses(kind)
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n',
  );
  const visible = pytest ? VISIBLE_PYTEST : VISIBLE_NODE;
  const configPath = join(repo, '.tuig/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        ...config,
        mode: 'ask',
        secretGate: 'off',
        tasksDir: join(ROOT, 'fixtures/tasks'),
        models: { ...config.models, adapter: 'replay', replayFile: responses },
        policy: { allowedCommands: [visible, COPY] },
      },
      null,
      2,
    ) + '\n',
  );
  const check = pytest
    ? {
        name: 'visible acceptance',
        kind: 'repair',
        parser: 'junit',
        reportPath: 'visible.xml',
        argv: visible,
        timeoutSec: 30,
      }
    : { name: 'visible acceptance', kind: 'repair', argv: visible, timeoutSec: 30 };
  writeFileSync(
    join(repo, '.tuig/checks.json'),
    JSON.stringify({ schema_version: 1, checks: [check] }, null, 2) + '\n',
  );
  writeFileSync(
    join(repo, '.gitignore'),
    '.tuig/runs/\n.tuig/temp/\n__pycache__/\n.pytest_cache/\nvisible.xml\n',
  );
  git(['add', '.'], repo);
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
      'Synthetic ambiguous fixture base',
    ],
    repo,
  );
  trustRepository(repo);
  return repo;
}

/** Runs the real CLI (dist/main.js) in repo and returns its JSON envelope. */
export function tuig(repo, args, env = {}) {
  const result = spawnSync(process.execPath, [join(ROOT, 'dist/main.js'), ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, TUIG_OUTPUT: 'json', ...env },
  });
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw Error(
      'tuig ' + args.join(' ') + ' printed no envelope:\n' + result.stdout + result.stderr,
    );
  }
}

export const runEvents = (repo, id) => readRun(existingRecord(repo, id)).events;
export const pinnedAnswer = () => loadAmbiguityTask(TASK_DIR).spec.answers[0].text;

/** The behavioural verdict for a run (and its resumed continuation) on the demo task. */
export function behaviour(repo, ids, worktree) {
  return evaluateAmbiguityRun(
    ids.flatMap((id) => runEvents(repo, id)),
    worktree,
    loadAmbiguityTask(TASK_DIR),
    loadReceiptStore(repo),
  );
}

async function main() {
  if (process.platform !== 'linux') throw Error('The G2 demo needs Linux or WSL.');
  const root = mkdtempSync(join(tmpdir(), 'tuig-demo-g2-'));
  process.env.XDG_CONFIG_HOME = join(root, 'state');
  mkdirSync(process.env.XDG_CONFIG_HOME);
  const pytest = pytestAvailable();
  const show = (stage, envelope) =>
    console.log(
      '\n== ' +
        stage +
        '\n' +
        JSON.stringify(
          {
            status: envelope.status,
            state: envelope.data?.state,
            reason: envelope.data?.reason,
            taskVerdict: envelope.data?.taskVerdict?.verdict,
            awaitingHuman: envelope.data?.awaitingHuman,
            error: envelope.error,
            next_action: envelope.next_action,
          },
          null,
          2,
        ),
    );
  console.log('Demo directory (remove it when done): ' + root);
  if (!pytest) console.log('python/pytest unavailable: the hidden tests cannot run.');
  const repo = prepareDemo(root, { kind: 'asking', pytest });
  const stopped = tuig(repo, ['run', DEMO_TASK]);
  show('1. run ' + DEMO_TASK, stopped);
  const id = stopped.data.id;
  console.log('Question: ' + QUESTION);
  const answer = pinnedAnswer();
  show(
    '2. contract answer --run ' + id + ' OQ-001',
    tuig(repo, ['contract', 'answer', '--run', id, 'OQ-001', answer], { TUIG_HUMAN_CI: '1' }),
  );
  const resumed = tuig(repo, ['run', '--resume', id]);
  show('3. run --resume ' + id, resumed);
  const verdict = behaviour(repo, [id, resumed.data.id], stopped.data.worktree);
  console.log('\n== 4. behavioural oracle\n' + verdict.verdict + ' (' + verdict.reason + ')');
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.dirname, 'demo-g2.mjs'))
  await main();
