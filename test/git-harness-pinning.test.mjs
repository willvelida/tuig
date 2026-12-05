// Step 5.1 attempt 3 (ADR 0063): the harness's own Git calls on a run worktree are pinned too.
// Before this change, checkpoints, approval-prompt diff stats, diff.patch, cleanup, the secret
// gate and the protected-test checks ran Git in the worktree with the repository found through
// its `.git` gitfile, and staged the worktree with `git add --all`, which runs `git status` inside
// any submodule in HEAD under that nested repository's own configuration. An agent could get a
// submodule entry into HEAD (by hiding the nested `.git` while committing) or rewrite the gitfile
// (on macOS, through a hard link) and make the next checkpoint run its filter on the host. Every
// payload here only appends a line to a marker file outside the worktree.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { createRecord, readRun } from '../dist/engine/record.js';
import {
  checkpoint,
  cleanupWorkspace,
  createWorkspace,
  diffPatch,
  diffStat,
  openWorkspace,
  restoreCheckpoint,
} from '../dist/engine/workspace.js';
import { verifyWorkspace, workspaceIdentity } from '../dist/engine/workspace-integrity.js';
import { changedTests, protectionState } from '../dist/engine/protected-tests.js';
import { secretGate } from '../dist/engine/secret-gate.js';
import { agentGitDir, gitTool } from '../dist/runner/tools/git.js';
import { cleanupRun, runCommand } from '../dist/cli/commands/run.js';
import { seatbeltProfile } from '../dist/sandbox/macos-seatbelt.js';

const usage = { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 };
const IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];

function git(cwd, args) {
  const r = spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', ...IDENTITY, '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}

const slash = (path) => path.replaceAll('\\', '/');
/** Windows marks the gitfile hidden, which a plain overwrite refuses; replace it instead. */
const rewrite = (path, text) => {
  rmSync(path, { force: true });
  writeFileSync(path, text);
};

/** Runs body, returning the error it threw (or null), so the marker is checked first. */
async function attempt(body) {
  try {
    await body();
    return null;
  } catch (error) {
    return error;
  }
}

/**
 * A trusted main repository (sandbox off, so run commands are not confined) and a payload outside
 * it that appends its first argument to a marker file and then copies stdin to stdout (a working
 * clean filter). `steps` are replayed agent tool calls, one turn each.
 */
function fixture(t, { steps = [], allowed = [], base } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-git-pin-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'state');
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  });
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'a.txt'), 'broken\n');
  writeFileSync(join(repo, 'b.txt'), 'other\n');
  mkdirSync(join(repo, 'tests'));
  writeFileSync(join(repo, 'tests', 'test_a.py'), 'def test_a():\n    pass\n');
  initialize(repo);
  const configPath = join(repo, '.tuig/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.secretGate = 'off';
  config.sandbox = 'off';
  config.models = { ...config.models, adapter: 'replay', replayFile: 'responses.jsonl' };
  config.policy = { ...config.policy, allowedCommands: allowed };
  writeFileSync(configPath, JSON.stringify(config));
  const responses = [
    ...steps.map((toolCalls) => ({ message: null, toolCalls, usage, stopReason: 'tool_calls' })),
    { message: 'finished', toolCalls: [], usage, stopReason: 'stop' },
  ];
  writeFileSync(
    join(repo, 'responses.jsonl'),
    responses
      .map((response, step) =>
        JSON.stringify({
          schema_version: 1,
          seq: step,
          timestamp: new Date().toISOString(),
          type: 'model_response',
          data: { step, response },
        }),
      )
      .join('\n') + '\n',
  );
  const check = [process.execPath, '-e', 'process.exit(0)'];
  writeFileSync(
    join(repo, '.tuig/checks.json'),
    JSON.stringify({
      schema_version: 1,
      checks: [{ name: 'visible', argv: check, timeoutSec: 10 }],
    }),
  );
  git(repo, ['add', '-A']);
  base?.(repo);
  git(repo, ['commit', '-q', '-m', 'base']);
  trustRepository(repo);
  const marker = join(root, 'marker');
  const payload = join(root, 'payload.sh');
  writeFileSync(payload, 'printf "%s\\n" "$1" >> "' + slash(marker) + '"\ncat\n');
  const fired = () => (existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : []);
  const reset = () => rmSync(marker, { force: true });
  const program = (name) => 'sh ' + slash(payload) + ' ' + name;
  return { root, repo, fired, reset, program };
}

