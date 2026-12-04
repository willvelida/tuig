// Step 4.8 D7: Anthropic prompt caching (ADR 0059). Local mock servers only; no hosted calls.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  anthropicAdapter,
  CACHE_BREAKPOINT_LIMIT,
  withPromptCaching,
} from '../dist/runner/adapter/anthropic.js';
import { assistantMessage, control, toolMessage } from '../dist/runner/controller.js';
import { answersMessage } from '../dist/runner/resume.js';
import { createRecord, readRun } from '../dist/engine/record.js';
import { validateConfig } from '../dist/engine/repository-state.js';

const prices = { input: 4, cached: 0.2, output: 20, cacheWrite5m: 5, cacheWrite1h: 8 };
const thinking = [
  { type: 'thinking', thinking: 'plan', signature: 'opaque-signature-keep-exactly' },
  { type: 'tool_use', id: 'native-1', name: 'read_file', input: { path: 'a.txt' } },
];
const config = (baseURL, extra = {}) => ({
  baseURL,
  model: 'claude-opus-5-5',
  prices: { 'claude-opus-5-5': prices },
  allowedEndpoints: [],
  ...extra,
});
async function server(t, handler) {
  const s = createServer(handler);
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return 'http://127.0.0.1:' + s.address().port + '/v1/messages';
}
/** Every cache_control marker in a request body, with its JSON path. */
function breakpoints(value, path = '') {
  if (Array.isArray(value)) return value.flatMap((item, i) => breakpoints(item, path + '/' + i));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === 'cache_control' ? [path] : breakpoints(item, path + '/' + key),
  );
}
/** The body without cache_control markers, with a marked system text turned back into a string. */
function unmarked(body) {
  const strip = (value) =>
    Array.isArray(value)
      ? value.map(strip)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .filter(([key]) => key !== 'cache_control')
              .map(([key, item]) => [key, strip(item)]),
          )
        : value;
  const plain = strip(body);
  if (Array.isArray(plain.system)) plain.system = plain.system.map((b) => b.text).join('');
  return plain;
}

async function loop(t, caching, usages) {
  const bodies = [];
  const url = await server(t, (req, res) => {
    let text = '';
    req.on('data', (d) => (text += d));
    req.on('end', () => {
      bodies.push(JSON.parse(text));
      const first = bodies.length === 1;
      res.end(
        JSON.stringify({
          content: first ? thinking : [{ type: 'text', text: 'done' }],
          stop_reason: first ? 'tool_use' : 'end_turn',
          usage: usages[bodies.length - 1],
        }),
      );
    });
  });
  const root = mkdtempSync(join(tmpdir(), 'tuig-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.txt'), 'fixture data');
  const store = createRecord(root, 'cache-' + caching);
  const result = await control({
    root,
    store,
    adapter: anthropicAdapter(config(url, caching === undefined ? {} : { promptCaching: caching })),
    messages: [],
    context: { agents: 'repo data', instruction: 'Read the fixture.', contract: 'excerpt' },
    handleSIGINT: false,
    validate: async () => ({ checks: [{ name: 'visible', passed: true }] }),
  });
  return { bodies, result, store };
}
const plainUsage = { input_tokens: 100, output_tokens: 10 };

test('prompt caching is off by default and the request carries no cache_control', async (t) => {
  for (const caching of [undefined, false]) {
    const { bodies, result } = await loop(t, caching, [plainUsage, plainUsage]);
    assert.equal(result.state, 'SUCCEEDED');
    for (const body of bodies) {
      assert.deepEqual(breakpoints(body), []);
      assert.equal(typeof body.system, 'string');
    }
  }
});

