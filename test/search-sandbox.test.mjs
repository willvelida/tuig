// Step 5.1 (ADR 0061): the agent search tool runs ripgrep under the run sandbox (ADR 0034), like
// search_knowledge (ADR 0056), so a search cannot read outside the workspace or reach the network.
// Tests that need a real sandbox follow the usual convention: they skip where none works unless
// TUIG_REQUIRE_SANDBOX=1 (CI and WSL), which turns a missing sandbox into a failure.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createRecord, readRun } from '../dist/engine/record.js';
import { executeTool } from '../dist/runner/tools/index.js';
import { SEARCH_LIMITS, searchArgv, searchTool } from '../dist/runner/tools/search.js';
import { detectSandbox } from '../dist/sandbox/index.js';

const hasRg = spawnSync('rg', ['--version'], { encoding: 'utf8' }).status === 0;
const sandbox = detectSandbox();
const needsSandbox = {
  skip:
    process.platform === 'win32' ||
    (!sandbox && process.env.TUIG_REQUIRE_SANDBOX !== '1') ||
    (sandbox && !hasRg),
  timeout: 30000,
};
const SECRET = 'tuig-outside-secret-5f1c';

/** A workspace, a host-only directory outside it holding a secret, and a run record. */
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-search-sandbox-')));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-search-outside-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'a.txt'), 'inside match\n');
  writeFileSync(join(outside, 'secret.txt'), SECRET + '\n');
  const store = createRecord(root, 'run-search', { env: {} });
  let n = 0;
  const call = (args, extra = {}) =>
    executeTool(
      { id: 's' + n++, name: 'search', arguments: args },
      { root: workspace, store, hiddenReadPaths: [outside], ...extra },
    );
  return { root, workspace, outside, store, call };
}

/** Runs body with process.env changed, restoring every name afterwards. */
async function withEnv(t, values, body) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  Object.assign(process.env, values);
  return body();
}

test('search: with a sandbox, searchTool passes the fixed argv and limits to the sandbox runner', async (t) => {
  const f = fixture(t);
  const fake = { kind: 'bwrap', executable: 'must-never-execute' };
  const controller = new AbortController();
  const calls = [];
  const stub =
    (value = {}) =>
    async (root, argv, cwd, timeoutMs, options, maxOutput) => {
      calls.push({ root, argv, cwd, timeoutMs, options, maxOutput });
      return {
        status: 'ok',
        exitCode: 0,
        stdout: 'a.txt:1:hit\n',
        output: 'a.txt:1:hit\n',
        ...value,
      };
    };
  const out = await searchTool(f.workspace, '.', '-e', {
    sandbox: fake,
    hiddenReadPaths: [f.outside],
    signal: controller.signal,
    run: stub(),
  });
  assert.equal(out, 'a.txt:1:hit\n');
  const [call] = calls;
  assert.equal(call.root, f.workspace);
  assert.deepEqual(call.argv, searchArgv('-e'));
  assert.deepEqual(call.argv.slice(-3), ['--', '-e', '.']);
  assert.equal(call.cwd, '.');
  assert.equal(call.timeoutMs, SEARCH_LIMITS.timeoutMs);
  assert.equal(call.maxOutput, SEARCH_LIMITS.outputBytes);
  // No agent-controlled environment or extra writable paths reach the confined ripgrep.
  assert.deepEqual(Object.keys(call.options).sort(), ['hiddenReadPaths', 'sandbox', 'signal']);
  assert.equal(call.options.sandbox, fake);
  // Exit 1 with no stderr is "no matches"; a sandbox that cannot start rg also exits 1.
  const empty = { status: 'nonzero_exit', exitCode: 1, stdout: '', output: '' };
  assert.equal(await searchTool(f.workspace, '.', 'x', { sandbox: fake, run: stub(empty) }), '');
  for (const value of [
    { ...empty, output: 'bwrap: execvp rg: No such file or directory\n' },
    { status: 'nonzero_exit', exitCode: 2, stdout: '', output: 'rg: regex parse error' },
    { status: 'timeout', exitCode: null, stdout: '', output: '' },
    { status: 'nonzero_exit', exitCode: null, stdout: '', output: '', overflow: true },
  ])
    await assert.rejects(
      searchTool(f.workspace, '.', 'x', { sandbox: fake, run: stub(value) }),
      /Search failed/,
    );
  await assert.rejects(
    searchTool(f.workspace, '.', 'x', {
      sandbox: fake,
      run: stub({ status: 'cancelled', exitCode: null, stdout: '', output: '' }),
    }),
    /cancelled/,
  );
  // The workspace check runs before the sandbox is used.
  const before = calls.length;
  await assert.rejects(searchTool(f.workspace, '..', 'x', { sandbox: fake, run: stub() }));
  assert.equal(calls.length, before);
});

