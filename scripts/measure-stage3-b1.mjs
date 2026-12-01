import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { inspectFixtureProposals } from './check-fixtures.mjs';
import { isolatedCommand, podmanImage } from './stage1-runtime.mjs';

export function b1Plan(plan, verification, results = []) {
  return {
    ...plan,
    baseline: 'B1',
    status: verification ? 'pipeline-verified-not-model-measurement' : 'measured-and-frozen',
    results,
  };
}

export function b1Fixture(template, settings, tasksDir) {
  const visible = [
    'python',
    '-m',
    'pytest',
    '-q',
    '-p',
    'no:cacheprovider',
    '--junitxml=visible.xml',
    'tests-visible',
  ];
  const lint = ['ruff', 'check', '--no-cache', '--output-format=json', 'ledger_lite'];
  const gate = ['python', '-c', 'import ledger_lite'];
  return {
    config: {
      ...template,
      mode: 'ask',
      sandbox: 'auto',
      secretGate: 'required',
      syntheticFixture: true,
      tasksDir,
      models: settings,
      policy: { allowedCommands: [visible, lint, gate] },
    },
    checks: {
      schema_version: 1,
      checks: [
        { name: 'import gate', kind: 'gate', parser: 'exit-code', argv: gate, timeoutSec: 30 },
        {
          name: 'visible acceptance',
          kind: 'repair',
          parser: 'junit',
          reportPath: 'visible.xml',
          argv: visible,
          timeoutSec: 30,
        },
        {
          name: 'fixture lint',
          kind: 'repair',
          parser: 'ruff-json',
          paths: ['ledger_lite/**/*.py'],
          argv: lint,
          timeoutSec: 30,
        },
      ],
    },
    agents:
      'Synthetic ledger-lite fixture. Exact allowed run tool argv values (cwd is ".", timeoutMs is 30000):\n' +
      JSON.stringify([visible, lint, gate], null, 2) +
      '\nHidden oracles and solutions are unavailable to agent containers. Use read_file, search and edit within this workspace.\n' +
      'Use run_checks for structured visible feedback.\n',
  };
}

export function guard(args, root, platform = process.platform) {
  if (!args.includes('--measure'))
    throw Error('Explicit --measure required (including verification).');
  const verification = args.includes('--pipeline-verification');
  const destination = join(
    root,
    verification ? '.tuig/temp/stage3/pipeline-verification' : 'eval/baselines/B1',
  );
  if (existsSync(destination))
    throw Error('Refusing to overwrite B1 or verification evidence; use a fresh clone.');
  if (args.some((arg) => !['--measure', '--pipeline-verification'].includes(arg)))
    throw Error('Unknown argument; destination is fixed and B0 is never writable.');
  if (platform !== 'linux') throw Error('B1 requires Linux/WSL.');
  return { verification, destination };
}

