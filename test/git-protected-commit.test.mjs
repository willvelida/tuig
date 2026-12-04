// Step 5.1: an agent cannot commit protected-path changes (such as .agents/** or docs/knowledge/**)
// that it made through run, without approval. The agent Git tool's commit lists the paths the
// commit would include and routes any protected one through policy as a protected write: denied
// in a non-interactive run, asked in an interactive one, and recorded either way (ADR 0061).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRecord, readRun } from '../dist/engine/record.js';
import { evaluate } from '../dist/engine/policy.js';
import { executeTool } from '../dist/runner/tools/index.js';
import { commitPaths } from '../dist/runner/tools/git.js';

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

/** A repository with a committed skill, knowledge base and package.json, and a run record. */
function fixture(t, { commit = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-git-protected-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.agents', 'skills', 'fix'), { recursive: true });
  mkdirSync(join(repo, 'docs', 'knowledge'), { recursive: true });
  mkdirSync(join(repo, 'tools'));
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'a.txt'), 'broken\n');
  writeFileSync(join(repo, 'package.json'), '{}\n');
  writeFileSync(join(repo, '.agents', 'skills', 'fix', 'SKILL.md'), '---\nname: fix\n---\nFix.\n');
  writeFileSync(join(repo, 'docs', 'knowledge', 'README.md'), '# Knowledge\n');
  // A workspace script the agent runs: it writes wherever it is told, as any program can.
  writeFileSync(
    join(repo, 'tools', 'write.mjs'),
    'import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[2], process.argv[3]);\n',
  );
  if (commit) {
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '-m', 'base']);
  }
  const store = createRecord(root, 'run-git', { env: {} });
  let n = 0;
  const call = (name, args, extra = {}) =>
    executeTool(
      { id: 'g' + n++, name, arguments: args },
      { root: repo, store, allowedCommands: [], ...extra },
    );
  // Writes through the run tool, with the exact argv trusted so it runs without asking.
  const write = (path, text) => {
    const argv = ['node', 'tools/write.mjs', path, text];
    return call('run', { argv, cwd: '.', timeoutMs: 30000 }, { allowedCommands: [argv] });
  };
  const head = () => spawnHead(repo);
  return { root, repo, store, call, write, head };
}
function spawnHead(repo) {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], {
    cwd: repo,
    encoding: 'utf8',
  });
  return r.status === 0 ? r.stdout.trim() : null;
}
const denials = (store) =>
  readRun(store)
    .events.filter((e) => e.type === 'policy_denied')
    .map((e) => e.data.rule);

for (const [label, path, rule] of [
  ['an .agents skill', '.agents/skills/fix/SKILL.md', 'protected-path:agent-skills'],
  ['a docs/knowledge item', 'docs/knowledge/new-item.md', 'protected-path:knowledge-base'],
]) {
  test('a run-made change to ' + label + ' cannot be committed without approval', async (t) => {
    const f = fixture(t);
    const before = f.head();
    const wrote = await f.write(path, 'changed by run\n');
    assert.equal(wrote.status, 'ok', wrote.output);
    const add = await f.call('git', { subcommand: 'add', args: ['-A'] });
    assert.equal(add.status, 'ok', add.output);
    const commit = await f.call('git', { subcommand: 'commit', args: ['-m', 'sneak'] });
    assert.equal(commit.status, 'policy_denied', commit.output);
    assert.match(commit.output, new RegExp(rule.replace(/[-:]/g, '\\$&')));
    assert.equal(f.head(), before, 'the commit must not happen');
    assert.deepEqual(denials(f.store), [rule]);
    // With an approver the commit is asked about, naming the protected path, and proceeds.
    const requests = [];
    const approved = await f.call(
      'git',
      { subcommand: 'commit', args: ['-m', 'approved'] },
      {
        approve: (request) => {
          requests.push(request);
          return 'allow_once';
        },
      },
    );
    assert.equal(approved.status, 'ok', approved.output);
    assert.notEqual(f.head(), before);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].rule, rule);
    assert.equal(requests[0].tool, 'git');
    assert.equal(requests[0].path, path);
  });
}

