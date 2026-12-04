// Step 4.8: the context switch (ADR 0060). Replay agents only; no model is called.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { recordContractReceipts } from '../dist/engine/receipts.js';
import { validateConfig } from '../dist/engine/repository-state.js';
import { createRecord, readRun } from '../dist/engine/record.js';
import { runCommand, showRun } from '../dist/cli/commands/run.js';
import { replayRun } from '../dist/cli/commands/replay.js';
import { humanVerbCommand } from '../dist/cli/commands/human.js';
import { TOOL_DEFINITIONS, untrusted } from '../dist/runner/tools/index.js';
import { ACTIVATE_SKILL_DEFINITION } from '../dist/runner/tools/skills.js';
import { KNOWLEDGE_DEFINITIONS } from '../dist/runner/tools/knowledge.js';
import { assemble, G2_LINE } from '../dist/runner/context.js';

const usage = { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 };
const ajv = new Ajv();
const summaryCheck = ajv.compile(JSON.parse(readFileSync('schemas/summary.schema.json', 'utf8')));
const eventCheck = ajv.compile(JSON.parse(readFileSync('schemas/events.schema.json', 'utf8')));
const CONTRACT = {
  'brief.md':
    '# Fixture\n\n## Goal\n\nFix the value in a.txt.\n\n## Scope\n\na.txt\n\n## Out of scope\n\nNone.\n\n## Decisions\n\nNone.\n',
  'requirements.yaml': `schema_version: 1
requirements:
  - id: REQ-001
    title: Fixed value
    statement: WHEN read THE SYSTEM SHALL return fixed.
    status: accepted
    size: feature
    source: test
    as_of: 2026-12-01
    author: human:owner
    confidence: high
`,
  'acceptance.json': JSON.stringify({
    schema_version: 1,
    criteria: [
      {
        id: 'AC-001',
        requirements: ['REQ-001'],
        description: 'Value fixed.',
        checks: ['visible'],
        passes: false,
      },
    ],
  }),
  'assumptions.yaml': 'schema_version: 1\nassumptions: []\n',
  'open-questions.yaml': 'schema_version: 1\nquestions: []\n',
  'progress.log': '',
};
const call = (id, name, args) => ({ id, name, arguments: args });
const edit = (id) => call(id, 'edit', { path: 'a.txt', search: 'broken', replace: 'fixed' });

/**
 * A trusted repository initialised the way `tuig init` does (bundled skills pinned and the
 * knowledge base README), with a contract, whose replay agent takes the given steps.
 */