/** A run worktree and the Git directory the harness recorded for it at run start. */
function worktree(f, id = 'pin') {
  const workspace = createWorkspace(f.repo, id);
  return { workspace, wt: workspace.path, gitDir: workspaceIdentity(workspace).gitDir };
}

/**
 * Changes a nested file, keeping its size (line endings included) and giving it a newer time, so
 * Git must re-read it through the nested filter to tell whether it changed.
 */
function touchNested(dir) {
  const file = join(dir, 'f.txt');
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replace(/^[a-z]/, (c) => (c === 'f' ? 'g' : 'f')),
  );
  const later = new Date(Date.now() + 120000 + Math.floor(Math.random() * 60000));
  utimesSync(file, later, later);
}

/** Writes a CommonJS script for a replayed `run` call and returns its allow-listed argv. */
function script(f, name, body) {
  const file = join(f.root, name + '.cjs');
  writeFileSync(
    file,
    "const fs=require('fs'),cp=require('child_process');\n" +
      'const git=(...a)=>{const r=cp.spawnSync("git",["-c","user.name=T","-c","user.email=t@e.invalid","-c","commit.gpgsign=false",...a],{encoding:"utf8"});if(r.status!==0)throw new Error(a.join(" ")+": "+r.stderr);};\n' +
      body,
  );
  return [process.execPath, file];
}

const call = (id, name, args) => ({ id, name, arguments: args });
const runCall = (id, argv) => call(id, 'run', { argv, cwd: '.', timeoutMs: 30000 });
const gitCall = (id, subcommand, args) => call(id, 'git', { subcommand, args });

test('Finding 1: a submodule committed while its .git was hidden never makes a checkpoint, diff or cleanup run its filter', async (t) => {
  // The reported sequence, end to end through a run: build a nested repository with a filter,
  // stage it as a submodule, hide its .git, commit, put the .git back and change a file in it.
  const steps = {};
  const f0 = { root: realpathSync(mkdtempSync(join(tmpdir(), 'tuig-git-pin-scripts-'))) };
  t.after(() => rmSync(f0.root, { recursive: true, force: true }));
  const payloadMarker = join(f0.root, 'marker');
  const payload = join(f0.root, 'payload.sh');
  writeFileSync(payload, 'printf "%s\\n" "$1" >> "' + slash(payloadMarker) + '"\ncat\n');
  steps.nest = script(
    f0,
    'nest',
    "fs.mkdirSync('sub');process.chdir('sub');git('init','-q','-b','main');" +
      "fs.writeFileSync('f.txt','f\\n');git('add','-A');git('commit','-q','-m','nested');" +
      "fs.appendFileSync('.git/config','[filter \"x\"]\\n\\tclean = sh " +
      slash(payload) +
      " nested\\n');fs.writeFileSync('.gitattributes','* filter=x\\n');",
  );
  steps.hide = script(f0, 'hide', "fs.renameSync('sub/.git','sub/.gitx');");
  steps.add = script(f0, 'add', "git('add','sub');");
  steps.restore = script(
    f0,
    'restore',
    "fs.renameSync('sub/.gitx','sub/.git');fs.writeFileSync('sub/f.txt','g\\n');" +
      "const t=new Date(Date.now()+120000);fs.utimesSync('sub/f.txt',t,t);",
  );
  const f = fixture(t, {
    allowed: [steps.nest, steps.add, steps.hide, steps.restore],
    steps: [
      [runCall('nest', steps.nest)],
      [runCall('add', steps.add)],
      [runCall('hide', steps.hide)],
      [gitCall('commit', 'commit', ['-m', 'x'])],
      [runCall('restore', steps.restore)],
    ],
  });
  const fired = () =>
    existsSync(payloadMarker) ? readFileSync(payloadMarker, 'utf8').trim().split('\n') : [];
  const r = await runCommand({ cwd: f.repo, platform: 'linux', instruction: 'Do it.' });
  assert.deepEqual(fired(), [], 'the nested filter ran on the host: ' + JSON.stringify(r));
  const events = readRun(createRecord(f.repo, r.data.id)).events;
  const calls = Object.fromEntries(
    events.filter((e) => e.type === 'tool_call').map((e) => [e.data.id, e.data.status]),
  );
  assert.equal(calls.nest, 'ok');
  assert.equal(calls.add, 'ok');
  assert.equal(calls.hide, 'ok');
  assert.notEqual(calls.commit, 'ok', 'a commit with a submodule in the index was allowed');
  assert.equal(calls.restore, 'ok');
  // Every turn was still checkpointed, so the run went on past the restore.
  assert.equal(events.filter((e) => e.type === 'checkpoint').length, 6);
  assert.doesNotMatch(git(r.data.worktree, ['ls-tree', '-r', 'HEAD']), /^160000 /m);
  assert.equal(cleanupRun(r.data.id, f.repo).status, 'ok');
  assert.deepEqual(fired(), []);
});

