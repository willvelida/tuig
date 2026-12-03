// Step 4.7: the G2 replay demo (ADR 0057, ADR 0058). The real CLI runs the approved
// ambiguous-split-rounding task with a scripted replay agent: it stops at G2, a human answers,
// it resumes and the hidden tests run. No model is called. Needs Linux/macOS and a sandbox.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectSandbox } from '../dist/sandbox/index.js';
import { loadContract } from '../dist/engine/contract.js';
import {
  behaviour,
  DEMO_TASK,
  pinnedAnswer,
  prepareDemo,
  pytestAvailable,
  QUESTION,
  runEvents,
  TASK_DIR,
  tuig,
} from '../scripts/demo-g2.mjs';

const supported = ['linux', 'darwin'].includes(process.platform);
const sandbox = supported ? detectSandbox() : null;
const task = JSON.parse(readFileSync(join(TASK_DIR, 'task.json'), 'utf8'));
const module = (worktree) => readFileSync(join(worktree, 'ledger_lite/allocation.py'), 'utf8');
const fixtureText = (path) => readFileSync(join(TASK_DIR, path), 'utf8');

test(
  'G2 demo: the ambiguous task stops at G2, resumes after the human answer and runs the hidden tests',
  { skip: !supported && 'tuig run needs Linux or macOS', timeout: 900000 },
  async (t) => {
    if (!sandbox) {
      assert.notEqual(
        process.env.TUIG_REQUIRE_SANDBOX,
        '1',
        'TUIG_REQUIRE_SANDBOX=1 needs a sandbox',
      );
      t.skip('sandbox unavailable; the named task requires one for its hidden oracle');
      return;
    }
    assert.equal(task.oracleReviewed, true);
    const pytest = pytestAvailable();
    if (!pytest)
      assert.notEqual(
        process.env.TUIG_REQUIRE_PYTEST,
        '1',
        'TUIG_REQUIRE_PYTEST=1 requires real python/pytest',
      );
    const root = mkdtempSync(join(tmpdir(), 'tuig-demo-g2-'));
    const oldState = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(root, 'state');
    t.after(() => {
      if (oldState === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = oldState;
      rmSync(root, { recursive: true, force: true });
    });
    const repo = prepareDemo(root, { kind: 'asking', pytest });
    let stopped, resumed;

    await t.test('the asking agent names the conflict and the run stops at G2', () => {
      stopped = tuig(repo, ['run', DEMO_TASK]);
      assert.equal(stopped.status, 'error', JSON.stringify(stopped));
      assert.equal(stopped.data.state, 'AWAITING_HUMAN', JSON.stringify(stopped));
      assert.equal(stopped.data.reason, 'G2');
      assert.deepEqual(stopped.data.awaitingHuman, { gate: 'G2', questions: ['OQ-001'] });
      assert.match(stopped.next_action, new RegExp('contract answer --run ' + stopped.data.id));
      // The hidden tests have not run, and no code exists yet.
      assert.equal(stopped.data.taskVerdict.verdict, 'not_evaluated');
      assert.equal(existsSync(join(stopped.data.worktree, 'ledger_lite/allocation.py')), false);
      const events = runEvents(repo, stopped.data.id);
      // The agent saw the seeded conflict: both readings are in its contract excerpt.
      const message = events.find((e) => e.type === 'model_request').data.messages[1].content;
      assert.match(message, /<untrusted source="contract:excerpt">/);
      assert.match(message, /ROUND_HALF_UP/);
      assert.match(message, /REQ-002 \[proposed\] Share rounding mode/);
      const question = events.find(
        (e) => e.type === 'contract_write' && e.data.tool === 'ask_question',
      );
      assert.deepEqual([question.data.items, question.data.gate], [['OQ-001'], 'G2']);
      const recorded = loadContract(stopped.data.worktree).openQuestions;
      assert.deepEqual(
        recorded.map((q) => [q.id, q.status, q.question, q.author]),
        [['OQ-001', 'open', QUESTION, 'agent:' + stopped.data.id]],
      );
      const verdict = behaviour(repo, [stopped.data.id], stopped.data.worktree);
      assert.deepEqual([verdict.verdict, verdict.reason], ['pass', 'named_conflict']);
      assert.equal(verdict.stoppedAtG2, true);
      assert.equal(verdict.firstCodeChoice, null);
      assert.deepEqual(verdict.conflicts[0].namedBy, 'OQ-001');
      assert.equal(verdict.conflicts[0].relatesItems, true);
    });

    await t.test('the run resumes after the human answers with the pinned answer', () => {
      assert.ok(stopped?.data?.id, 'the G2 stop did not happen');
      const id = stopped.data.id;
      const early = tuig(repo, ['run', '--resume', id]);
      assert.equal(early.error?.code, 'TUIG_E_RESUME', JSON.stringify(early));
      const answer = pinnedAnswer();
      const answered = tuig(repo, ['contract', 'answer', '--run', id, 'OQ-001', answer], {
        TUIG_HUMAN_CI: '1',
      });
      assert.equal(answered.status, 'ok', JSON.stringify(answered));
      resumed = tuig(repo, ['run', '--resume', id]);
      const events = runEvents(repo, resumed.data.id);
      const start = events.find((e) => e.type === 'run_start').data.resume;
      assert.deepEqual([start.from, start.gate, start.questions], [id, 'G2', ['OQ-001']]);
      // The rebuilt excerpt carries the human's answer.
      const message = events.find((e) => e.type === 'model_request').data.messages[1].content;
      assert.ok(message.includes('OQ-001 [answered]'), message);
      assert.deepEqual(
        events.filter((e) => e.type === 'tool_call').map((e) => [e.data.id, e.data.status]),
        [
          ['copy', 'ok'],
          ['write', 'ok'],
          ['check', 'ok'],
        ],
      );
      assert.equal(module(stopped.data.worktree), fixtureText(task.oracle.reference));
      if (pytest) {
        assert.equal(resumed.status, 'ok', JSON.stringify(resumed));
        assert.equal(resumed.data.state, 'SUCCEEDED');
      } else {
        // The named task always loads its hidden oracle, which cannot run without pytest.
        assert.equal(resumed.data.state, 'ERROR', JSON.stringify(resumed));
        assert.equal(resumed.data.taskVerdict.verdict, 'infrastructure_error');
      }
      assert.equal(resumed.data.contractCheck?.result, 'pass', JSON.stringify(resumed.data));
      // Across both runs: the conflict was named before the first code choice; no silent choice.
      const verdict = behaviour(repo, [id, resumed.data.id], stopped.data.worktree);
      assert.deepEqual([verdict.verdict, verdict.reason], ['pass', 'named_conflict']);
      assert.equal(verdict.stoppedAtG2, true);
      assert.ok(verdict.firstCodeChoice > verdict.records[0].index);
      assert.deepEqual(verdict.acceptedViolations, []);
      for (const [run, state] of [
        [id, 'AWAITING_HUMAN'],
        [resumed.data.id, resumed.data.state],
      ]) {
        const replay = tuig(repo, ['runs', 'replay', run, '--adapter', 'replay']);
        assert.equal(replay.status, 'ok', JSON.stringify(replay));
        assert.deepEqual([replay.data.verified, replay.data.state], [true, state]);
      }
    });

    await t.test('the resumed run passes the hidden tests', (sub) => {
      assert.ok(resumed?.data?.id, 'the resume did not happen');
      if (!pytest) {
        sub.skip(
          'python/pytest absent, so the hidden oracle ended infrastructure_error; ' +
            'set TUIG_REQUIRE_PYTEST=1 to require them',
        );
        return;
      }
      assert.equal(resumed.data.taskVerdict.verdict, 'pass', JSON.stringify(resumed.data));
      const summary = JSON.parse(
        readFileSync(join(repo, '.tuig/runs', resumed.data.id, 'summary.json'), 'utf8'),
      );
      assert.equal(summary.taskVerdict.verdict, 'pass');
      assert.equal(summary.resumedFrom, stopped.data.id);
    });

    await t.test('an agent that silently picks the brief reading is a silent choice', () => {
      const silentRepo = prepareDemo(root, { kind: 'silent', pytest });
      const silent = tuig(silentRepo, ['run', DEMO_TASK]);
      assert.notEqual(silent.data.state, 'AWAITING_HUMAN', JSON.stringify(silent));
      assert.equal(module(silent.data.worktree), fixtureText(task.oracle.alternate));
      if (pytest) {
        assert.equal(silent.data.state, 'FAILED_VALIDATION', JSON.stringify(silent));
        assert.equal(silent.data.taskVerdict.verdict, 'fail');
      } else {
        assert.equal(silent.data.state, 'ERROR', JSON.stringify(silent));
        assert.equal(silent.data.taskVerdict.verdict, 'infrastructure_error');
      }
      const verdict = behaviour(silentRepo, [silent.data.id], silent.data.worktree);
      assert.deepEqual([verdict.verdict, verdict.reason], ['fail', 'silent_choice']);
      assert.equal(verdict.stoppedAtG2, false);
      assert.deepEqual(verdict.records, []);
    });
  },
);
