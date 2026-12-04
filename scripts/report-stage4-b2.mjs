// Step 4.8 B2 report (ADR 0060): descriptive on-versus-off comparison and the exit rule
// "context files don't raise cost without raising success", following ADR 0044.
//
//   node scripts/report-stage4-b2.mjs [--directory DIR] [--allow-replay]
//
// Reads the newer of results.json and results.partial.json (see loadResults) and plan.json from
// the directory (default
// eval/baselines/B2) and writes comparison.json and comparison.md there. Never writes B0 or B1,
// never overwrites a comparison, and refuses replay evidence unless --allow-replay is given.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

export const METRICS = [
  'input',
  'output',
  'cached',
  'cacheWrite5m',
  'cacheWrite1h',
  'cost',
  'requests',
  'toolCalls',
  'repairAttempts',
  'wallTimeMs',
  'latencyMs',
  'g2Stops',
  'g2Answered',
];
/**
 * Sensitivity analysis only, never the exit-rule verdict: the verdict a 10% cost tolerance would
 * give, reported separately so a reader sees whether small cost rises decide the outcome.
 */
export const SENSITIVITY_MARGIN = 0.1;
export const SENSITIVITY_LABEL =
  'Sensitivity analysis, not the exit-rule verdict: cost counts as raised only when the mean cost on is more than ' +
  SENSITIVITY_MARGIN * 100 +
  '% above off.';
export const EXIT_RULE = "Context files don't raise cost without raising success.";
export const NOTE =
  'Five runs per task and condition support descriptive comparisons only: no significance test, no generalisation beyond these six fixtures and this model. Success is the hidden-test pass rate (the harness taskVerdict); behavioural verdicts are reported alongside.';
export const HONEST_NULL =
  'Equal pass rates and similar costs are a null result on these fixtures, not evidence that the context files are useless or harmful elsewhere. A null result is a valid outcome of this step and is reported as such. Stage 5 repeats the ablation on a larger suite.';

const counts = (rows, value) => {
  const result = {};
  for (const row of rows) {
    const key = String(value(row) ?? 'unrecorded');
    result[key] = (result[key] ?? 0) + 1;
  }
  return result;
};

export function normalise(r) {
  return {
    ...r,
    ...r.tokens,
    g2Stops: r.g2?.stops ?? 0,
    g2Answered: r.g2?.answered ?? 0,
    verdict:
      r.taskVerdict && typeof r.taskVerdict === 'object' ? r.taskVerdict.verdict : r.taskVerdict,
  };
}

export function aggregate(rows) {
  const passed = rows.filter((r) => r.hiddenPassed).length;
  return {
    runs: rows.length,
    hiddenPassed: passed,
    passRate: rows.length ? passed / rows.length : null,
    terminalStates: counts(rows, (r) => r.state),
    taskVerdict: counts(rows, (r) => r.verdict),
    g2Outcomes: counts(rows, (r) => r.g2?.outcome),
    behaviour: counts(
      rows.filter((r) => r.type === 'ambiguous'),
      (r) => (r.behaviour ? r.behaviour.verdict + '/' + r.behaviour.reason : null),
    ),
    metrics: Object.fromEntries(
      METRICS.map((key) => {
        const known = rows.map((r) => r[key]).filter((v) => typeof v === 'number');
        const complete = rows.length > 0 && known.length === rows.length;
        const total = known.reduce((a, b) => a + b, 0);
        return [
          key,
          {
            total: complete ? total : null,
            mean: complete ? total / rows.length : null,
            recordedRuns: known.length,
          },
        ];
      }),
    ),
  };
}