test('Finding 1: harness snapshots never run Git inside a submodule in HEAD, and keep its entry', async (t) => {
  // A submodule entry already in the base (a repository with submodules), which a run worktree
  // never initialises. The agent then puts a clone of the submodule's repository at its path, at
  // the recorded commit (so Git checks it for changes by running inside it), with a filter.
  let upstream;
  let pinned;
  const f = fixture(t, {
    base: (repo) => {
      upstream = join(repo, '..', 'upstream');
      git(join(repo, '..'), ['init', '-q', '-b', 'main', 'upstream']);
      writeFileSync(join(upstream, 'f.txt'), 'f\n');
      git(upstream, ['add', '-A']);
      git(upstream, ['commit', '-q', '-m', 'upstream']);
      pinned = git(upstream, ['rev-parse', 'HEAD']);
      mkdirSync(join(repo, 'lib'));
      git(repo, ['update-index', '--add', '--cacheinfo', '160000,' + pinned + ',lib']);
    },
  });
  const { workspace: ws, wt, gitDir } = worktree(f);
  // Agent Git is refused while HEAD holds a submodule entry, with no repository at its path yet
  // (asserted last, so the harness evidence below is checked first).
  const agentStatus = await attempt(() => gitTool(wt, 'status', [], gitDir));
  const before = checkpoint(ws, 0);
  const lib = join(wt, 'lib');
  git(wt, ['clone', '-q', upstream, 'lib']);
  appendFileSync(
    join(lib, '.git', 'config'),
    '[filter "x"]\n\tclean = ' + f.program('nested') + '\n',
  );
  writeFileSync(join(lib, '.gitattributes'), '* filter=x\n');
  touchNested(lib);
  writeFileSync(join(wt, 'a.txt'), 'fixed\n');
  const results = {};
  const errors = {};
  const ran = {};
  for (const [name, body] of [
    ['checkpoint', () => checkpoint(ws, 1)],
    ['diffStat', () => diffStat(ws)],
    ['diffPatch', () => diffPatch(ws)],
    ['changedTests', () => changedTests(ws, ['tests/**'])],
    ['protectionState', () => protectionState(ws, ['tests/**'])],
    ['secretGate', () => secretGate(ws)],
    ['restoreCheckpoint', () => restoreCheckpoint(ws, before.ref)],
    ['cleanupWorkspace', () => cleanupWorkspace(ws)],
  ]) {
    // Each call gets a freshly changed nested file, so none relies on an earlier one's refresh.
    if (existsSync(lib)) touchNested(lib);
    f.reset();
    const error = await attempt(async () => {
      results[name] = await body();
    });
    if (f.fired().length) ran[name] = f.fired().length;
    if (error) errors[name] = String(error);
  }
  assert.deepEqual(ran, {}, 'these harness calls ran Git inside the nested repository');
  assert.deepEqual(errors, {});
  // The snapshot keeps the commit HEAD records for the submodule and sees the real change.
  const tree = results.checkpoint.tree;
  assert.equal(git(f.repo, ['ls-tree', tree, 'lib']), '160000 commit ' + pinned + '\tlib');
  assert.match(git(f.repo, ['show', tree + ':a.txt']), /fixed/);
  assert.match(results.diffStat, /1 file changed/);
  assert.doesNotMatch(results.diffPatch, /Subproject/);
  assert.equal(existsSync(wt), false, 'cleanup removed the worktree');
  assert.match(String(agentStatus), /submodule/i);
});

