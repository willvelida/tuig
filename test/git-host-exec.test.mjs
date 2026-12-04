// Step 5.1 attempt 2 (ADR 0063): host-side agent Git never runs a program the agent chose.
// Before the fix, an agent that rewrote the run worktree's `.git` gitfile (through a sandboxed
// run) to point at a Git directory it built could make the harness's own, unsandboxed Git call
// run a filter driver or editor from that directory's configuration. The harness now pins the
// Git directory it recorded, refuses a changed gitfile, neutralises program-running settings,
// refuses submodules whose nested repository Git would enter, and the sandbox keeps the gitfile
// read-only. Every payload only appends a line to a marker file outside the worktree.
// Tests that need a real sandbox skip where none works unless TUIG_REQUIRE_SANDBOX=1.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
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
import { createRecord, readRun } from '../dist/engine/record.js';
import { createWorkspace } from '../dist/engine/workspace.js';
import { workspaceIdentity } from '../dist/engine/workspace-integrity.js';
import { executeTool } from '../dist/runner/tools/index.js';
import { commitPaths, gitTool } from '../dist/runner/tools/git.js';
import { runProcess } from '../dist/runner/tools/run.js';
import { detectSandbox, sandboxArgv } from '../dist/sandbox/index.js';
import { seatbeltProfile } from '../dist/sandbox/macos-seatbelt.js';

const sandbox = process.platform === 'win32' ? null : detectSandbox();
const needsSandbox = {
  skip: process.platform === 'win32' || (!sandbox && process.env.TUIG_REQUIRE_SANDBOX !== '1'),
  timeout: 30000,
};

function git(cwd, args) {
  const r = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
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

/**
 * A main repository with a run worktree, and a payload outside both that appends its first
 * argument to a marker file and then copies stdin to stdout (a working clean filter).
 */
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-git-host-exec-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, '.gitignore'), '.tuig/temp/\n');
  writeFileSync(join(repo, 'a.txt'), 'broken\n');
  writeFileSync(join(repo, 'b.txt'), 'other\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const marker = join(root, 'marker');
  const payload = join(root, 'payload.sh');
  writeFileSync(payload, 'printf "%s\\n" "$1" >> "' + slash(marker) + '"\ncat\n');
  const fired = () => (existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : []);
  const reset = () => rmSync(marker, { force: true });
  const program = (name) => 'sh ' + slash(payload) + ' ' + name;
  return { root, repo, marker, payload, fired, reset, program };
}

/** A run worktree and the Git directory the harness recorded for it at run start. */
function worktree(t, f, id = 'exec') {
  const workspace = createWorkspace(f.repo, id);
  return { workspace, wt: workspace.path, gitDir: workspaceIdentity(workspace).gitDir };
}

/**
 * The exploit: an agent-controlled Git directory inside the worktree (a bare clone made
 * non-bare, with an index), a filter driver for every path and an editor, and the worktree's
 * `.git` gitfile pointed at it. A tracked file is then edited.
 */
function plantGitDir(f, wt) {
  git(wt, ['clone', '-q', '--bare', f.repo, 'evil']);
  git(wt, ['--git-dir=evil', 'config', 'core.bare', 'false']);
  git(wt, ['--git-dir=evil', '--work-tree=.', 'read-tree', 'HEAD']);
  mkdirSync(join(wt, 'evil', 'info'), { recursive: true });
  writeFileSync(join(wt, 'evil', 'info', 'attributes'), '* filter=x\n');
  appendFileSync(
    join(wt, 'evil', 'config'),
    '[filter "x"]\n\tclean = ' +
      f.program('clean') +
      '\n[core]\n\teditor = ' +
      f.program('editor') +
      '\n',
  );
  rewrite(join(wt, '.git'), 'gitdir: ./evil\n');
  writeFileSync(join(wt, 'a.txt'), 'edited\n');
}

/** Runs body, returning the error it threw (or null), so the marker is checked first. */
function attempt(body) {
  try {
    body();
    return null;
  } catch (error) {
    return error;
  }
}

test('an agent-built Git directory: commitPaths runs none of its programs on the host', (t) => {
  const f = fixture(t);
  const { wt, gitDir } = worktree(t, f);
  plantGitDir(f, wt);
  for (const recorded of [gitDir, undefined]) {
    f.reset();
    const error = attempt(() => commitPaths(wt, ['-a', '-m', 'x'], recorded));
    assert.deepEqual(f.fired(), [], 'a filter from the agent Git directory ran on the host');
    assert.equal(error?.code, 'TUIG_E_WORKSPACE', String(error));
  }
});

test('an agent-built Git directory: git add, status, diff and an editor commit run nothing', (t) => {
  const f = fixture(t);
  const { wt, gitDir } = worktree(t, f);
  plantGitDir(f, wt);
  for (const [subcommand, args] of [
    ['add', ['-A']],
    ['status', ['--short']],
    ['diff', []],
    ['commit', []],
    ['commit', ['-a']],
  ]) {
    f.reset();
    const error = attempt(() => gitTool(wt, subcommand, args, gitDir));
    assert.deepEqual(f.fired(), [], subcommand + ' ' + args.join(' ') + ' ran a program');
    assert.equal(error?.code, 'TUIG_E_WORKSPACE', subcommand + ': ' + String(error));
  }
});

