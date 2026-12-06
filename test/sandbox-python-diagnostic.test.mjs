// Step 5.1 CI regression: confined Python had never run on macOS CI before PR #7. There the
// Python launcher's realpath() of its own bin directory failed, because Seatbelt denied
// metadata reads of the hidden home and the directories between it and the re-exposed
// toolcache (ADR 0034, 2026-12-06 amendment). This test runs the same Python commands through
// the real sandbox, as the harness does, and prints each result with the spec; the Seatbelt
// profile is printed only on failure. It prints PATH and tool paths, and only the NAMES of the
// confined process's environment variables, never their values.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { runProcess } from '../dist/runner/tools/run.js';
import { detectSandbox, sandboxSpec } from '../dist/sandbox/index.js';
import { seatbeltProfile } from '../dist/sandbox/macos-seatbelt.js';

const LIMIT = 4096;
const bound = (text) =>
  text.length > LIMIT
    ? text.slice(0, LIMIT) + '\n[truncated ' + (text.length - LIMIT) + ' characters]'
    : text;

function whichPython() {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    const candidate = join(entry, 'python');
    try {
      if (statSync(candidate).isFile()) return { entry, candidate };
    } catch {
      // Not on this PATH entry.
    }
  }
  return null;
}

const inside = (parent, path) => path === parent || path.startsWith(parent + '/');

// The genuinely hidden directories above the exposed paths under a hidden root: each hidden root
// and the directories between it and each exposed path, leaving out any directory that is equal
// to, or inside, an exposed read-only or writable path (those are readable in full).
function hiddenOnlyAncestors(spec, exposed) {
  const open = [...spec.readOnly, ...spec.writable];
  const found = new Set();
  for (const path of exposed) {
    const root = spec.hidden.find((h) => path !== h && inside(h, path));
    if (!root) continue;
    const parts = path.slice(root.length + 1).split('/');
    found.add(root);
    for (let depth = 1; depth < parts.length; depth++)
      found.add(root + '/' + parts.slice(0, depth).join('/'));
  }
  return [...found].filter((dir) => !open.some((path) => inside(path, dir))).sort();
}

test('hidden ancestors leave out directories that are themselves exposed', () => {
  const outer = '/Users/u/tc/node/24/arm64';
  const inner = outer + '/lib/node_modules/npm/bin';
  const spec = {
    cwd: '/Users/u/w',
    writable: ['/Users/u/w'],
    hidden: ['/Users/u'],
    readOnly: [outer, inner],
  };
  const ancestors = hiddenOnlyAncestors(spec, spec.readOnly);
  assert.deepEqual(ancestors, [
    '/Users/u',
    '/Users/u/tc',
    '/Users/u/tc/node',
    '/Users/u/tc/node/24',
  ]);
  // Neither the outer exposed path nor anything between it and the inner one counts as hidden.
  for (const dir of ancestors) assert.ok(!inside(outer, dir), dir);
  // A writable path under the hidden root is left out in the same way.
  assert.deepEqual(hiddenOnlyAncestors({ ...spec, writable: ['/Users/u/tc'] }, spec.readOnly), [
    '/Users/u',
  ]);
});