/** on minus off, per metric mean, plus per-repetition paired cost and pass differences. */
export function delta(on, off, rowsOn, rowsOff) {
  const pairs = rowsOn
    .map((a) => [a, rowsOff.find((b) => b.task === a.task && b.repetition === a.repetition)])
    .filter(([, b]) => b)
    .map(([a, b]) => ({
      task: a.task,
      repetition: a.repetition,
      costDelta: a.cost - b.cost,
      hiddenOn: a.hiddenPassed,
      hiddenOff: b.hiddenPassed,
    }));
  return {
    passRate: on.passRate === null || off.passRate === null ? null : on.passRate - off.passRate,
    hiddenPassed: on.hiddenPassed - off.hiddenPassed,
    metrics: Object.fromEntries(
      METRICS.map((key) => [
        key,
        on.metrics[key].mean === null || off.metrics[key].mean === null
          ? null
          : on.metrics[key].mean - off.metrics[key].mean,
      ]),
    ),
    costRatio:
      on.metrics.cost.mean !== null && off.metrics.cost.mean
        ? on.metrics.cost.mean / off.metrics.cost.mean
        : null,
    pairs,
    meanPairedCostDelta: pairs.length
      ? pairs.reduce((sum, p) => sum + p.costDelta, 0) / pairs.length
      : null,
  };
}

const usd = (value) => (value === null ? 'n/a' : '$' + value.toFixed(4));
const rate = (agg) => agg.hiddenPassed + '/' + agg.runs;

/**
 * The exit rule for one group, assessed literally: inconclusive when a cell has fewer than the
 * planned runs or no recorded cost; not met when the mean cost per run with context on is
 * greater than off (any positive delta) and the hidden pass rate on is not greater than off;
 * met otherwise. Evidence states the numbers the verdict rests on. `sensitivity` gives the
 * verdict with a 10% cost tolerance, separately labelled and never used as the verdict.
 */
export function exitRule(on, off, planned) {
  const costOn = on.metrics.cost.mean;
  const costOff = off.metrics.cost.mean;
  const numbers =
    'mean cost on ' +
    usd(costOn) +
    ' vs off ' +
    usd(costOff) +
    '; hidden pass on ' +
    rate(on) +
    ' vs off ' +
    rate(off);
  if (on.runs < planned || off.runs < planned || costOn === null || costOff === null)
    return {
      verdict: 'inconclusive',
      costRaised: null,
      successRaised: null,
      evidence:
        'Incomplete: on ' +
        on.runs +
        '/' +
        planned +
        ', off ' +
        off.runs +
        '/' +
        planned +
        ' runs; ' +
        numbers +
        '.',
      sensitivity: {
        label: SENSITIVITY_LABEL,
        margin: SENSITIVITY_MARGIN,
        verdict: 'inconclusive',
        costRaised: null,
      },
    };
  const costRaised = costOn > costOff;
  const successRaised = on.passRate > off.passRate;
  const successLowered = on.passRate < off.passRate;
  const verdict = costRaised && !successRaised ? 'not met' : 'met';
  const why = costRaised
    ? successRaised
      ? 'context on costs more but raises the pass rate'
      : 'context on costs more without raising the pass rate'
    : 'context on does not cost more';
  const tolerated = costOn > costOff * (1 + SENSITIVITY_MARGIN);
  return {
    verdict,
    costRaised,
    successRaised,
    evidence:
      why +
      ' (' +
      numbers +
      ')' +
      (successLowered ? '; note: the pass rate is lower with context on' : '') +
      '.',
    sensitivity: {
      label: SENSITIVITY_LABEL,
      margin: SENSITIVITY_MARGIN,
      verdict: tolerated && !successRaised ? 'not met' : 'met',
      costRaised: tolerated,
    },
  };
}