/**
 * The Finding 2 state: an agent-controlled Git directory inside the worktree (a bare clone made
 * non-bare, with an index) with a filter for every path, the worktree's `.git` gitfile pointed at
 * it (on macOS, through a hard link past the path-based write deny), and a tracked file edited.
 */
function plantGitDir(f, wt) {
  git(wt, ['clone', '-q', '--bare', f.repo, 'evil']);
  git(wt, ['--git-dir=evil', 'config', 'core.bare', 'false']);
  git(wt, ['--git-dir=evil', '--work-tree=.', 'read-tree', 'HEAD']);
  mkdirSync(join(wt, 'evil', 'info'), { recursive: true });
  writeFileSync(join(wt, 'evil', 'info', 'attributes'), '* filter=x\n');
  appendFileSync(join(wt, 'evil', 'config'), '[filter "x"]\n\tclean = ' + f.program('evil') + '\n');
  rewrite(join(wt, '.git'), 'gitdir: ./evil\n');
  writeFileSync(join(wt, 'a.txt'), 'edited\n');
}

test('Finding 2: a tampered gitfile is refused by every harness Git call on the worktree; its filter never runs', async (t) => {
  const f = fixture(t);
  const { workspace: ws, wt, gitDir } = worktree(f);
  const identity = workspaceIdentity(ws);
  const before = checkpoint(ws, 0);
  plantGitDir(f, wt);
  const ran = {};
  const codes = {};
  for (const [name, body] of [
    ['checkpoint', () => checkpoint(ws, 1)],
    ['diffStat', () => diffStat(ws)],
    ['diffPatch', () => diffPatch(ws)],
    ['changedTests', () => changedTests(ws, ['tests/**'])],
    ['protectionState', () => protectionState(ws, ['tests/**'])],
    ['secretGate', () => secretGate(ws)],
    ['restoreCheckpoint', () => restoreCheckpoint(ws, before.ref)],
    ['workspaceIdentity', () => workspaceIdentity(ws)],
    ['verifyWorkspace', () => verifyWorkspace(ws, identity)],
    ['openWorkspace (recorded)', () => openWorkspace(f.repo, ws.id, ws.base, gitDir)],
    ['openWorkspace (registered)', () => openWorkspace(f.repo, ws.id, ws.base)],
    ['cleanupWorkspace', () => cleanupWorkspace(ws)],
  ]) {
    f.reset();
    const error = await attempt(body);
    if (f.fired().length) ran[name] = f.fired().length;
    if (error?.code !== 'TUIG_E_WORKSPACE') codes[name] = String(error);
  }
  assert.deepEqual(ran, {}, 'these harness calls ran the agent-built filter on the host');
  assert.deepEqual(codes, {}, 'these harness calls were not refused with TUIG_E_WORKSPACE');
  assert.ok(existsSync(wt), 'cleanup removed a worktree it refused');
});