test('commit -a and a pathspec commit include tracked protected changes, so they ask', async (t) => {
  const f = fixture(t);
  const before = f.head();
  assert.equal((await f.write('.agents/skills/fix/SKILL.md', 'x\n')).status, 'ok');
  assert.equal((await f.write('package.json', '{"scripts":{}}\n')).status, 'ok');
  for (const args of [
    ['-a', '-m', 'all'],
    ['--all', '-m', 'all'],
    ['-m', 'only', '--', 'package.json'],
    ['-m', 'only', 'package.json'],
  ]) {
    const result = await f.call('git', { subcommand: 'commit', args });
    assert.equal(result.status, 'policy_denied', args.join(' ') + ': ' + result.output);
  }
  assert.equal(f.head(), before);
  assert.deepEqual([...new Set(denials(f.store))].sort(), [
    'protected-path:agent-skills',
    'protected-path:command-config',
  ]);
  // The approver sees every protected path, sorted.
  const seen = [];
  const allowed = await f.call(
    'git',
    { subcommand: 'commit', args: ['-a', '-m', 'all'] },
    { approve: (request) => (seen.push(request.path), 'allow_once') },
  );
  assert.equal(allowed.status, 'ok', allowed.output);
  assert.deepEqual(seen, ['.agents/skills/fix/SKILL.md, package.json']);
});

test('ordinary commits are not asked about, and staged protected changes are listed', async (t) => {
  const f = fixture(t);
  assert.equal((await f.write('a.txt', 'fixed\n')).status, 'ok');
  // A protected change left unstaged is not part of a plain commit.
  assert.equal((await f.write('docs/knowledge/README.md', '# Edited\n')).status, 'ok');
  assert.equal((await f.call('git', { subcommand: 'add', args: ['a.txt'] })).status, 'ok');
  assert.deepEqual(commitPaths(f.repo, ['-m', 'fix']), ['a.txt']);
  const asked = [];
  const result = await f.call(
    'git',
    { subcommand: 'commit', args: ['-m', 'fix'] },
    { approve: (request) => (asked.push(request), 'deny') },
  );
  assert.equal(result.status, 'ok', result.output);
  assert.deepEqual(asked, []);
  assert.deepEqual(denials(f.store), []);
  // A pathspec commit takes only the named paths, even with a protected change staged.
  assert.equal((await f.write('.agents/skills/fix/SKILL.md', 'staged\n')).status, 'ok');
  assert.equal((await f.write('a.txt', 'fixed again\n')).status, 'ok');
  assert.equal((await f.call('git', { subcommand: 'add', args: ['-A'] })).status, 'ok');
  assert.deepEqual(commitPaths(f.repo, ['-m', 'only', '--', 'a.txt']), ['a.txt']);
  const only = await f.call('git', { subcommand: 'commit', args: ['-m', 'only', '--', 'a.txt'] });
  assert.equal(only.status, 'ok', only.output);
  assert.deepEqual(commitPaths(f.repo, ['-m', 'rest']), [
    '.agents/skills/fix/SKILL.md',
    'docs/knowledge/README.md',
  ]);
  // Renames list both sides, so moving a protected file out of its directory still counts.
  git(f.repo, ['mv', 'docs/knowledge/README.md', 'moved.md']);
  assert.deepEqual(commitPaths(f.repo, ['-m', 'move']), [
    '.agents/skills/fix/SKILL.md',
    'docs/knowledge/README.md',
    'moved.md',
  ]);
});

test('the first commit of an unborn branch is checked too', async (t) => {
  const f = fixture(t, { commit: false });
  assert.equal(spawnHead(f.repo), null);
  assert.equal((await f.call('git', { subcommand: 'add', args: ['-A'] })).status, 'ok');
  const result = await f.call('git', { subcommand: 'commit', args: ['-m', 'first'] });
  assert.equal(result.status, 'policy_denied', result.output);
  assert.equal(spawnHead(f.repo), null);
});

test('policy: a protected git commit asks in every mode above plan and is denied in plan', () => {
  const call = {
    tool: 'git',
    flags: [],
    paths: [],
    hosts: [],
    write: true,
    protected: 'agent-skills',
  };
  for (const mode of ['ask', 'auto-edit', 'auto'])
    assert.deepEqual(
      [evaluate(call, { mode, root: '/w', interactive: true }).decision],
      ['ask'],
      mode,
    );
  assert.equal(evaluate(call, { mode: 'plan', root: '/w', interactive: true }).decision, 'deny');
  assert.equal(
    evaluate(call, { mode: 'auto', root: '/w', interactive: false }).rule,
    'protected-path:agent-skills',
  );
  // An unprotected commit keeps its baseline.
  assert.equal(
    evaluate({ ...call, protected: null }, { mode: 'ask', root: '/w', interactive: false })
      .decision,
    'allow',
  );
});
