// Step 5.1 attempt 6 (ADR 0063), defence in depth: the main checkout's own Git configuration (the
// common directory's `config`, which run worktrees share) is the file a hard link on macOS could
// have let a confined command rewrite. A `core.fsmonitor` command or hooks set there must not run
// from any pinned Git call, harness or agent. Every pinned call goes through `runGit`, which
// already forces `core.fsmonitor=false` and `core.hooksPath=/dev/null` on the command line and in
// the environment; these tests show it, against a control in which plain Git does run them. Every
// payload only appends a line to a marker file outside the repository.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkpoint,
  createWorkspace,
  diffPatch,
  diffStat,
  snapshotTree,
} from '../dist/engine/workspace.js';
import { verifyWorkspace, workspaceIdentity } from '../dist/engine/workspace-integrity.js';
import { gitTool } from '../dist/runner/tools/git.js';

const slash = (path) => path.replaceAll('\\', '/');
const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];

/** Plain Git as a human would run it: no tuig overrides, no inherited GIT_CONFIG_* variables. */
function plainGit(cwd, args) {
  const env = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_CONFIG_/i.test(name)) env[name] = value;
  return spawnSync('git', [...IDENTITY, '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env,
  });
}

function git(cwd, args) {
  const r = plainGit(cwd, [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    ...args,
  ]);
  assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}

const HOOKS = [
  'pre-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'post-index-change',
  'reference-transaction',
  'post-checkout',
  'pre-auto-gc',
];

/**
 * A main repository with a run worktree, then `core.fsmonitor` and `core.hooksPath` (and the
 * default hooks directory) planted in the common directory, as a rewritten `<root>/.git/config`
 * would hold them.
 */
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-common-config-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, '.gitignore'), '.tuig/temp/\n');
  writeFileSync(join(repo, 'a.txt'), 'tracked\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const workspace = createWorkspace(repo, 'common');
  const marker = join(root, 'marker');
  const payload = join(root, 'payload.sh');
  writeFileSync(payload, 'printf "%s\\n" "$1" >> "' + slash(marker) + '"\n');
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  const defaultHooks = join(repo, '.git', 'hooks');
  mkdirSync(defaultHooks, { recursive: true });
  for (const dir of [hooks, defaultHooks])
    for (const hook of HOOKS) {
      const file = join(dir, hook);
      writeFileSync(file, '#!/bin/sh\nsh "' + slash(payload) + '" hook:' + hook + '\n');
      chmodSync(file, 0o755);
    }
  appendFileSync(
    join(repo, '.git', 'config'),
    '[core]\n\tfsmonitor = sh "' +
      slash(payload) +
      '" fsmonitor\n\thooksPath = ' +
      slash(hooks) +
      '\n',
  );
  const fired = () => (existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : []);
  const reset = () => rmSync(marker, { force: true });
  return {
    workspace,
    wt: workspace.path,
    gitDir: workspaceIdentity(workspace).gitDir,
    fired,
    reset,
  };
}

test('control: plain Git in the run worktree runs the fsmonitor command and hooks from the common config', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.wt, 'a.txt'), 'changed\n');
  assert.equal(plainGit(f.wt, ['status']).status, 0);
  assert.ok(f.fired().includes('fsmonitor'), 'fsmonitor did not run: ' + f.fired().join(','));
  assert.equal(plainGit(f.wt, ['commit', '-q', '-am', 'x']).status, 0);
  assert.ok(f.fired().includes('hook:pre-commit'), 'hooks did not run: ' + f.fired().join(','));
});

test('a core.fsmonitor command or hooks in the common config never run from harness pinned Git', (t) => {
  const f = fixture(t);
  const { workspace: ws } = f;
  const identity = workspaceIdentity(ws);
  writeFileSync(join(f.wt, 'a.txt'), 'changed\n');
  writeFileSync(join(f.wt, 'new.txt'), 'new\n');
  const ran = {};
  for (const [name, body] of [
    ['snapshotTree', () => snapshotTree(ws)],
    ['checkpoint', () => checkpoint(ws, 0)],
    ['diffStat', () => diffStat(ws)],
    ['diffPatch', () => diffPatch(ws)],
    ['verifyWorkspace', () => verifyWorkspace(ws, identity)],
  ]) {
    f.reset();
    body();
    if (f.fired().length) ran[name] = f.fired();
  }
  assert.deepEqual(ran, {}, 'these harness calls ran a program from the common config');
});

test('a core.fsmonitor command or hooks in the common config never run from agent Git', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.wt, 'a.txt'), 'changed\n');
  const ran = {};
  for (const [subcommand, args] of [
    ['status', []],
    ['diff', []],
    ['add', ['a.txt']],
    ['status', ['--short']],
    ['commit', ['-m', 'agent']],
  ]) {
    f.reset();
    const result = gitTool(f.wt, subcommand, args, f.gitDir);
    assert.equal(result.status, 'ok', subcommand + ': ' + result.output);
    if (f.fired().length) ran[subcommand + ' ' + args.join(' ')] = f.fired();
  }
  assert.deepEqual(ran, {}, 'these agent Git calls ran a program from the common config');
});