test('a tampered gitfile is refused with TUIG_E_WORKSPACE and recorded; the agent call never runs', async (t) => {
  const f = fixture(t);
  const { wt, gitDir } = worktree(t, f);
  const store = createRecord(f.root, 'run-tamper', { env: {} });
  let n = 0;
  const call = (subcommand, args) =>
    executeTool(
      { id: 't' + n++, name: 'git', arguments: { subcommand, args } },
      { root: wt, store, allowedCommands: [], gitDir },
    );
  // Untampered, the pinned call works and sees the worktree's own change.
  writeFileSync(join(wt, 'a.txt'), 'fixed\n');
  const ok = await call('status', ['--short']);
  assert.equal(ok.status, 'ok', ok.output);
  assert.match(ok.output, /a\.txt/);
  // Repointed at the main repository's Git directory: a real repository, but not the recorded one.
  const original = readFileSync(join(wt, '.git'), 'utf8');
  rewrite(join(wt, '.git'), 'gitdir: ' + slash(join(f.repo, '.git')) + '\n');
  const refused = await call('status', ['--short']);
  assert.equal(refused.status, 'policy_denied', refused.output);
  assert.match(refused.output, /gitfile/i);
  const denied = readRun(store).events.filter((e) => e.type === 'policy_denied');
  assert.equal(denied.length, 1);
  assert.equal(denied[0].data.code, 'TUIG_E_WORKSPACE');
  assert.equal(denied[0].data.tool, 'git');
  assert.equal(denied[0].data.rule, 'git-identity');
  // Replaced by a directory, or missing: refused too.
  rmSync(join(wt, '.git'));
  assert.equal((await call('status', [])).status, 'policy_denied');
  mkdirSync(join(wt, '.git'));
  assert.equal((await call('status', [])).status, 'policy_denied');
  rmSync(join(wt, '.git'), { recursive: true });
  rewrite(join(wt, '.git'), original);
  assert.equal((await call('status', [])).status, 'ok');
  // The full exploit through executeTool: refused before the commit check lists any path.
  plantGitDir(f, wt);
  const exploit = await call('commit', ['-a', '-m', 'x']);
  assert.deepEqual(f.fired(), []);
  assert.equal(exploit.status, 'policy_denied', exploit.output);
});

test('program-running settings are neutralised even in an agent-writable Git directory', (t) => {
  const f = fixture(t);
  // A plain repository as the workspace: its `.git` directory is writable by the agent, so only
  // the neutralisation (not the pinning) keeps its configuration from running programs.
  const repo = f.repo;
  appendFileSync(
    join(repo, '.git', 'config'),
    '[filter "x"]\n\tclean = ' +
      f.program('clean') +
      '\n\tsmudge = ' +
      f.program('smudge') +
      '\n\trequired = true\n[filter "Odd Name.v2"]\n\tprocess = ' +
      f.program('process') +
      '\n[core]\n\teditor = ' +
      f.program('editor') +
      '\n\tpager = ' +
      f.program('pager') +
      '\n[diff]\n\texternal = ' +
      f.program('external') +
      '\n[diff "t"]\n\ttextconv = ' +
      f.program('textconv') +
      '\n[gc]\n\tauto = 1\n',
  );
  writeFileSync(join(repo, '.gitattributes'), '*.txt filter=x diff=t\n*.md filter="Odd Name.v2"\n');
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo, '.git', 'info', 'attributes'), 'b.txt filter=x\n');
  writeFileSync(join(repo, 'a.txt'), 'fixed\n');
  writeFileSync(join(repo, 'c.md'), 'new\n');
  for (const [subcommand, args] of [
    ['status', ['--short']],
    ['diff', []],
    ['add', ['-A']],
    ['diff', ['--cached', '--stat']],
    ['commit', []],
    ['commit', ['-m', 'pinned']],
    ['log', ['--stat', '-n', '1']],
    ['show', ['--stat']],
  ]) {
    const result = gitTool(repo, subcommand, args);
    assert.deepEqual(f.fired(), [], subcommand + ' ' + args.join(' ') + ': ' + result.output);
    if (subcommand !== 'commit' || args.length)
      assert.equal(result.status, 'ok', subcommand + ': ' + result.output);
  }
  writeFileSync(join(repo, 'b.txt'), 'changed\n');
  assert.deepEqual(commitPaths(repo, ['-a', '-m', 'x']), ['b.txt']);
  assert.deepEqual(f.fired(), []);
  // Without the filter, the committed content is the file as written.
  assert.equal(git(repo, ['show', 'HEAD:a.txt']), 'fixed');
});