test(
  'search: a stand-in rg that reads outside the workspace is confined by the sandbox',
  needsSandbox,
  async (t) => {
    if (!sandbox) assert.fail('TUIG_REQUIRE_SANDBOX=1 but no sandbox works here');
    const f = fixture(t);
    // The stand-in models any ripgrep behaviour (a bug, a config file, a preprocessor) that opens
    // a path outside the workspace. Its directory is inside the workspace, which the sandbox binds,
    // so the same program runs in both cases. (The network is not probed: tests stay offline.)
    const bin = join(f.workspace, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'rg'),
      '#!/bin/sh\ncat ' + JSON.stringify(join(f.outside, 'secret.txt')) + ' 2>/dev/null\nexit 0\n',
    );
    chmodSync(join(bin, 'rg'), 0o755);
    await withEnv(t, { PATH: bin + delimiter + process.env.PATH }, async () => {
      const direct = await f.call({ path: '.', pattern: 'x' });
      assert.equal(direct.status, 'ok', direct.output);
      // Control: unconfined, the same program reads the secret.
      assert.match(direct.output, new RegExp(SECRET));
      const confined = await f.call({ path: '.', pattern: 'x' }, { sandbox });
      assert.equal(confined.status, 'ok', confined.output);
      assert.doesNotMatch(confined.output, new RegExp(SECRET));
    });
  },
);

test(
  'search: ripgrep following a symlink out of the workspace is confined by the sandbox',
  needsSandbox,
  async (t) => {
    if (!sandbox) assert.fail('TUIG_REQUIRE_SANDBOX=1 but no sandbox works here');
    const f = fixture(t);
    // A user ripgrep config with --follow makes the unconfined ripgrep follow a workspace symlink
    // to a file outside the workspace.
    const config = join(f.root, 'ripgreprc');
    writeFileSync(config, '--follow\n');
    symlinkSync(join(f.outside, 'secret.txt'), join(f.workspace, 'leak.txt'));
    await withEnv(t, { RIPGREP_CONFIG_PATH: config }, async () => {
      const direct = await f.call({ path: '.', pattern: SECRET });
      assert.equal(direct.status, 'ok', direct.output);
      assert.match(direct.output, /leak\.txt:1:tuig-outside-secret/);
      const confined = await f.call({ path: '.', pattern: SECRET }, { sandbox });
      assert.equal(confined.status, 'ok', confined.output);
      assert.doesNotMatch(confined.output, new RegExp(SECRET));
      // Ordinary matches inside the workspace still work under the sandbox.
      const inside = await f.call({ path: '.', pattern: 'inside match' }, { sandbox });
      assert.equal(inside.status, 'ok', inside.output);
      assert.match(inside.output, /a\.txt:1:inside match/);
      const none = await f.call({ path: '.', pattern: 'zzz-absent-zzz' }, { sandbox });
      assert.equal(none.status, 'ok', none.output);
    });
  },
);

test(
  'search: executeTool runs the fixed ripgrep argv through the run sandbox (fake bwrap)',
  { skip: process.platform !== 'linux' || !hasRg, timeout: 30000 },
  async (t) => {
    const f = fixture(t);
    const record = join(f.root, 'bwrap-argv');
    const wrapper = join(f.root, 'fake-bwrap');
    // Records its argv, then runs the confined command in --chdir, like bwrap would.
    writeFileSync(
      wrapper,
      '#!/bin/sh\nprintf "%s\\n" "$@" > ' +
        JSON.stringify(record) +
        '\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do\n  if [ "$1" = "--chdir" ]; then cd "$2" || exit 9; fi\n  shift\ndone\nshift\nexec "$@"\n',
    );
    chmodSync(wrapper, 0o755);
    mkdirSync(join(f.workspace, 'sub'));
    writeFileSync(join(f.workspace, 'sub', 'b.txt'), 'inside match\n');
    const result = await f.call(
      { path: 'sub', pattern: 'inside match' },
      { sandbox: { kind: 'bwrap', executable: wrapper } },
    );
    assert.equal(result.status, 'ok', result.output);
    assert.match(result.output, /b\.txt:1:inside match/);
    const argv = readFileSync(record, 'utf8').trimEnd().split('\n');
    assert.ok(argv.includes('--unshare-all'), argv.join(' '));
    const rg = argv.slice(argv.indexOf('--') + 1);
    assert.equal(rg[0], 'rg');
    assert.deepEqual(rg.slice(-3), ['--', 'inside match', '.']);
    const tmpfs = argv.flatMap((arg, i) => (arg === '--tmpfs' ? [argv[i + 1]] : []));
    assert.ok(tmpfs.includes(f.outside), tmpfs.join(' '));
    assert.equal(argv[argv.indexOf('--chdir') + 1], join(f.workspace, 'sub'));
    // A path outside the workspace is refused before anything runs.
    const escape = await f.call(
      { path: '..', pattern: 'x' },
      { sandbox: { kind: 'bwrap', executable: wrapper } },
    );
    assert.equal(escape.status, 'policy_denied');
    assert.equal(readRun(f.store).events.filter((e) => e.type === 'tool_call').length, 2);
  },
);