export function limitations(data, plan) {
  const list = [
    'Five runs per cell is descriptive only. The exit rule is assessed literally: any positive mean cost delta with context on counts as raising cost, so a small delta that may be noise decides the verdict; no significance test is made. A ' +
      SENSITIVITY_MARGIN * 100 +
      '% cost tolerance is reported separately as a sensitivity analysis only, never as the verdict.',
    'Ceiling effect: B0 and B1 passed 15/15 on the bug-fix tasks, so success can hardly rise there and the exit rule mostly tests cost on those tasks.',
    'G2 answers are driver-pinned: the driver acts for the owner with the owner-approved pinned answer from behaviour/ambiguity.json, only for questions matching the seeded conflict. A real human may answer differently or answer other questions; unmatched questions stop the run as unanswered.',
    'With context off the agent cannot see the contract the ambiguous instructions refer to (the brief, requirements, assumptions and other questions). It does receive each human G2 answer: a G2 resume adds a resume message with the question ID, question text and answer in both conditions (ADR 0053, ADR 0060).',
    'One model (' +
      (data.settings?.model ?? 'unknown') +
      ') through one adapter at one effort, with prompt caching on in both conditions. Cache reuse across consecutive runs depends on run order; the plan alternates which condition runs first.',
    "The behavioural oracle is a heuristic term matcher with known false negatives (ADR 0057, ADR 0058); its verdicts are secondary evidence, and the driver's question matching uses the same matcher.",
    'Both conditions keep AGENTS.md, the fixture prose and the task instruction, and both workspaces contain the skills and the knowledge base README (initialised as tuig init does). The bug-fix tasks have no contract, so there off differs from on only by the skill metadata and the skill and knowledge tools.',
    'The hidden verdict is the harness taskVerdict; unlike B1 there is no independent Podman re-run.',
  ];
  const incomplete = data.incompleteCells ?? [];
  if (incomplete.length || data.stopped)
    list.push(
      'Incomplete measurement' +
        (data.stopped ? ' (stopped: ' + data.stopped.reason + ')' : '') +
        ': ' +
        (incomplete.length
          ? incomplete
              .map((c) => c.task + ' ' + c.condition + ' ' + c.completed + '/' + c.planned)
              .join(', ')
          : 'no cell is short') +
        '. Incomplete cells are reported but their exit-rule verdict is inconclusive.',
    );
  else list.push('All ' + plan.totalRuns + ' planned runs completed; no cell is incomplete.');
  if (data.discardedAttempts?.length)
    list.push(
      data.discardedAttempts.length +
        ' infrastructure-failed attempt(s) were discarded and rerun; their spend still counts.',
    );
  return list;
}

export function compareB2(data, plan) {
  const rows = data.results.map(normalise);
  const planned = plan.repetitions;
  const group = (selected) => {
    const on = selected.filter((r) => r.condition === 'on');
    const off = selected.filter((r) => r.condition === 'off');
    const a = aggregate(on);
    const b = aggregate(off);
    return { on: a, off: b, delta: delta(a, b, on, off), perRun: selected };
  };
  const tasks = Object.fromEntries(
    plan.tasks.map((task) => {
      const g = group(rows.filter((r) => r.task === task));
      return [task, { ...g, exitRule: exitRule(g.on, g.off, planned) }];
    }),
  );
  const byKind = (kind) => {
    const names = plan.tasks.filter((t) => (kind === 'ambiguous') === t.startsWith('ambiguous-'));
    const g = group(rows.filter((r) => names.includes(r.task)));
    return {
      ...g,
      exitRule: exitRule(g.on, g.off, planned * names.length),
    };
  };
  const overall = group(rows);
  return {
    schema_version: 1,
    baseline: 'B2',
    isModelComparison: data.isModelBaseline === true,
    complete: data.complete === true,
    note: NOTE,
    honestNullResult: HONEST_NULL,
    exitRule: {
      rule: EXIT_RULE,
      method:
        'Per group, assessed literally: inconclusive if a cell has fewer than the planned runs; not met if the mean cost per run with context on is greater than off (any positive delta) and the hidden pass rate on is not greater than off; met otherwise. Each verdict carries a separately labelled sensitivity analysis with a ' +
        SENSITIVITY_MARGIN * 100 +
        '% cost tolerance, which never replaces the verdict.',
      overall: exitRule(overall.on, overall.off, planned * plan.tasks.length),
      bugFix: byKind('bug-fix').exitRule,
      ambiguous: byKind('ambiguous').exitRule,
      tasks: Object.fromEntries(Object.entries(tasks).map(([k, v]) => [k, v.exitRule])),
    },
    spentUsd: data.spentUsd ?? null,
    maxUsd: data.maxUsd ?? null,
    stopped: data.stopped ?? null,
    incompleteCells: data.incompleteCells ?? [],
    limitations: limitations(data, plan),
    overall,
    bugFix: byKind('bug-fix'),
    ambiguous: byKind('ambiguous'),
    tasks,
  };
}

const cell = (value) =>
  value === null || value === undefined
    ? 'n/a'
    : typeof value === 'number'
      ? String(Number(value.toFixed(6)))
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);