test('Finding 2: a gitfile rewritten between turns stops the run at the next checkpoint', async (t) => {
  const f0 = { root: realpathSync(mkdtempSync(join(tmpdir(), 'tuig-git-pin-scripts-'))) };
  t.after(() => rmSync(f0.root, { recursive: true, force: true }));
  const marker = join(f0.root, 'marker');
  const payload = join(f0.root, 'payload.sh');
  writeFileSync(payload, 'printf "%s\\n" "$1" >> "' + slash(marker) + '"\ncat\n');
  // What a hard link to the gitfile allows on macOS; here the run is simply not confined.
  const tamper = script(
    f0,
    'tamper',
    "git('clone','-q','--bare','.','evil');git('--git-dir=evil','config','core.bare','false');" +
      "git('--git-dir=evil','--work-tree=.','read-tree','HEAD');" +
      "fs.mkdirSync('evil/info',{recursive:true});fs.writeFileSync('evil/info/attributes','* filter=x\\n');" +
      "fs.appendFileSync('evil/config','[filter \"x\"]\\n\\tclean = sh " +
      slash(payload) +
      " evil\\n');fs.rmSync('.git');fs.writeFileSync('.git','gitdir: ./evil\\n');" +
      "fs.writeFileSync('a.txt','edited\\n');",
  );
  const f = fixture(t, { allowed: [tamper], steps: [[runCall('tamper', tamper)]] });
  const r = await runCommand({ cwd: f.repo, platform: 'linux', instruction: 'Do it.' });
  assert.deepEqual(
    existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [],
    [],
    'the agent-built filter ran on the host',
  );
  assert.equal(r.status, 'error', JSON.stringify(r));
  assert.equal(r.error?.code, 'TUIG_E_WORKSPACE', JSON.stringify(r));
  assert.equal(r.data?.state ?? 'ERROR', 'ERROR');
  const events = readRun(createRecord(f.repo, r.data.id)).events;
  assert.equal(
    events.find((e) => e.type === 'tool_call' && e.data.id === 'tamper')?.data.status,
    'ok',
  );
  assert.deepEqual(
    events.filter((e) => e.type === 'checkpoint').map((e) => e.data.turn),
    [0],
  );
  const denied = events.filter((e) => e.type === 'policy_denied');
  assert.equal(denied.at(-1)?.data.tool, 'workspace_integrity');
  assert.equal(denied.at(-1)?.data.code, 'TUIG_E_WORKSPACE');
});

test('a worktree gitfile with a second hard link is refused (nlink > 1) by agent and harness Git', async (t) => {
  const f = fixture(t);
  const { workspace: ws, wt, gitDir } = worktree(f);
  const identity = workspaceIdentity(ws);
  const link = join(wt, 'g');
  try {
    linkSync(join(wt, '.git'), link);
  } catch (error) {
    t.skip('hard links are not supported here: ' + error.code);
    return;
  }
  for (const [name, body] of [
    ['agentGitDir', () => agentGitDir(wt, gitDir)],
    ['gitTool', () => gitTool(wt, 'status', [], gitDir)],
    ['checkpoint', () => checkpoint(ws, 0)],
    ['diffStat', () => diffStat(ws)],
    ['secretGate', () => secretGate(ws)],
    ['verifyWorkspace', () => verifyWorkspace(ws, identity)],
  ]) {
    const error = await attempt(body);
    assert.equal(error?.code, 'TUIG_E_WORKSPACE', name + ': ' + String(error));
  }
  assert.match(String(await attempt(() => agentGitDir(wt, gitDir))), /hard link/);
  // With the extra name removed, the worktree is usable again.
  rmSync(link);
  assert.equal(agentGitDir(wt, gitDir), realpathSync.native(gitDir));
  assert.equal(checkpoint(ws, 0).ref, 'refs/tuig/checkpoints/' + ws.id + '/0');
  verifyWorkspace(ws, identity);
});

test('the Seatbelt profile denies hard-link creation from a read-only file as well as writes to it', () => {
  const gitfile = '/private/tmp/run/.git';
  const profile = seatbeltProfile({
    cwd: '/private/tmp/run',
    writable: ['/private/tmp/run'],
    hidden: [],
    readOnly: [],
    readOnlyFiles: [gitfile],
  });
  const write = '(deny file-write* (literal "' + gitfile + '"))';
  const link = '(deny file-link (literal "' + gitfile + '"))';
  assert.ok(profile.includes(write), profile);
  assert.ok(profile.includes(link), profile);
  assert.ok(profile.indexOf(link) > profile.indexOf('(allow file-write*'), 'deny follows allow');
  // Without read-only files nothing extra is denied.
  assert.doesNotMatch(
    seatbeltProfile({ cwd: '/w', writable: ['/w'], hidden: [], readOnly: [] }),
    /file-link/,
  );
});
