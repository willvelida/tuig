// Mutation probes operate only on generated dist output and always restore it.
// Run after npm run build, without another build/test process running concurrently.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const pytest = spawnSync('python', ['-I', '-c', 'import pytest'], {
  encoding: 'utf8',
  timeout: 10000,
});
const pytestAvailable = !pytest.error && pytest.status === 0;
if (!pytestAvailable) {
  console.error('NOT RUN: native oracle snapshot import mutation requires real Python/pytest.');
  if (process.env.TUIG_REQUIRE_PYTEST === '1')
    throw Error('TUIG_REQUIRE_PYTEST=1 requires real Python/pytest for mutation verification.');
}

const probes = [
  ...(pytestAvailable
    ? [
        {
          name: 'native oracle snapshot import root',
          file: 'dist/engine/oracle.js',
          from: "'pythonpath=' + directory,",
          to: "'pythonpath=.',",
          test: '^native confined oracle imports each Stage 1 reference',
          testFile: 'test/oracle-native-fixtures.test.mjs',
          requirePytest: true,
        },
      ]
    : []),
  {
    name: 'resume original ignored-file attribution',
    file: 'dist/cli/commands/run.js',
    from: 'const protectionBaseline = savedProtection ?? protectionState(workspace, testPatterns);',
    to: 'const protectionBaseline = protectionState(workspace, testPatterns);',
    test: '^resume review: original baseline still denies',
    testFile: 'test/setup-review.test.mjs',
  },
  {
    name: 'resume Git identity before restoration',
    file: 'dist/cli/commands/run.js',
    from: 'verifyWorkspace(workspace, savedIdentity);',
    to: '// Mutation: resume verification removed.',
    test: '^resume review: pinned Git directory',
    testFile: 'test/setup-review.test.mjs',
  },
  {
    name: 'missing resume baseline refusal',
    file: 'dist/engine/protected-tests.js',
    from: 'export function restoreProtectionState(value) {',
    to: "export function restoreProtectionState(value) { return { exclude: 'missing', excludeHash: 'missing', ignored: {} };",
    test: '^resume review: (missing|pre-hardening) baseline',
    testFile: 'test/setup-review.test.mjs',
  },
  {
    name: 'final diff gate',
    file: 'dist/engine/protected-tests.js',
    from: 'paths = changedTests(workspace, patterns, baseline);',
    to: 'paths = [];',
    test: 'final diff gate checks',
  },
  {
    name: 'ignored protected additions',
    file: 'dist/engine/protected-tests.js',
    from: 'const protectedIgnored = ignoredPaths.filter((p) => isProtectedTest(p, patterns));',
    to: 'const protectedIgnored = [];',
    test: 'review: ignored protected additions',
    testFile: 'test/oracle-review.test.mjs',
  },
  {
    name: 'verdict write refusal',
    file: 'dist/runner/tools/index.js',
    from: 'tests-hidden|summary\\.json',
    to: 'tests-hidden',
    test: 'protected test edits need human approval',
  },
  ...(process.platform === 'win32'
    ? []
    : [
        {
          name: 'oracle skip refusal',
          file: 'dist/engine/oracle.js',
          from: 'passed = oracleReportPassed(report);',
          to: 'passed = true;',
          test: 'review fake Python oracle: skipped-only',
          testFile: 'test/oracle-review.test.mjs',
        },
        {
          name: 'oracle final hash recheck',
          file: 'dist/engine/oracle.js',
          from: "if (createHash('sha256').update(readFileSync(hidden)).digest('hex') !== oracle.sha256)",
          to: 'if (false)',
          test: 'round2 fake Python: final pinned hash',
          testFile: 'test/oracle-final-review.test.mjs',
        },
        ...['-I', '--noconftest', 'xfail_strict=true'].map((flag) => ({
          name: 'oracle required flag ' + flag,
          file: 'dist/engine/oracle.js',
          from: "'" + flag + "',",
          to: '',
          test: 'round2 fake Python: flags and excluded caches',
          testFile: 'test/oracle-final-review.test.mjs',
        })),
        {
          name: 'hidden oracle source masking',
          file: 'dist/runner/tools/run.js',
          from: 'spec.hidden.push(path);',
          to: '// Mutation: source masking removed.',
          test: 'agent subprocess cannot read a pinned oracle source',
        },
      ]),
];
for (const probe of probes) {
  const original = readFileSync(probe.file, 'utf8');
  assert.ok(original.includes(probe.from), 'mutation target missing: ' + probe.name);
  try {
    writeFileSync(probe.file, original.replace(probe.from, probe.to));
    const result = spawnSync(
      process.execPath,
      [
        '--test',
        '--test-name-pattern',
        probe.test,
        probe.testFile ?? 'test/protected-oracle.test.mjs',
      ],
      {
        encoding: 'utf8',
        timeout: 60000,
        env: {
          ...process.env,
          ...(probe.requirePytest ? { TUIG_REQUIRE_PYTEST: '1' } : {}),
          ...(process.platform === 'win32' ? {} : { TUIG_REQUIRE_SANDBOX: '1' }),
        },
      },
    );
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(
      result.status,
      0,
      'protection removed but test passed: ' + probe.name + '\n' + result.stdout,
    );
    assert.match(
      result.stdout + result.stderr,
      /AssertionError/,
      'probe must fail an assertion, not crash',
    );
    process.stdout.write(probe.name + ': regression test failed as required\n');
  } finally {
    writeFileSync(probe.file, original);
  }
}