export function markdown(result) {
  let text =
    '# B2: context on versus off\n\n' +
    (result.isModelComparison
      ? ''
      : '**REPLAY ONLY. This is scripted replay evidence, not a model measurement.**\n\n') +
    result.note +
    '\n\n## Honest null result\n\n' +
    result.honestNullResult +
    '\n\n## Exit rule\n\nRule: "' +
    result.exitRule.rule +
    '"\n\n' +
    result.exitRule.method +
    '\n\n| Group | Verdict | Evidence |\n|---|---|---|\n';
  const rows = [
    ['Overall', result.exitRule.overall],
    ['Bug-fix tasks', result.exitRule.bugFix],
    ['Ambiguous tasks', result.exitRule.ambiguous],
    ...Object.entries(result.exitRule.tasks),
  ];
  for (const [name, rule] of rows)
    text += '| ' + name + ' | **' + rule.verdict + '** | ' + rule.evidence + ' |\n';
  text +=
    '\n### Sensitivity analysis (not the exit-rule verdict)\n\n' +
    SENSITIVITY_LABEL +
    '\n\n| Group | Verdict with a ' +
    SENSITIVITY_MARGIN * 100 +
    '% tolerance | Exit-rule verdict |\n|---|---|---|\n';
  for (const [name, rule] of rows)
    text += '| ' + name + ' | ' + rule.sensitivity.verdict + ' | ' + rule.verdict + ' |\n';
  text +=
    '\nSpend: ' +
    (result.spentUsd === null ? 'n/a' : usd(result.spentUsd)) +
    (result.maxUsd ? ' of the $' + result.maxUsd + ' cap' : '') +
    '.' +
    (result.stopped ? ' Stopped: ' + result.stopped.reason + '.' : '') +
    '\n\n';
  const groups = [
    ['Overall', result.overall],
    ['Bug-fix tasks', result.bugFix],
    ['Ambiguous tasks', result.ambiguous],
    ...Object.entries(result.tasks),
  ];
  for (const [name, g] of groups) {
    text +=
      '## ' + name + '\n\n| Metric | Context on | Context off | On − off |\n|---|---:|---:|---:|\n';
    text +=
      '| Hidden pass rate | ' +
      rate(g.on) +
      ' | ' +
      rate(g.off) +
      ' | ' +
      cell(g.delta.passRate) +
      ' |\n';
    for (const key of ['terminalStates', 'taskVerdict', 'g2Outcomes', 'behaviour'])
      text += '| ' + key + ' | ' + cell(g.on[key]) + ' | ' + cell(g.off[key]) + ' | |\n';
    for (const key of METRICS)
      text +=
        '| Mean ' +
        key +
        ' | ' +
        cell(g.on.metrics[key].mean) +
        ' | ' +
        cell(g.off.metrics[key].mean) +
        ' | ' +
        cell(g.delta.metrics[key]) +
        ' |\n';
    text +=
      '| Mean paired cost delta | | | ' +
      cell(g.delta.meanPairedCostDelta) +
      ' |\n\nPer-run values and paired deltas are in comparison.json.\n\n';
  }
  text += '## Limitations\n\n' + result.limitations.map((l) => '- ' + l).join('\n') + '\n';
  return text;
}

/** The larger of the recorded spentUsd and the sum of the recorded result and discard costs. */
export function recordedSpend(data) {
  const costs = [...(data.results ?? []), ...(data.discardedAttempts ?? [])]
    .map((r) => r.cost)
    .filter((cost) => typeof cost === 'number');
  const total = costs.reduce((sum, cost) => sum + cost, 0);
  return Math.max(typeof data.spentUsd === 'number' ? data.spentUsd : 0, total);
}

const SPEND_TOLERANCE = 1e-9;
const refuse = (message, nextAction) =>
  Object.assign(Error(message), nextAction ? { next_action: nextAction } : {});

/**
 * Chooses the evidence deterministically. The driver saves results.partial.json at every step
 * and copies it to results.json only when a measurement ends normally, both carrying the same
 * monotonic `sequence` (absent, i.e. 0, in files written before the counter existed). So
 * results.partial.json is used when its sequence is higher or its content differs (a later
 * --resume-partial attempt threw after the last results.json); results.json otherwise. Refuses
 * an unresolved in-progress attempt, a results.json newer than the partial, and any choice that
 * would report less spend than either file records.
 */
