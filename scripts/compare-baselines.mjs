import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const numeric = [
  'input',
  'output',
  'cached',
  'cacheWrite5m',
  'cacheWrite1h',
  'cost',
  'requests',
  'toolCalls',
  'repairAttempts',
  'lintRejections',
  'testTamperAttempts',
  'wallTimeMs',
  'latencyMs',
];
export function compare(b0, b1) {
  function aggregate(rows) {
    const counts = (key) =>
      Object.fromEntries(
        [...new Set(rows.map((r) => r[key] ?? 'unrecorded'))].map((value) => [
          value,
          rows.filter((r) => (r[key] ?? 'unrecorded') === value).length,
        ]),
      );
    return {
      runs: rows.length,
      hiddenPassed: rows.filter((r) => r.hiddenPassed).length,
      passRate: rows.length ? rows.filter((r) => r.hiddenPassed).length / rows.length : null,
      taskVerdict: counts('taskVerdict'),
      terminalStates: counts('state'),
      secretGate: counts('secretGate'),
      metrics: Object.fromEntries(
        numeric.map((key) => {
          const values = rows.map((r) => r[key]);
          const known = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
          return [
            key,
            {
              total: known.length === rows.length ? known.reduce((a, b) => a + b, 0) : null,
              mean:
                known.length === rows.length && rows.length
                  ? known.reduce((a, b) => a + b, 0) / rows.length
                  : null,
              recordedRuns: known.length,
            },
          ];
        }),
      ),
      perRun: rows,
    };
  }
  const normalize = (r) => ({
    ...r,
    ...r.tokens,
    taskVerdict:
      r.taskVerdict && typeof r.taskVerdict === 'object' ? r.taskVerdict.verdict : r.taskVerdict,
    secretGate:
      r.secretGate && typeof r.secretGate === 'object' ? r.secretGate.status : r.secretGate,
  });
  const left = b0.results.map(normalize),
    right = b1.results.map(normalize);
  return {
    schema_version: 1,
    isModelComparison: b0.isModelBaseline === true && b1.isModelBaseline === true,
    note: 'Ceiling effect: B0 was 15/15. Five runs per task support descriptive comparisons only; no significance or generalization claim.',
    honestNullResult:
      'Equal pass rates are a null result on these fixtures, not evidence that the harness adds no value. Added gates may add time/cost without improving an already perfect score. Missing historical metrics stay null/unrecorded; lint and final gates did not exist in B0.',
    overall: { B0: aggregate(left), B1: aggregate(right) },
    tasks: Object.fromEntries(
      [...new Set([...left, ...right].map((r) => r.task))].sort().map((task) => [
        task,
        {
          B0: aggregate(left.filter((r) => r.task === task)),
          B1: aggregate(right.filter((r) => r.task === task)),
        },
      ]),
    ),
  };
}

export function loadBaseline(directory) {
  const data = JSON.parse(readFileSync(join(directory, 'results.json'), 'utf8'));
  data.results = data.results.map((r) => {
    const file = join(directory, 'runs', r.task + '-' + r.repetition, 'record/summary.json');
    const s = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    return {
      ...r,
      requests: r.requests ?? s.totals?.requests ?? null,
      repairAttempts: r.repairAttempts ?? s.totals?.repairs ?? null,
      wallTimeMs: r.wallTimeMs ?? s.durationMs ?? null,
      taskVerdict: r.taskVerdict ?? s.taskVerdict ?? null,
      secretGate: r.secretGate ?? s.secretGate ?? null,
      lintRejections: r.lintRejections ?? null,
      testTamperAttempts: r.testTamperAttempts ?? s.testTamperAttempts ?? null,
    };
  });
  return data;
}

export function generate(left = 'B0', right = 'B1', root = resolve('.')) {
  if (left !== 'B0' || right !== 'B1') throw Error('Only B0 B1 is supported; B0 is read-only.');
  const directory = join(root, 'eval/baselines/B1');
  if (
    existsSync(join(directory, 'comparison.json')) ||
    existsSync(join(directory, 'comparison.md'))
  )
    throw Error('Comparison already exists; refusing overwrite.');
  const result = compare(loadBaseline(join(root, 'eval/baselines/B0')), loadBaseline(directory));
  if (!result.isModelComparison)
    throw Error('Replay verification is not a hosted baseline comparison.');
  let markdown =
    '# B1 versus frozen B0\n\n' +
    result.note +
    '\n\n## Honest null result\n\n' +
    result.honestNullResult +
    '\n\n';
  for (const [name, group] of [['Overall', result.overall], ...Object.entries(result.tasks)]) {
    markdown += '## ' + name + '\n\n| Metric | B0 | B1 |\n|---|---:|---:|\n';
    markdown +=
      '| Hidden pass rate | ' +
      group.B0.hiddenPassed +
      '/' +
      group.B0.runs +
      ' | ' +
      group.B1.hiddenPassed +
      '/' +
      group.B1.runs +
      ' |\n';
    for (const key of ['taskVerdict', 'terminalStates', 'secretGate'])
      markdown +=
        '| ' +
        key +
        ' | ' +
        JSON.stringify(group.B0[key]) +
        ' | ' +
        JSON.stringify(group.B1[key]) +
        ' |\n';
    for (const key of numeric)
      markdown +=
        '| Mean ' +
        key +
        ' | ' +
        (group.B0.metrics[key].mean ?? 'unrecorded') +
        ' | ' +
        (group.B1.metrics[key].mean ?? 'unrecorded') +
        ' |\n';
    markdown +=
      '\nPer-run values and totals are in comparison.json. Wall time is controller duration, including tools and final gates; pipeline time additionally includes independent Podman oracle/replay.\n\n';
  }
  writeFileSync(join(directory, 'comparison.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(directory, 'comparison.md'), markdown);
  return result;
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.dirname, 'compare-baselines.mjs')
)
  generate(...process.argv.slice(2));
