// Step 5.1 CI diagnostic: confined Python had never run on macOS CI before PR #7, and the
// oracle and visible-check failures there carry no Python stderr. This test runs the same
// Python commands through the real sandbox, as the harness does, and prints each result with
// the spec and (on macOS) the Seatbelt profile. It prints PATH, tool paths and the profile, and
// only the NAMES of the confined process's environment variables, never their values.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  if (process.platform === 'darwin') note('Seatbelt profile:\n' + seatbeltProfile(spec));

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

  const report = lines.join('\n');
  assert.deepEqual(failures, [], 'confined Python commands failed:\n' + report);
  assert.ok(existsSync(reportPath), 'pytest wrote no JUnit report:\n' + report);
});