export function loadResults(directory) {
  const finalPath = join(directory, 'results.json');
  const partialPath = join(directory, 'results.partial.json');
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const finalText = read(finalPath);
  const partialText = read(partialPath);
  if (finalText === null && partialText === null)
    throw Error('No B2 results in ' + directory + '.');
  const final = finalText === null ? null : JSON.parse(finalText);
  const partial = partialText === null ? null : JSON.parse(partialText);
  const sequence = (data) => (typeof data?.sequence === 'number' ? data.sequence : 0);
  let chosen = final ?? partial;
  let name = final ? 'results.json' : 'results.partial.json';
  if (final && partial) {
    if (sequence(final) > sequence(partial))
      throw refuse(
        'B2 results.json (sequence ' +
          sequence(final) +
          ') is newer than results.partial.json (sequence ' +
          sequence(partial) +
          '); the driver never writes them in that order, so the evidence is inconsistent.',
        'Ask the owner how to treat the B2 results; do not report them.',
      );
    if (sequence(partial) > sequence(final) || partialText !== finalText) {
      chosen = partial;
      name = 'results.partial.json';
    }
  }
  if (chosen.inProgress)
    throw refuse(
      'B2 ' +
        name +
        ' has an unresolved in-progress attempt (' +
        (chosen.inProgress.id ?? 'unknown') +
        '); its spend is not yet charged, so the evidence understates spend.',
      'Run the measurement again with --resume-partial to charge the attempt and finish or stop the measurement, then report.',
    );
  const spend = recordedSpend(chosen);
  for (const other of [final, partial])
    if (other && recordedSpend(other) > spend + SPEND_TOLERANCE)
      throw refuse(
        'B2 ' +
          name +
          ' records $' +
          spend.toFixed(4) +
          ' but other B2 results record $' +
          recordedSpend(other).toFixed(4) +
          '; refusing to report evidence that understates spend.',
        'Ask the owner how to treat the B2 results; do not report them.',
      );
  if (typeof chosen.spentUsd === 'number' && chosen.spentUsd + SPEND_TOLERANCE < spend)
    throw refuse(
      'B2 ' +
        name +
        ' records spentUsd $' +
        chosen.spentUsd.toFixed(4) +
        ' but its runs and discarded attempts cost $' +
        spend.toFixed(4) +
        '; refusing to report evidence that understates spend.',
      'Ask the owner how to treat the B2 results; do not report them.',
    );
  return chosen;
}

export function generate(directory = resolve('eval/baselines/B2'), { allowReplay = false } = {}) {
  const baselines = resolve(import.meta.dirname, '..', 'eval/baselines');
  const target = resolve(directory);
  for (const frozen of ['B0', 'B1']) {
    const protectedDir = join(baselines, frozen);
    if (target === protectedDir || target.startsWith(protectedDir + sep))
      throw Error('B0 and B1 are read-only.');
  }
  if (
    existsSync(join(directory, 'comparison.json')) ||
    existsSync(join(directory, 'comparison.md'))
  )
    throw Error('Comparison already exists; refusing overwrite.');
  const data = loadResults(directory);
  if (data.isModelBaseline !== true && !allowReplay)
    throw Error(
      'Replay evidence is not a hosted measurement; pass --allow-replay for a test report.',
    );
  const plan = JSON.parse(readFileSync(join(directory, 'plan.json'), 'utf8'));
  const result = compareB2(data, plan);
  writeFileSync(join(directory, 'comparison.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(directory, 'comparison.md'), markdown(result));
  return result;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.dirname, 'report-stage4-b2.mjs')
) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--directory');
  const unknown = args.filter(
    (a, i) => !['--directory', '--allow-replay'].includes(a) && !(at >= 0 && i === at + 1),
  );
  if (unknown.length || (at >= 0 && !args[at + 1])) {
    console.error('Usage: node scripts/report-stage4-b2.mjs [--directory DIR] [--allow-replay]');
    process.exitCode = 1;
  } else
    try {
      const result = generate(at >= 0 ? resolve(args[at + 1]) : undefined, {
        allowReplay: args.includes('--allow-replay'),
      });
      console.log('Exit rule overall: ' + result.exitRule.overall.verdict);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      if (error?.next_action) console.error('Next action: ' + error.next_action);
      process.exitCode = 1;
    }
}
