// Review fix for Step 4.6: knowledge_propose never leaves a partial item behind while claiming
// nothing changed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEMPLATES } from '../dist/engine/templates.js';
import { createRecord, readRun } from '../dist/engine/record.js';
import { proposeKnowledge } from '../dist/runner/tools/knowledge.js';

const ARGS = {
  id: 'cache-dir',
  body: 'The cache lives in .cache.',
  source: 'README.md:3',
  confidence: 'medium',
};

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tuig-knowledge-write-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const dir = join(workspace, 'docs', 'knowledge');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), TEMPLATES['docs/knowledge/README.md']);
  const store = createRecord(root, 'run-kb-write', { env: {} });
  let n = 0;
  const propose = (fs, args = ARGS) =>
    proposeKnowledge(
      { id: 'w' + n++, arguments: args },
      { root: workspace, store, ...(fs ? { fs } : {}) },
    );
  return { root, workspace, store, propose, file: join(dir, ARGS.id + '.md') };
}

const errno = (code) => Object.assign(new Error(code + ': injected'), { code });
const reply = (result) => JSON.parse(result.output);
const proposals = (f) => readRun(f.store).events.filter((e) => e.type === 'knowledge_proposed');

test('knowledge_propose removes the created file when the write fails after creation', (t) => {
  const f = setup(t);
  let createdBeforeFailure = false;
  const result = f.propose({
    writeFileSync: (fd) => {
      // The exclusive create succeeded and left a file; then the write fails part way.
      createdBeforeFailure = existsSync(f.file);
      writeFileSync(fd, '---\nid: cache-d');
      throw errno('ENOSPC');
    },
  });
  assert.equal(createdBeforeFailure, true);
  assert.equal(result.status, 'policy_denied');
  const body = reply(result);
  assert.equal(body.error, 'knowledge_write_failed');
  assert.match(body.message, /partial file was removed/);
  assert.match(body.message, /nothing was changed/);
  assert.match(body.next_action, /\S/);
  assert.equal(existsSync(f.file), false);
  assert.deepEqual(proposals(f), []);
  // No orphan blocks the id: the same proposal now succeeds.
  const again = f.propose();
  assert.equal(again.status, 'ok', again.output);
  assert.match(readFileSync(f.file, 'utf8'), /^---\nid: cache-dir\nstatus: proposed\n/);
});

test('knowledge_propose also removes the file when closing it fails', (t) => {
  const f = setup(t);
  const result = f.propose({
    closeSync: () => {
      throw errno('EIO');
    },
  });
  assert.equal(reply(result).error, 'knowledge_write_failed');
  assert.equal(existsSync(f.file), false);
});

test('knowledge_propose reports knowledge_write_incomplete when the partial file cannot be removed', (t) => {
  const f = setup(t);
  const cases = [
    // Removal throws.
    {
      rmSync: () => {
        throw errno('EPERM');
      },
    },
    // Removal returns but the file is still there: never trust it without checking.
    { rmSync: () => {} },
  ];
  for (const removal of cases) {
    const result = f.propose({
      writeFileSync: () => {
        throw errno('EIO');
      },
      ...removal,
    });
    assert.equal(result.status, 'policy_denied');
    const body = reply(result);
    assert.equal(body.error, 'knowledge_write_incomplete');
    assert.doesNotMatch(body.message, /nothing was changed/);
    assert.match(body.message, /docs\/knowledge\/cache-dir\.md could not be removed/);
    assert.match(body.next_action, /delete docs\/knowledge\/cache-dir\.md/);
    assert.equal(existsSync(f.file), true);
    assert.deepEqual(proposals(f), []);
    rmSync(f.file);
  }
});

test('knowledge_propose maps EEXIST from the exclusive create to item_exists and removes nothing', (t) => {
  const f = setup(t);
  const removed = [];
  const result = f.propose({
    openSync: () => {
      throw errno('EEXIST');
    },
    rmSync: (path) => removed.push(path),
  });
  const body = reply(result);
  assert.equal(body.error, 'item_exists');
  assert.match(body.message, /never overwritten/);
  assert.deepEqual(removed, []);
});