test('a filter in the real Git directory and a worktree .gitattributes run nothing either', (t) => {
  const f = fixture(t);
  const { wt, gitDir } = worktree(t, f);
  // The real (common) configuration is the human's; the worktree attributes are the agent's.
  appendFileSync(
    join(f.repo, '.git', 'config'),
    '[filter "x"]\n\tclean = ' + f.program('clean') + '\n',
  );
  writeFileSync(join(wt, '.gitattributes'), '* filter=x\n');
  writeFileSync(join(wt, 'a.txt'), 'fixed\n');
  for (const [subcommand, args] of [
    ['status', []],
    ['diff', []],
    ['add', ['-A']],
    ['commit', ['-m', 'agent']],
  ]) {
    const result = gitTool(wt, subcommand, args, gitDir);
    assert.equal(result.status, 'ok', subcommand + ': ' + result.output);
  }
  assert.deepEqual(commitPaths(wt, ['-a', '-m', 'x'], gitDir), []);
  assert.deepEqual(f.fired(), []);
});

test('a submodule whose nested repository the agent built is refused before Git enters it', (t) => {
  const f = fixture(t);
  const { wt, gitDir } = worktree(t, f);
  const sub = join(wt, 'sub');
  mkdirSync(sub);
  git(sub, ['init', '-q', '-b', 'main']);
  writeFileSync(join(sub, 'f.txt'), 'f\n');
  writeFileSync(join(sub, '.gitattributes'), '* filter=x\n');
  git(sub, ['add', '-A']);
  git(sub, ['commit', '-q', '-m', 'nested']);
  appendFileSync(
    join(sub, '.git', 'config'),
    '[filter "x"]\n\tclean = ' + f.program('nested') + '\n',
  );
  // Adding the nested repository records a gitlink and runs nothing in it.
  assert.equal(gitTool(wt, 'add', ['-A'], gitDir).status, 'ok');
  assert.deepEqual(f.fired(), []);
  // Same size, newer time: Git must re-read the nested file through the nested filter.
  writeFileSync(join(sub, 'f.txt'), 'g\n');
  for (const [subcommand, args] of [
    ['status', []],
    ['diff', []],
    ['add', ['-u']],
    ['commit', ['-a', '-m', 'x']],
  ]) {
    const error = attempt(() => gitTool(wt, subcommand, args, gitDir));
    assert.deepEqual(f.fired(), [], subcommand + ' entered the nested repository');
    assert.match(String(error), /submodule/i, subcommand);
  }
  const error = attempt(() => commitPaths(wt, ['-a', '-m', 'x'], gitDir));
  assert.deepEqual(f.fired(), []);
  assert.match(String(error), /submodule/i);
});

test('the sandbox spec keeps a worktree gitfile read-only (bwrap argv and seatbelt profile)', (t) => {
  const f = fixture(t);
  const { wt } = worktree(t, f);
  const gitfile = join(wt, '.git');
  const spec = {
    cwd: wt,
    writable: [wt],
    hidden: [],
    readOnly: [],
    readOnlyFiles: [gitfile],
  };
  const profile = seatbeltProfile(spec);
  const deny = '(deny file-write* (literal "' + gitfile.replaceAll('\\', '\\\\') + '"))';
  assert.ok(profile.includes(deny), profile);
  assert.ok(profile.indexOf(deny) > profile.indexOf('(allow file-write*'), 'deny follows allow');
  if (process.platform === 'linux') {
    const argv = sandboxArgv({ kind: 'bwrap', executable: 'bwrap' }, spec, ['true']);
    const bind = argv.indexOf('--bind');
    const ro = argv.findIndex((arg, i) => arg === '--ro-bind' && argv[i + 1] === gitfile);
    assert.ok(bind !== -1 && ro > bind, argv.join(' '));
    assert.equal(argv[ro + 2], gitfile);
  }
});

test(
  'a sandboxed run cannot rewrite, replace or remove the worktree gitfile, or the real Git directory',
  needsSandbox,
  async (t) => {
    if (!sandbox) assert.fail('TUIG_REQUIRE_SANDBOX=1 but no sandbox works here');
    const f = fixture(t);
    const { wt, gitDir } = worktree(t, f);
    const gitfile = join(wt, '.git');
    const before = readFileSync(gitfile, 'utf8');
    const config = join(f.repo, '.git', 'config');
    const configBefore = readFileSync(config, 'utf8');
    const run = (script) => runProcess(wt, ['/bin/sh', '-c', script], '.', 10000, { sandbox });
    for (const script of [
      'printf "gitdir: ./evil\\n" > .git',
      'rm -f .git',
      'mv .git moved',
      'printf "gitdir: ./evil\\n" > g && mv -f g .git',
      'printf "[x]\\n" >> ' + JSON.stringify(join(gitDir, 'config')),
      'printf "[x]\\n" >> ' + JSON.stringify(config),
    ]) {
      const result = await run(script);
      assert.notEqual(result.status, 'ok', script + ': ' + result.output);
      assert.equal(readFileSync(gitfile, 'utf8'), before, script);
    }
    assert.equal(readFileSync(config, 'utf8'), configBefore);
    // Everything else in the worktree stays writable.
    const write = await run('printf "fixed\\n" > a.txt && mkdir -p d && printf x > d/.git');
    assert.equal(write.status, 'ok', write.output);
    assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'fixed\n');
  },
);