test('confined Python and pytest run inside the real sandbox (CI diagnostic)', async (t) => {
  const probe = spawnSync('python', ['-I', '-c', 'import pytest'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  if (
    probe.error?.code === 'ENOENT' ||
    // An uninstalled Windows Python execution alias reports EACCES.
    (process.platform === 'win32' && probe.error?.code === 'EACCES') ||
    /No module named ['"]?pytest/.test(probe.stderr ?? '')
  ) {
    assert.notEqual(
      process.env.TUIG_REQUIRE_PYTEST,
      '1',
      'TUIG_REQUIRE_PYTEST=1 requires real python/pytest',
    );
    t.skip('python/pytest absent; set TUIG_REQUIRE_PYTEST=1 to require them');
    return;
  }
  assert.equal(probe.status, 0, probe.stderr);
  const sandbox = process.platform === 'win32' ? null : detectSandbox();
  if (!sandbox) {
    assert.notEqual(
      process.env.TUIG_REQUIRE_SANDBOX,
      '1',
      'TUIG_REQUIRE_SANDBOX=1 but no sandbox works here',
    );
    t.skip('no working sandbox; set TUIG_REQUIRE_SANDBOX=1 to require one');
    return;
  }
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-python-diagnostic-')));
  const reports = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-python-diagnostic-report-')));
  // runProcess makes its own fresh temporary home; this stand-in mirrors it for the printed spec.
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-home-')));
  t.after(() => {
    for (const path of [workspace, reports, home]) rmSync(path, { recursive: true, force: true });
  });
  writeFileSync(join(workspace, 'test_trivial.py'), 'def test_ok():\n    assert True\n');
  const reportPath = join(reports, 'r.xml');

  const lines = [];
  const note = (text) => {
    lines.push(text);
    t.diagnostic(text);
  };
  note('platform: ' + process.platform + ' ' + process.arch + '; sandbox: ' + sandbox.kind);
  note('PATH: ' + (process.env.PATH ?? ''));
  const found = whichPython();
  const resolved = found ? realpathSync(found.candidate) : null;
  note(
    found
      ? 'which python: ' + found.candidate + ' (PATH entry ' + found.entry + ')'
      : 'which python: not found on absolute PATH entries',
  );
  note('realpath python: ' + (resolved ?? '(none)'));
  const spec = sandboxSpec({ cwd: workspace, writable: [workspace, home, reports] });
  note('spec.readOnly: ' + JSON.stringify(spec.readOnly));
  note('spec.hidden: ' + JSON.stringify(spec.hidden));
  note('spec.writable: ' + JSON.stringify(spec.writable));
  note('spec.ignoredPathEntries: ' + spec.ignoredPathEntries);
  if (resolved) {
    const hiddenBy = spec.hidden.filter((path) => inside(path, resolved));
    const exposedBy = [...spec.readOnly, ...spec.writable].filter((path) => inside(path, resolved));
    note(
      'realpath python is under hidden ' +
        JSON.stringify(hiddenBy) +
        ' and exposed by ' +
        JSON.stringify(exposedBy),
    );
  }
  // Printed only on failure: the profile is long.
  const profileText =
    process.platform === 'darwin' ? '\nSeatbelt profile:\n' + seatbeltProfile(spec) : '';

  const options = { sandbox, additionalWritablePaths: [reports] };
  const commands = [
    [
      'python',
      '-I',
      '-c',
      'import sys; print(sys.executable, sys.prefix, sys.base_prefix, sys.path)',
    ],
    ['python', '-I', '-c', 'import pytest; print(pytest.__file__)'],
    ['python', '-I', '-m', 'pytest', '--version'],
    [
      'python',
      '-I',
      '-m',
      'pytest',
      '-p',
      'no:cacheprovider',
      '--junitxml=' + reportPath,
      'test_trivial.py',
    ],
  ];
  const failures = [];
  for (const argv of commands) {
    const result = await runProcess(workspace, argv, '.', 60000, options);
    const text =
      'confined ' +
      JSON.stringify(argv) +
      '\n  status: ' +
      result.status +
      '; exit code: ' +
      result.exitCode +
      (result.overflow ? '; output overflow' : '') +
      '\n  stdout:\n' +
      bound(result.stdout) +
      // runProcess keeps stderr only interleaved with stdout, in `output`.
      '\n  stdout+stderr (interleaved):\n' +
      bound(result.output);
    note(text);
    if (result.status !== 'ok' || result.exitCode !== 0) failures.push(text);
  }
  note('JUnit report written: ' + existsSync(reportPath));
  // Names only: values are dropped here, before anything is printed.
  const env = await runProcess(workspace, ['/usr/bin/env'], '.', 60000, options);
  const names = env.stdout
    .split('\n')
    .map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1])
    .filter((name) => name !== undefined)
    .sort();
  note(
    'confined environment variable names (status ' +
      env.status +
      ', exit code ' +
      env.exitCode +
      '): ' +
      JSON.stringify(names),
  );

  const report = lines.join('\n') + profileText;
  assert.deepEqual(failures, [], 'confined Python commands failed:\n' + report);
  assert.ok(existsSync(reportPath), 'pytest wrote no JUnit report:\n' + report);
});

test('the Seatbelt profile re-opens only metadata of the hidden directories above an exposed path', () => {
  const profile = seatbeltProfile({
    cwd: '/w',
    writable: ['/w'],
    hidden: ['/Users/u'],
    readOnly: ['/Users/u/tc/py/arm64'],
  });
  const lines = profile.trim().split('\n');
  const metadata =
    '(allow file-read-metadata (literal "/Users/u") (literal "/Users/u/tc") (literal "/Users/u/tc/py"))';
  const deny = lines.indexOf('(deny file-read* (subpath "/Users/u"))');
  const allow = lines.indexOf('(allow file-read* (subpath "/Users/u/tc/py/arm64") (subpath "/w"))');
  assert.notEqual(deny, -1, profile);
  assert.ok(deny < allow, profile);
  // Later rules win in SBPL: the metadata allowance follows the hidden deny.
  assert.ok(lines.indexOf(metadata) > deny, profile);
  // Contents and listings stay denied: no data allowance, and no allow of an ancestor's subpath.
  assert.doesNotMatch(profile, /file-read-data/);
  for (const line of lines.filter((l) => l.startsWith('(allow ')))
    for (const ancestor of ['/Users/u', '/Users/u/tc', '/Users/u/tc/py'])
      assert.ok(!line.includes('(subpath "' + ancestor + '")'), line);
  assert.equal(lines.filter((line) => line.includes('file-read-metadata')).length, 1, profile);

  // Deduplicated and sorted; writable paths count; exposed paths outside every hidden root, and
  // a hidden root exposed in full, add nothing.
  const many = seatbeltProfile({
    cwd: '/Users/runner/w',
    writable: ['/Users/runner/w', '/private/tmp/h'],
    hidden: ['/Users/runner', '/Volumes'],
    readOnly: [
      '/Users/runner/hostedtoolcache/Python/3.12.10/arm64',
      '/Users/runner/hostedtoolcache/node/24.0.0/arm64',
      '/opt/homebrew',
      '/Volumes',
    ],
  });
  assert.ok(
    many
      .split('\n')
      .includes(
        '(allow file-read-metadata (literal "/Users/runner") (literal "/Users/runner/hostedtoolcache")' +
          ' (literal "/Users/runner/hostedtoolcache/Python") (literal "/Users/runner/hostedtoolcache/Python/3.12.10")' +
          ' (literal "/Users/runner/hostedtoolcache/node") (literal "/Users/runner/hostedtoolcache/node/24.0.0"))',
      ),
    many,
  );
  // Without exposed paths under a hidden root there is no metadata rule at all.
  assert.doesNotMatch(
    seatbeltProfile({ cwd: '/w', writable: ['/w'], hidden: ['/Users/u'], readOnly: ['/opt/x'] }),
    /file-read-metadata/,
  );
  assert.doesNotMatch(
    seatbeltProfile({ cwd: '/w', writable: ['/w'], hidden: [], readOnly: [] }),
    /file-read-metadata/,
  );
});

test(
  'Seatbelt still hides the home: listings and file contents are denied, realpath of an exposed tool works',
  {
    skip: process.platform !== 'darwin',
    timeout: 60000,
  },
  async (t) => {
    const sandbox = detectSandbox();
    if (!sandbox) {
      assert.notEqual(
        process.env.TUIG_REQUIRE_SANDBOX,
        '1',
        'TUIG_REQUIRE_SANDBOX=1 but no sandbox works here',
      );
      t.skip('no working sandbox; set TUIG_REQUIRE_SANDBOX=1 to require one');
      return;
    }
    const home = realpathSync(homedir());
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-hidden-home-')));
    // A canary directly under the real home, with known content, removed afterwards. The content
    // never appears in the file name, which `cat` echoes in its error when the read is denied.
    const canary = join(home, '.tuig-hidden-canary-' + process.pid + '-' + Date.now());
    const secret = 'tuig-canary-content-' + randomUUID();
    writeFileSync(canary, secret);
    t.after(() => {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(canary, { force: true });
    });
    const spec = sandboxSpec({ cwd: workspace, writable: [workspace] });
    assert.ok(spec.hidden.includes(home), JSON.stringify(spec.hidden));
    const exposed = spec.readOnly.filter((path) => spec.hidden.some((h) => inside(h, path)));
    const ancestors = new Set([home, ...hiddenOnlyAncestors(spec, exposed)]);
    t.diagnostic('exposed under hidden roots: ' + JSON.stringify(exposed));
    t.diagnostic('ancestors with metadata only: ' + JSON.stringify([...ancestors]));
    const run = (argv) => runProcess(workspace, argv, '.', 30000, { sandbox });
    const failure = (what, result) =>
      what + ': status ' + result.status + ', exit ' + result.exitCode + '\n' + result.output;

    // Controls: unconfined, the listing and the read succeed.
    assert.equal(spawnSync('/bin/ls', [home]).status, 0);
    assert.equal(spawnSync('/bin/cat', [canary], { encoding: 'utf8' }).stdout, secret);

    for (const directory of ancestors) {
      const listed = await run(['/bin/ls', '-a', directory]);
      assert.notEqual(listed.exitCode, 0, failure('ls ' + directory, listed));
    }
    const read = await run(['/bin/cat', canary]);
    assert.notEqual(read.exitCode, 0, failure('cat canary', read));
    assert.ok(!read.output.includes(secret), 'confined cat printed the canary content');

    for (const path of exposed) {
      const resolved = await run([
        process.execPath,
        '-e',
        'process.stdout.write(require("fs").realpathSync.native(process.argv[1]))',
        path,
      ]);
      assert.equal(resolved.exitCode, 0, failure('realpath ' + path, resolved));
      assert.equal(resolved.stdout, path, failure('realpath ' + path, resolved));
      const listed = await run(['/bin/ls', path]);
      assert.equal(listed.exitCode, 0, failure('ls ' + path, listed));
    }
  },
);
