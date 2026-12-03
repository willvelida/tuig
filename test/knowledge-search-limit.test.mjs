// Review fix for Step 4.6: the sandboxed search_knowledge path enforces the 16 MiB output cap
// while ripgrep runs, through runProcess's optional collection limit.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOWLEDGE_LIMITS, searchKnowledge } from '../dist/runner/tools/knowledge.js';
import { runProcess } from '../dist/runner/tools/run.js';

test('runProcess stops a process whose combined output passes a given limit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tuig-run-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Writes far past the limit, then stays alive; only the limit can end it early.
  const flood = (stream) =>
    `const c='x'.repeat(65536);for(let i=0;i<64;i++)process.${stream}.write(c);setTimeout(()=>{},20000);`;
  for (const stream of ['stdout', 'stderr']) {
    const started = Date.now();
    const result = await runProcess(
      root,
      [process.execPath, '-e', flood(stream)],
      '.',
      15000,
      { graceMs: 300 },
      4096,
    );
    assert.equal(result.overflow, true, stream);
    assert.equal(result.status, 'nonzero_exit', stream);
    assert.ok(Date.now() - started < 10000, stream + ' was not stopped early');
    assert.ok(Buffer.byteLength(result.stdout) <= 4096, stream);
    assert.match(result.output, /Process output exceeded 4096 bytes and was stopped\./);
  }
  // Without a limit argument the default (64 MiB) applies and small output is untouched.
  const ok = await runProcess(root, [process.execPath, '-e', 'console.log("hi")'], '.', 15000);
  assert.equal(ok.status, 'ok');
  assert.equal('overflow' in ok, false);
  assert.equal(ok.stdout.trim(), 'hi');
});

test('sandboxed search_knowledge passes the 16 MiB limit and maps an overflow to output_too_large', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'tuig-knowledge-limit-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(workspace, 'docs', 'knowledge'), { recursive: true });
  const limits = [];
  const run = async (root, argv, cwd, timeoutMs, options, maxOutput) => {
    limits.push(maxOutput);
    return {
      status: 'nonzero_exit',
      exitCode: null,
      stdout: '',
      output: '\nProcess output exceeded ' + maxOutput + ' bytes and was stopped.',
      overflow: true,
    };
  };
  await assert.rejects(
    searchKnowledge(workspace, 'cache', false, {
      sandbox: { kind: 'bwrap', executable: 'must-never-execute' },
      run,
    }),
    (e) =>
      e.error === 'output_too_large' &&
      e.status === 'nonzero_exit' &&
      e.nextAction === 'Call search_knowledge again with a more specific query.',
  );
  assert.deepEqual(limits, [KNOWLEDGE_LIMITS.outputBytes]);
  assert.equal(KNOWLEDGE_LIMITS.outputBytes, 16 * 1024 * 1024);
});