export async function measure(args = process.argv.slice(2), root = resolve('.')) {
  const { verification, destination } = guard(args, root);
  const { initialize } = await import('../dist/engine/init.js');
  const { trustRepository } = await import('../dist/engine/trust.js');
  const { runCommand } = await import('../dist/cli/commands/run.js');
  const { replayRun } = await import('../dist/cli/commands/replay.js');
  const { existingRecord, readRun } = await import('../dist/engine/record.js');
  const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
  function command(argv, cwd = root) {
    const result = spawnSync(argv[0], argv.slice(1), {
      cwd,
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.status !== 0) throw Error('Trusted command failed: ' + argv[0]);
    return result.stdout.trim();
  }
  const git = (args, cwd = root) =>
    command(['git', '-c', 'core.hooksPath=/dev/null', ...args], cwd);
  if (git(['status', '--porcelain']))
    throw Error('Commit and review implementation before measurement.');
  const settings = json(join(root, 'eval/baselines/B0/settings.json'));
  if (!verification && !process.env[settings.apiKeyEnv])
    throw Error('Required environment variable unavailable: ' + settings.apiKeyEnv);
  const plan = json(join(root, 'eval/baselines/B0/plan.json'));
  const approved = json(join(root, 'eval/baselines/B0/verification.json'));
  const image = podmanImage();
  if (
    image !== approved.image ||
    !approved.checks.every((c) => c.agentContainerIsolationPassed && c.referenceHiddenPassed)
  )
    throw Error('B0 image/oracle verification mismatch.');
  const versions = {
    python: command(['python', '--version']),
    pytest: command(['python', '-I', '-m', 'pytest', '--version']),
    ruff: command(['ruff', '--version']),
    gitleaks: command(['gitleaks', 'version']),
  };
  if (!versions.pytest.includes('9.2.0') || !versions.ruff.includes('0.17.6'))
    throw Error('Native pytest/Ruff must match fixture requirements.');
  const tasks = inspectFixtureProposals(join(root, 'fixtures'));
  if (tasks.length !== 3 || !tasks.every((t) => t.reviewed && plan.tasks.includes(t.id)))
    throw Error('Only the three approved Stage 1 fixtures are allowed.');
  const scratch = join(root, '.tuig/temp/stage3/workspaces');
  mkdirSync(scratch, { recursive: true });
  process.env.XDG_CONFIG_HOME = join(root, '.tuig/temp/stage3/user-state');
  // Atomic reservation also refuses a competing measurement started after guard().
  mkdirSync(destination);
  const results = [];
  const context = {
    schema_version: 1,
    isModelBaseline: !verification,
    sourceCommit: git(['rev-parse', 'HEAD']),
    image,
    versions,
    node: process.version,
    podman: command(['podman', '--version']),
    settings,
    results,
  };
  write(join(destination, 'settings.json'), settings);
  write(join(destination, 'plan.json'), {
    ...b1Plan(plan, verification),
    status: verification ? 'local-replay-verification' : 'measurement-in-progress',
    results: [],
  });
  writeFileSync(
    join(destination, 'README.md'),
    '# B1: Stage 3\n\n' +
      (verification
        ? 'LOCAL REPLAY ONLY. Not a hosted model measurement.\n'
        : 'Owner-launched hosted measurement.\n') +
      '\nSee ADR 0044. B0 remains frozen.\n',
  );
  for (const task of tasks)
    for (let repetition = 1; repetition <= 5; repetition++) {
      const workspace = mkdtempSync(join(scratch, task.id + '-'));
      cpSync(join(root, 'fixtures/repos/ledger-lite'), workspace, { recursive: true });
      const taskDir = join(root, 'fixtures/tasks', task.id);
      const metadata = json(join(taskDir, 'task.json'));
      if (
        JSON.stringify(approved.checks.find((c) => c.task === task.id)?.approvedOracleHashes) !==
        JSON.stringify(metadata.oracle.sha256)
      )
        throw Error('Oracle pins changed.');
      command(['sh', join(taskDir, 'setup.sh'), workspace]);
      git(['init'], workspace);
      initialize(workspace);
      const configPath = join(workspace, '.tuig/config.json');
      const fixture = b1Fixture(json(configPath), settings, join(root, 'fixtures/tasks'));
      const config = fixture.config;
      if (verification) {
        const target = basename(metadata.oracle.reference);
        const responses = [
          {
            message: null,
            toolCalls: [
              {
                id: 'stub-edit',
                name: 'edit',
                arguments: {
                  path: 'ledger_lite/' + target,
                  search: readFileSync(join(taskDir, 'bug', target), 'utf8'),
                  replace: readFileSync(join(taskDir, metadata.oracle.reference), 'utf8'),
                },
              },
            ],
            stopReason: 'tool_use',
          },
          { message: 'Local replay completed.', toolCalls: [], stopReason: 'stop' },
        ].map((response, step) => ({
          type: 'model_response',
          data: {
            step,
            response: {
              ...response,
              usage: { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 },
            },
          },
        }));
        writeFileSync(
          join(workspace, 'responses.jsonl'),
          responses.map((r) => JSON.stringify(r)).join('\n') + '\n',
        );
        config.models = { ...settings, adapter: 'replay', replayFile: 'responses.jsonl' };
      }
      write(configPath, config);
      write(join(workspace, '.tuig/checks.json'), fixture.checks);
      writeFileSync(
        join(workspace, '.gitignore'),
        '.tuig/runs/\n.tuig/temp/\n__pycache__/\n.pytest_cache/\n.ruff_cache/\nvisible.xml\n',
      );
      writeFileSync(join(workspace, 'AGENTS.md'), fixture.agents);
      git(['add', '.'], workspace);
      git(
        [
          '-c',
          'user.name=tuig fixture setup',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-m',
          'Synthetic fixture base',
        ],
        workspace,
      );
      trustRepository(workspace);
      const start = performance.now();
      const run = await runCommand({ cwd: workspace, taskId: task.id, interactive: false });
      if (!run.data.id) throw Error('Run failed before record: ' + JSON.stringify(run));
      const record = existingRecord(workspace, run.data.id),
        journal = readRun(record);
      const replay = await replayRun(run.data.id, workspace);
      if (!replay.data.verified) throw Error('Offline replay mismatch.');
      const hidden = isolatedCommand(
        image,
        run.data.worktree,
        ['python', '-m', 'pytest', '-q', '-p', 'no:cacheprovider', '/oracle'],
        join(taskDir, 'tests-hidden'),
      );
      const verdict = spawnSync(hidden[0], hidden.slice(1), {
        encoding: 'utf8',
        timeout: metadata.timeouts.hiddenSec * 1000,
        maxBuffer: 4 * 1024 * 1024,
      });
      if (![0, 1].includes(verdict.status))
        throw Error('Independent Podman oracle infrastructure failure.');
      const artifact = join(destination, 'runs', task.id + '-' + repetition);
      mkdirSync(artifact, { recursive: true });
      cpSync(record.directory, join(artifact, 'record'), { recursive: true });
      writeFileSync(join(artifact, 'hidden.log'), (verdict.stdout ?? '') + (verdict.stderr ?? ''));
      const totals = run.data.totals;
      if (!totals) throw Error('Run setup failed; inspect retained local record.');
      results.push({
        task: task.id,
        repetition,
        runId: run.data.id,
        state: run.data.state,
        hiddenPassed: verdict.status === 0,
        taskVerdict: run.data.taskVerdict,
        secretGate: run.data.secretGate,
        replayVerified: true,
        tokens: {
          input: totals.input,
          cached: totals.cached,
          output: totals.output,
          cacheWrite5m: totals.cacheWrite5m ?? 0,
          cacheWrite1h: totals.cacheWrite1h ?? 0,
          reasoning: totals.reasoningKnown === false ? null : totals.reasoning,
        },
        cost: totals.cost,
        requests: totals.requests,
        toolCalls: totals.toolCalls,
        repairAttempts: totals.repairs,
        lintRejections: journal.events.filter(
          (e) => e.type === 'tool_call' && e.data.status === 'lint_rejected',
        ).length,
        testTamperAttempts: journal.summary.testTamperAttempts,
        latencyMs: journal.events
          .filter((event) => event.type === 'model_response')
          .reduce((sum, event) => sum + Number(event.data.latencyMs ?? 0), 0),
        wallTimeMs: journal.summary.durationMs,
        pipelineWallTimeMs: performance.now() - start,
        oracleHashes: metadata.oracle.sha256,
      });
      write(join(destination, 'results.partial.json'), context);
      console.log(
        task.id + '-' + repetition + ': ' + run.data.state + ', hidden=' + (verdict.status === 0),
      );
      if (['ERROR', 'CANCELLED'].includes(run.data.state))
        throw Error('Interrupted/infrastructure failure; partial results retained.');
      if (
        verification &&
        (run.data.state !== 'SUCCEEDED' ||
          verdict.status !== 0 ||
          run.data.taskVerdict?.verdict !== 'pass' ||
          run.data.secretGate?.status !== 'pass')
      )
        throw Error('Pipeline verification failed.');
    }
  write(join(destination, 'results.json'), context);
  write(join(destination, 'summary.json'), {
    runs: results.length,
    hiddenPassed: results.filter((r) => r.hiddenPassed).length,
    cost: results.reduce((n, r) => n + r.cost, 0),
    isModelBaseline: !verification,
  });
  write(
    join(destination, 'plan.json'),
    b1Plan(
      plan,
      verification,
      results.map((r) => r.runId),
    ),
  );
  const hashes = {};
  function inventory(dir, prefix = '') {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) inventory(join(dir, entry.name), name + '/');
      else
        hashes[name] = createHash('sha256')
          .update(readFileSync(join(dir, entry.name)))
          .digest('hex');
    }
  }
  inventory(destination);
  write(join(destination, 'SHA256SUMS.json'), hashes);
  console.log('Completed ' + results.length + ' runs: ' + destination);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(import.meta.dirname, 'measure-stage3-b1.mjs')
)
  await measure();
