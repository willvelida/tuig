// Step 5.1: Windows reports a file that another process briefly holds (a concurrent reader, the
// indexer or antivirus) as EPERM, EACCES or EBUSY. The receipt lock and the atomic replacements
// of receipts and contract files treat that as transient (ADR 0062). Elsewhere those codes are
// real errors and are never retried. The multi-process lock and human-verb tests in
// test/human-verbs.test.mjs and test/human-verbs-commit.test.mjs exercise the real paths.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryWindowsBusy, windowsBusy } from '../dist/engine/receipts.js';

const fail = (code) => Object.assign(new Error(code), { code });

test('windowsBusy: only EPERM, EACCES and EBUSY, and only on Windows', () => {
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    assert.equal(windowsBusy(fail(code), 'win32'), true, code);
    assert.equal(windowsBusy(fail(code), 'linux'), false, code);
    assert.equal(windowsBusy(fail(code), 'darwin'), false, code);
  }
  for (const value of [fail('ENOENT'), fail('EEXIST'), new Error('x'), undefined, 'EPERM'])
    assert.equal(windowsBusy(value, 'win32'), false, String(value));
});

test('retryWindowsBusy: retries a busy Windows file, then succeeds or gives up', () => {
  let calls = 0;
  const flaky = () => {
    if (++calls < 4) throw fail('EPERM');
    return 'done';
  };
  assert.equal(retryWindowsBusy(flaky, 2000, 'win32'), 'done');
  assert.equal(calls, 4);
  // Not Windows, or not a busy code: thrown at once.
  calls = 0;
  assert.throws(() => retryWindowsBusy(flaky, 2000, 'linux'), { code: 'EPERM' });
  assert.equal(calls, 1);
  calls = 0;
  assert.throws(
    () =>
      retryWindowsBusy(
        () => {
          calls++;
          throw fail('ENOENT');
        },
        2000,
        'win32',
      ),
    { code: 'ENOENT' },
  );
  assert.equal(calls, 1);
  // Always busy: gives up after the limit with the last error.
  const started = Date.now();
  assert.throws(
    () =>
      retryWindowsBusy(
        () => {
          throw fail('EBUSY');
        },
        150,
        'win32',
      ),
    { code: 'EBUSY' },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 140 && elapsed < 2000, String(elapsed));
});
