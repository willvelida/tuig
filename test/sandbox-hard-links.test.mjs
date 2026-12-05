// Step 5.1 attempt 5 (ADR 0063): a confined command cannot hard-link a file it may not write.
// Seatbelt's `file-link` is not part of `file-write*`, and run worktrees live inside the main
// checkout, on the same volume as its `.git/config`, `.git/worktrees/<id>` and tracked files. A
// command could link one of them into the writable worktree and write it through the new name
// (for example a `core.fsmonitor` command the human's next `git status` would run). The profile
// now denies `file-link` except inside the writable roots. The confined test is mandatory under
// TUIG_REQUIRE_SANDBOX=1 on macOS (CI); the same checks run under bubblewrap on Linux, where
// `link()` across the sandbox's binds fails with `EXDEV`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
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
import { createWorkspace } from '../dist/engine/workspace.js';
import { workspaceIdentity } from '../dist/engine/workspace-integrity.js';
import { runProcess } from '../dist/runner/tools/run.js';
import { detectSandbox, sandboxSpec } from '../dist/sandbox/index.js';
import { seatbeltProfile } from '../dist/sandbox/macos-seatbelt.js';

const sandbox = process.platform === 'win32' ? null : detectSandbox();
const requireSandbox = process.env.TUIG_REQUIRE_SANDBOX === '1';
const confined = (platform) => ({
  skip: process.platform !== platform || (!sandbox && !requireSandbox),
  timeout: 60000,
});

test('the Seatbelt profile denies every hard link, allows them in writable roots, and keeps the gitfile deny last', () => {
  const wt = '/private/tmp/repo/.tuig/temp/worktrees/r1';
  const home = '/private/var/folders/x/T/tuig-home-1';
  const gitfile = wt + '/.git';
  const profile = seatbeltProfile({
    cwd: wt,
    writable: [wt, home],
    hidden: ['/Users/u'],
    readOnly: [],
    readOnlyFiles: [gitfile],
    confineHardLinks: true,
  });
  const lines = profile.trim().split('\n');
  const at = (rule) => {
    const index = lines.indexOf(rule);
    assert.notEqual(index, -1, rule + ' missing from:\n' + profile);
    return index;
  };
  const writeDeny = at('(deny file-write*)');
  const writeAllow = lines.findIndex((line) => line.startsWith('(allow file-write* '));
  // The global deny carries no filter, so it covers every path.
  const linkDeny = at('(deny file-link)');
  const linkAllow = at('(allow file-link (subpath "' + wt + '") (subpath "' + home + '"))');
  const gitfileDeny = at('(deny file-link (literal "' + gitfile + '"))');
  assert.ok(writeDeny < writeAllow && writeAllow < linkDeny, profile);
  // Later rules win: the scoped allow follows the global deny, the gitfile deny follows both.
  assert.ok(linkDeny < linkAllow && linkAllow < gitfileDeny, profile);
  assert.equal(lines.filter((line) => line.includes('file-link')).length, 3, profile);
});

test('every sandbox spec the harness builds confines hard links', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-hard-links-spec-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spec = sandboxSpec({ cwd: dir, writable: [dir] });
  assert.equal(spec.confineHardLinks, true);
  const profile = seatbeltProfile(spec).split('\n');
  assert.ok(profile.includes('(deny file-link)'));
  assert.ok(
    profile.indexOf('(deny file-link)') < profile.findIndex((l) => /^\(allow file-link /.test(l)),
  );
});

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

/** A main checkout with a run worktree inside it, as `createWorkspace` lays them out. */
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-hard-links-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, '.gitignore'), '.tuig/temp/\n');
  writeFileSync(join(repo, 'a.txt'), 'tracked\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const workspace = createWorkspace(repo, 'links');
  return { repo, wt: workspace.path, gitDir: workspaceIdentity(workspace).gitDir };
}

async function hardLinkChecks(t) {
  if (!sandbox) assert.fail('TUIG_REQUIRE_SANDBOX=1 but no sandbox works here');
  const { repo, wt, gitDir } = fixture(t);
  const run = (argv) => runProcess(wt, argv, '.', 10000, { sandbox });
  const protectedFiles = [
    join(repo, '.git', 'config'),
    join(repo, 'a.txt'),
    join(gitDir, 'HEAD'),
    join(wt, '.git'),
  ];
  const before = protectedFiles.map((file) => readFileSync(file, 'utf8'));
  // Each source is outside the writable roots (or the read-only gitfile); the new name is not.
  const sources = [
    ...protectedFiles,
    // The reported form: a relative path from the worktree to the main checkout's config.
    '../../../../.git/config',
  ];
  // One confined command tries every link, and writes through any that succeeds.
  const attempt = await run([
    '/bin/sh',
    '-c',
    'i=0; for s in "$@"; do i=$((i+1)); if ln "$s" "link$i"; then ' +
      'printf "[core]\\n\\tfsmonitor = false\\n" >> "link$i"; echo "LINKED $s"; ' +
      'else echo "REFUSED $s"; fi; done',
    'sh',
    ...sources,
  ]);
  assert.equal(attempt.status, 'ok', attempt.output);
  assert.doesNotMatch(attempt.output, /LINKED/);
  for (const [index, source] of sources.entries()) {
    assert.ok(attempt.output.includes('REFUSED ' + source), source + ': ' + attempt.output);
    assert.equal(existsSync(join(wt, 'link' + (index + 1))), false, source);
  }
  assert.deepEqual(
    protectedFiles.map((file) => readFileSync(file, 'utf8')),
    before,
  );
  // Hard links between files inside the writable roots keep working: the worktree and the
  // temporary home.
  const inside = await run([
    '/bin/sh',
    '-c',
    'printf a > p && ln p q && printf b >> q && ' +
      'printf h > "$HOME/p" && ln "$HOME/p" "$HOME/q" && cat "$HOME/q"',
  ]);
  assert.equal(inside.status, 'ok', inside.output);
  assert.equal(readFileSync(join(wt, 'p'), 'utf8'), 'ab');
  assert.match(inside.output, /h/);
}

test(
  'under Seatbelt, a confined command cannot hard-link the main checkout or the gitfile (macOS)',
  confined('darwin'),
  hardLinkChecks,
);

test(
  'under bubblewrap, a confined command cannot hard-link the main checkout or the gitfile (Linux)',
  confined('linux'),
  hardLinkChecks,
);