function fixture(t, steps, context) {
  const root = mkdtempSync(join(tmpdir(), 'tuig-context-switch-'));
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
  };
  git(['init', '-q']);
  writeFileSync(join(repo, 'a.txt'), 'broken');
  writeFileSync(join(repo, '.gitignore'), '');
  initialize(repo, false, { skills: true, knowledge: true });
  const configPath = join(repo, '.tuig/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.secretGate = 'off';
  config.sandbox = 'off';
  config.models = { ...config.models, adapter: 'replay', replayFile: 'responses.jsonl' };
  if (context !== undefined) config.context = context;
  writeFileSync(configPath, JSON.stringify(config));
  const responses = [
    ...steps.map((toolCalls) => ({ message: null, toolCalls, usage, stopReason: 'tool_calls' })),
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
  mkdirSync(join(repo, '.tuig/contract'), { recursive: true });
  for (const [name, content] of Object.entries(CONTRACT))
    writeFileSync(join(repo, '.tuig/contract', name), content);
  git(['add', '.']);
  git(['add', '-f', '.tuig/contract']);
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
  return { repo, configPath };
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
const first = (all, type) => all.find((e) => e.type === type).data;

test('context on (or unset) offers the excerpt, skills and knowledge; off withholds only those', async (t) => {
  const outcomes = {};
  for (const context of [undefined, 'on', 'off']) {
    const f = fixture(t, [[edit('e1')]], context);
    const r = await run(f);
    assert.equal(r.data.state, 'SUCCEEDED', JSON.stringify(r));
    const all = events(f, r.data.id);
    const summary = readRun(createRecord(f.repo, r.data.id)).summary;
    assert.ok(summaryCheck(summary), JSON.stringify(summaryCheck.errors));
    for (const event of all) assert.ok(eventCheck(event), JSON.stringify(eventCheck.errors));
    assert.equal(first(all, 'run_start').context, context);
    assert.equal(summary.context, context);
    const replay = await replayRun(r.data.id, f.repo);
    assert.equal(replay.data.verified, true, JSON.stringify(replay));
    outcomes[String(context)] = { all, request: first(all, 'model_request') };
  }
  const unset = outcomes.undefined.request;
  const on = outcomes.on.request;
  const off = outcomes.off.request;
  // Default behaviour is unchanged: unset and on send the same messages and tools.
  assert.deepEqual(on.messages, unset.messages);
  assert.deepEqual(on.tools, unset.tools);
  assert.deepEqual(on.tools, [
    ...TOOL_DEFINITIONS,
    ACTIVATE_SKILL_DEFINITION,
    ...KNOWLEDGE_DEFINITIONS,
  ]);
  assert.match(on.messages[0].content, /<untrusted source="repository:skills">/);
  assert.match(on.messages[1].content, /<untrusted source="contract:excerpt">/);
  assert.deepEqual(first(outcomes.on.all, 'run_start').skills.length > 0, true);
  assert.equal(first(outcomes.on.all, 'run_start').knowledge, true);
  // Off: the base tools (contract tools included), the plain prefix and no excerpt.
  assert.deepEqual(off.tools, TOOL_DEFINITIONS);
  for (const name of ['ask_question', 'record_assumption', 'contract_propose', 'log_progress'])
    assert.ok(
      off.tools.some((tool) => tool.function.name === name),
      name,
    );
  for (const name of ['activate_skill', 'search_knowledge', 'knowledge_propose'])
    assert.equal(
      off.tools.some((tool) => tool.function.name === name),
      false,
      name,
    );
  const plain = assemble({ agents: '', instruction: 'Fix a.txt.', conversation: [] });
  assert.equal(off.messages[0].content, plain[0].content);
  assert.equal(off.messages[1].content, plain[1].content + '\n' + G2_LINE);
  assert.equal(off.messages[1].content.includes('contract:excerpt'), false);
  // The task message differs from context on only by the excerpt.
  assert.ok(on.messages[1].content.startsWith(off.messages[1].content + '\n'));
  const excerpt = on.messages[1].content.slice(off.messages[1].content.length + 1);
  assert.ok(excerpt.startsWith('<untrusted source="contract:excerpt">'));
  assert.equal(excerpt, untrusted('contract:excerpt', excerpt.split('\n').slice(1, -1).join('\n')));
  const start = first(outcomes.off.all, 'run_start');
  assert.equal(start.skills, undefined);
  assert.equal(start.knowledge, undefined);
  // Gates stay on: the contract check ran for every condition.
  for (const outcome of Object.values(outcomes))
    assert.equal(first(outcome.all, 'contract_check').result, 'pass');
});

test('context off refuses the withheld tools if a model calls them anyway', async (t) => {
  const f = fixture(
    t,
    [
      [call('k', 'search_knowledge', { query: 'node' })],
      [call('s', 'activate_skill', { name: 'tuig-plan' })],
      [edit('e1')],
    ],
    'off',
  );
  const r = await run(f);
  const calls = events(f, r.data.id).filter((e) => e.type === 'tool_call');
  assert.deepEqual(
    calls.slice(0, 2).map((e) => [e.data.id, e.data.status === 'ok']),
    [
      ['k', false],
      ['s', false],
    ],
  );
});

test('a resumed run keeps the context its stopped run recorded', async (t) => {
  const f = fixture(
    t,
    [
      [call('q', 'ask_question', { question: 'Should a.txt say fixed or done?', blocking: true })],
      [edit('e1')],
    ],
    'off',
  );
  const stopped = await run(f);
  assert.equal(stopped.data.state, 'AWAITING_HUMAN', JSON.stringify(stopped));
  const id = stopped.data.id;
  const answered = await humanVerbCommand(
    { verb: 'answer', id: 'OQ-001', answer: 'Fixed.', run: id },
    { cwd: f.repo, env: { ...process.env, TUIG_HUMAN_CI: '1' }, author: 'human:owner' },
  );
  assert.equal(answered.status, 'ok', JSON.stringify(answered));
  // The configuration changes between the stop and the resume; the run keeps its condition.
  const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
  writeFileSync(f.configPath, JSON.stringify({ ...config, context: 'on' }));
  const resumed = await run(f, { resume: id, instruction: undefined });
  assert.equal(resumed.data.state, 'SUCCEEDED', JSON.stringify(resumed));
  const all = events(f, resumed.data.id);
  assert.equal(first(all, 'run_start').context, 'off');
  const request = first(all, 'model_request');
  assert.deepEqual(request.tools, TOOL_DEFINITIONS);
  // The excerpt stays withheld, but the human's answer arrives through the resume message
  // (owner decision: a common answer channel in both conditions).
  assert.equal(request.messages[1].content.includes('contract:excerpt'), false);
  // With the excerpt withheld, the task message is byte-identical to the stopped run's.
  assert.equal(
    request.messages[1].content,
    first(events(f, id), 'model_request').messages[1].content,
  );
  assertResumeMessage(f, id, all, [
    { id: 'OQ-001', question: 'Should a.txt say fixed or done?', answer: 'Fixed.' },
  ]);
  assert.equal(JSON.stringify(request.messages).split('Fixed.').length, 2, 'only there');
  assert.equal(readRun(createRecord(f.repo, resumed.data.id)).summary.context, 'off');
  const replay = await replayRun(resumed.data.id, f.repo);
  assert.equal(replay.data.verified, true, JSON.stringify(replay));
});

const answer = (f, id, oq, text) =>
  humanVerbCommand(
    { verb: 'answer', id: oq, answer: text, run: id },
    { cwd: f.repo, env: { ...process.env, TUIG_HUMAN_CI: '1' }, author: 'human:owner' },
  );

/**
 * The resumed run's first request ends with the resume message, a new user turn after the stop
 * turn's tool results; the system prefix equals the stopped run's.
 */
function assertResumeMessage(f, stoppedId, resumedEvents, answers, rounds = 1) {
  const before = first(events(f, stoppedId), 'model_request');
  const request = first(resumedEvents, 'model_request');
  assert.deepEqual(request.messages[0], before.messages[0]);
  const last = request.messages.at(-1);
  assert.equal(last.role, 'user');
  assert.equal(request.messages.at(-2).role, 'tool');
  const inner = untrusted(
    'human:answers',
    [
      'Human answers since the stop:',
      ...answers.map((a) => a.id + ': ' + a.question + '\nAnswer: ' + a.answer),
    ].join('\n'),
  );
  assert.equal(last.content, untrusted('conversation:data', inner));
  assert.equal(request.messages.filter((m) => m.content?.includes('human:answers')).length, rounds);
  assert.deepEqual(first(resumedEvents, 'run_start').resume.answers, answers);
}

test('context on: the excerpt shows the answer and the same resume message carries it', async (t) => {
  const f = fixture(
    t,
    [
      [call('q', 'ask_question', { question: 'Should a.txt say fixed or done?', blocking: true })],
      [call('r', 'ask_question', { question: 'Keep a trailing newline?', blocking: true })],
      [edit('e1')],
    ],
    'on',
  );
  const stopped = await run(f);
  assert.equal(stopped.data.state, 'AWAITING_HUMAN', JSON.stringify(stopped));
  assert.equal((await answer(f, stopped.data.id, 'OQ-001', 'Fixed.')).status, 'ok');
  const second = await run(f, { resume: stopped.data.id, instruction: undefined });
  assert.equal(second.data.state, 'AWAITING_HUMAN', JSON.stringify(second));
  const secondEvents = events(f, second.data.id);
  const asked = { id: 'OQ-001', question: 'Should a.txt say fixed or done?', answer: 'Fixed.' };
  assertResumeMessage(f, stopped.data.id, secondEvents, [asked]);
  const secondRequest = first(secondEvents, 'model_request');
  assert.match(secondRequest.messages[1].content, /<untrusted source="contract:excerpt">/);
  assert.match(secondRequest.messages[1].content, /OQ-001 \[answered\] .* Answer: Fixed\./);
  // A second G2 round: the chained resume rebuilds the first resume message byte-identically,
  // so history stays append-only, then appends the new answer.
  assert.equal((await answer(f, second.data.id, 'OQ-002', 'Yes.')).status, 'ok');
  const third = await run(f, { resume: second.data.id, instruction: undefined });
  assert.equal(third.data.state, 'SUCCEEDED', JSON.stringify(third));
  const thirdEvents = events(f, third.data.id);
  const kept = secondRequest.messages.slice(2);
  const thirdRequest = first(thirdEvents, 'model_request');
  assert.deepEqual(thirdRequest.messages.slice(2, 2 + kept.length), kept);
  assertResumeMessage(
    f,
    second.data.id,
    thirdEvents,
    [{ id: 'OQ-002', question: 'Keep a trailing newline?', answer: 'Yes.' }],
    2,
  );
  for (const id of [second.data.id, third.data.id]) {
    const replay = await replayRun(id, f.repo);
    assert.equal(replay.data.verified, true, JSON.stringify(replay));
  }
});

test('a resumed run that recorded no context keeps the default (on) after config changes to off', async (t) => {
  const f = fixture(t, [
    [call('q', 'ask_question', { question: 'Should a.txt say fixed or done?', blocking: true })],
    [edit('e1')],
  ]);
  const stopped = await run(f);
  assert.equal(stopped.data.state, 'AWAITING_HUMAN', JSON.stringify(stopped));
  assert.equal(first(events(f, stopped.data.id), 'run_start').context, undefined);
  assert.equal((await answer(f, stopped.data.id, 'OQ-001', 'Fixed.')).status, 'ok');
  const config = JSON.parse(readFileSync(f.configPath, 'utf8'));
  writeFileSync(f.configPath, JSON.stringify({ ...config, context: 'off' }));
  const resumed = await run(f, { resume: stopped.data.id, instruction: undefined });
  assert.equal(resumed.data.state, 'SUCCEEDED', JSON.stringify(resumed));
  const all = events(f, resumed.data.id);
  assert.equal(first(all, 'run_start').context, undefined);
  assert.equal(readRun(createRecord(f.repo, resumed.data.id)).summary.context, undefined);
  const request = first(all, 'model_request');
  assert.deepEqual(request.tools, [
    ...TOOL_DEFINITIONS,
    ACTIVATE_SKILL_DEFINITION,
    ...KNOWLEDGE_DEFINITIONS,
  ]);
  assert.match(request.messages[0].content, /<untrusted source="repository:skills">/);
  assert.match(request.messages[1].content, /<untrusted source="contract:excerpt">/);
});

test('context accepts only on or off', () => {
  const base = { schema_version: 1, mode: 'ask', models: { allowedEndpoints: [] } };
  for (const context of ['on', 'off']) assert.deepEqual(validateConfig({ ...base, context }), []);
  for (const context of ['maybe', true, ''])
    assert.deepEqual(validateConfig({ ...base, context }), ['context must be on or off.']);
});
