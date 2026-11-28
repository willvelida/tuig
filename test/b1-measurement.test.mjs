import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ajv } from 'ajv';
import { guard } from '../scripts/measure-stage3-b1.mjs';
import { compare, generate } from '../scripts/compare-baselines.mjs';

test('B1 measurement requires opt-in, Linux, fixed destination and fresh evidence', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tuig-b1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.throws(() => guard([], root, 'linux'), /--measure/);
  assert.throws(() => guard(['--measure'], root, 'win32'), /Linux/);
  assert.throws(() => guard(['--measure', '--destination=B0'], root, 'linux'), /Unknown/);
  mkdirSync(join(root, 'eval/baselines/B0'), { recursive: true });
  assert.equal(guard(['--measure'], root, 'linux').destination, join(root, 'eval/baselines/B1'));
  mkdirSync(join(root, 'eval/baselines/B1'));
  assert.throws(() => guard(['--measure'], root, 'linux'), /overwrite/);
  assert.equal(guard(['--measure', '--pipeline-verification'], root, 'linux').verification, true);
  mkdirSync(join(root, '.tuig/temp/stage3/pipeline-verification'), { recursive: true });
  assert.throws(() => guard(['--measure', '--pipeline-verification'], root, 'linux'), /overwrite/);
});

test('comparison writes only B1 derived files and refuses to replace them', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tuig-b1-compare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = JSON.stringify({
    isModelBaseline: true,
    results: [
      {
        task: 'synthetic',
        repetition: 1,
        hiddenPassed: true,
        cost: 2,
        tokens: { input: 4, output: 1, cached: 0 },
      },
    ],
  });
  for (const name of ['B0', 'B1']) {
    const directory = join(root, 'eval/baselines', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'results.json'), data);
  }
  const result = generate('B0', 'B1', root);
  assert.equal(result.overall.B1.metrics.cost.mean, 2);
  assert.deepEqual(result.overall.B0.taskVerdict, { unrecorded: 1 });
  assert.equal(readFileSync(join(root, 'eval/baselines/B0/results.json'), 'utf8'), data);
  assert.match(
    readFileSync(join(root, 'eval/baselines/B1/comparison.md'), 'utf8'),
    /Honest null result/,
  );
  assert.throws(() => generate('B0', 'B1', root), /overwrite/);
  assert.throws(() => generate('B1', 'B0', root), /read-only/);
});

test('comparison preserves missing measurements and computes task and overall means', () => {
  const row = (task, cost, hiddenPassed) => ({
    task,
    repetition: 1,
    state: 'SUCCEEDED',
    hiddenPassed,
    cost,
    tokens: { input: cost * 10, output: 2, cached: 0 },
  });
  const result = compare(
    { isModelBaseline: true, results: [row('a', 2, true), row('b', 4, true)] },
    { isModelBaseline: true, results: [row('a', 3, true), row('b', 7, false)] },
  );
  assert.equal(result.overall.B0.metrics.cost.mean, 3);
  assert.equal(result.overall.B1.metrics.cost.total, 10);
  assert.equal(result.tasks.a.B1.metrics.input.mean, 30);
  assert.equal(result.overall.B1.passRate, 0.5);
  assert.equal(result.overall.B0.metrics.lintRejections.mean, null);
  assert.deepEqual(result.overall.B0.taskVerdict, { unrecorded: 2 });
  assert.match(result.note, /B0 was 15\/15/);
  assert.equal(compare({ results: [] }, { results: [] }).isModelComparison, false);
});

test(
  'opt-in B1 replay pipeline emits schema-valid records',
  { skip: process.env.TUIG_VERIFY_B1 !== '1' },
  async () => {
    const { measure } = await import('../scripts/measure-stage3-b1.mjs');
    await measure(['--measure', '--pipeline-verification']);
    const directory = '.tuig/temp/stage3/pipeline-verification';
    const results = JSON.parse(readFileSync(join(directory, 'results.json'), 'utf8'));
    assert.equal(results.isModelBaseline, false);
    assert.equal(results.results.length, 15);
    const ajv = new Ajv({ strict: true });
    const summary = ajv.compile(JSON.parse(readFileSync('schemas/summary.schema.json', 'utf8')));
    const event = ajv.compile(JSON.parse(readFileSync('schemas/events.schema.json', 'utf8')));
    for (const r of results.results) {
      const record = join(directory, 'runs', r.task + '-' + r.repetition, 'record');
      assert.ok(
        summary(JSON.parse(readFileSync(join(record, 'summary.json'), 'utf8'))),
        JSON.stringify(summary.errors),
      );
      for (const line of readFileSync(join(record, 'events.jsonl'), 'utf8').trim().split('\n'))
        assert.ok(event(JSON.parse(line)), JSON.stringify(event.errors));
      assert.equal(r.taskVerdict.verdict, 'pass');
      assert.equal(r.secretGate.status, 'pass');
      assert.equal(r.replayVerified, true);
    }
  },
);