test('caching marks tools, system, the task message and the latest turn, at most four', async (t) => {
  const usages = [
    {
      input_tokens: 50,
      output_tokens: 10,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 900,
      cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 0 },
    },
    {
      input_tokens: 40,
      output_tokens: 5,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 60,
    },
  ];
  const cached = await loop(t, true, usages);
  const plain = await loop(t, false, usages);
  assert.equal(cached.result.state, 'SUCCEEDED');
  const [first, second] = cached.bodies;
  // Request semantics are unchanged apart from cache_control.
  assert.deepEqual(cached.bodies.map(unmarked), plain.bodies);
  for (const body of cached.bodies)
    assert.ok(breakpoints(body).length <= CACHE_BREAKPOINT_LIMIT, breakpoints(body).join());
  const last = first.tools.length - 1;
  assert.deepEqual(breakpoints(first), ['/system/0', '/messages/0/content/0', '/tools/' + last]);
  assert.deepEqual(first.system, [
    { type: 'text', text: plain.bodies[0].system, cache_control: { type: 'ephemeral' } },
  ]);
  // The first user block is the task message with its contract excerpt.
  assert.match(first.messages[0].content[0].text, /contract:excerpt/);
  assert.deepEqual(breakpoints(second), [
    '/system/0',
    '/messages/0/content/0',
    '/messages/2/content/0',
    '/tools/' + last,
  ]);
  assert.equal(second.messages[2].content[0].type, 'tool_result');
  // Append-only history: the earlier request is a prefix and signed thinking is byte-identical.
  assert.deepEqual(unmarked(second).messages.slice(0, 1), unmarked(first).messages);
  assert.deepEqual(second.messages[1].content, thinking);
  assert.deepEqual(second.messages[0], first.messages[0]);
  // Usage: reads and writes are counted and priced with the cached and cacheWrite rates.
  const { totals } = cached.result;
  assert.equal(totals.cached, 900);
  assert.equal(totals.cacheWrite5m, 960);
  assert.equal(totals.cacheWrite1h, 0);
  assert.equal(totals.input, 50 + 900 + 40 + 900 + 60);
  const expected =
    (90 * prices.input + 900 * prices.cached + 960 * prices.cacheWrite5m + 15 * prices.output) /
    1_000_000;
  assert.ok(Math.abs(totals.cost - expected) < 1e-12, totals.cost + ' vs ' + expected);
  const summary = readRun(cached.store).summary;
  assert.equal(summary.totals.cached, 900);
  assert.equal(summary.totals.cacheWrite5m, 960);
  const responses = readRun(cached.store).events.filter((e) => e.type === 'model_response');
  assert.deepEqual(
    responses.map((e) => [e.data.response.usage.cached, e.data.response.usage.cacheWrite5m]),
    [
      [0, 900],
      [900, 60],
    ],
  );
  // The recorded request is the adapter-neutral one, so replay never depends on caching.
  const request = readRun(cached.store).events.find((e) => e.type === 'model_request');
  assert.equal(JSON.stringify(request.data).includes('cache_control'), false);
});

test('withPromptCaching never exceeds four breakpoints, never marks assistant blocks and copies', () => {
  const tools = [
    { name: 'a', description: 'a', input_schema: {} },
    { name: 'b', description: 'b', input_schema: {} },
  ];
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'task' }] },
    ...Array.from({ length: 30 }, (_, i) => [
      { role: 'assistant', content: structuredClone(thinking) },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'native-' + i, content: 'out' + i }],
      },
    ]).flat(),
  ];
  const input = { system: 'prefix', messages, tools };
  const before = structuredClone(input);
  const result = withPromptCaching(input);
  assert.deepEqual(input, before, 'input is not mutated');
  assert.equal(breakpoints(result).length, CACHE_BREAKPOINT_LIMIT);
  assert.deepEqual(breakpoints(result), [
    '/system/0',
    '/messages/0/content/0',
    '/messages/60/content/0',
    '/tools/1',
  ]);
  for (const message of result.messages.filter((m) => m.role === 'assistant'))
    assert.deepEqual(message.content, thinking);
  // A trailing assistant turn, an empty system prompt and no tools add no breakpoints.
  const bare = withPromptCaching({
    system: '',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'task' }] },
      { role: 'assistant', content: structuredClone(thinking) },
    ],
  });
  assert.equal(bare.system, '');
  assert.equal(Object.hasOwn(bare, 'tools'), false);
  assert.deepEqual(breakpoints(bare), ['/messages/0/content/0']);
  // A single user message is marked once, not twice.
  const single = withPromptCaching({
    system: 's',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'task' }] }],
  });
  assert.deepEqual(breakpoints(single), ['/system/0', '/messages/0/content/0']);
});

test('the G2 resume message is a new user turn: signed thinking is kept and the prefix is stable', async (t) => {
  const bodies = [];
  const url = await server(t, (req, res) => {
    let text = '';
    req.on('data', (d) => (text += d));
    req.on('end', () => {
      bodies.push(JSON.parse(text));
      res.end(
        JSON.stringify({
          content: [{ type: 'text', text: 'done' }],
          stop_reason: 'end_turn',
          usage: plainUsage,
        }),
      );
    });
  });
  const root = mkdtempSync(join(tmpdir(), 'tuig-cache-resume-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stop = {
    message: null,
    providerContent: thinking,
    toolCalls: [{ id: 'native-1', name: 'read_file', arguments: { path: 'a.txt' } }],
    usage: { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 },
    stopReason: 'tool_calls',
  };
  const answers = [{ id: 'OQ-001', question: 'Up or even?', answer: 'Even.' }];
  const zero = { requests: 1, toolCalls: 1, input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 };
  const context = {
    agents: 'repo data',
    instruction: 'Read the fixture.',
    contract: 'excerpt',
    contractHidden: true,
  };
  for (const conversation of [
    [assistantMessage(stop), toolMessage('native-1', 'out', 'log')],
    [assistantMessage(stop), toolMessage('native-1', 'out', 'log'), answersMessage(answers)],
  ])
    await control({
      root,
      store: createRecord(root, 'resume-' + conversation.length),
      adapter: anthropicAdapter(config(url, { promptCaching: true })),
      messages: [],
      context,
      resume: { conversation, totals: zero },
      handleSIGINT: false,
      validate: async () => ({ checks: [{ name: 'visible', passed: true }] }),
    });
  const [plain, resumed] = bodies;
  assert.deepEqual(resumed.system, plain.system);
  assert.deepEqual(resumed.tools, plain.tools);
  assert.deepEqual(resumed.messages[0], plain.messages[0]);
  assert.deepEqual(resumed.messages[1].content, thinking);
  // The answers join the tool results' user turn after them, and only they are new.
  const turn = resumed.messages[2].content;
  assert.equal(resumed.messages.length, 3);
  assert.deepEqual(turn[0], unmarked(plain).messages[2].content[0]);
  assert.equal(turn[1].type, 'text');
  assert.match(turn[1].text, /human:answers/);
  assert.match(turn[1].text, /OQ-001: Up or even\?\nAnswer: Even\./);
  assert.doesNotMatch(JSON.stringify(resumed.messages[0]), /contract:excerpt/);
  assert.deepEqual(breakpoints(resumed), [
    '/system/0',
    '/messages/0/content/0',
    '/messages/2/content/1',
    '/tools/' + (resumed.tools.length - 1),
  ]);
});

test('caching configuration is validated and requires the cache write price', () => {
  assert.throws(
    () => anthropicAdapter(config('http://127.0.0.1:9/v1/messages', { promptCaching: 'yes' })),
    (e) => e.code === 'TUIG_E_CONFIG',
  );
  assert.throws(
    () =>
      anthropicAdapter({
        ...config('http://127.0.0.1:9/v1/messages', { promptCaching: true }),
        prices: { 'claude-opus-5-5': { input: 4, cached: 0.2, output: 20 } },
      }),
    (e) => e.code === 'TUIG_E_CONFIG' && /cacheWrite5m/.test(e.message),
  );
  const base = {
    schema_version: 1,
    mode: 'ask',
    models: { allowedEndpoints: [] },
  };
  assert.deepEqual(validateConfig(base), []);
  assert.deepEqual(
    validateConfig({ ...base, models: { ...base.models, promptCaching: true } }),
    [],
  );
  assert.deepEqual(validateConfig({ ...base, models: { ...base.models, promptCaching: 1 } }), [
    'models.promptCaching must be true or false.',
  ]);
});

test('the documented B2 settings price cache reads and writes', () => {
  const settings = JSON.parse(readFileSync('eval/baselines/B1/settings.json', 'utf8'));
  const model = settings.prices[settings.model];
  for (const key of ['cached', 'cacheWrite5m', 'cacheWrite1h'])
    assert.equal(typeof model[key], 'number', key);
});
