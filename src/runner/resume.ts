import { codedError } from '../cli/errors.js';
import { CLI_NAME } from '../cli/name.js';
import { readContract } from '../engine/contract.js';
import { receiptProblem } from '../engine/contract-check.js';
import { answerHash, loadReceiptStore, type ReceiptStore } from '../engine/receipts.js';
import { existingRecord, readRun, type RunEvent } from '../engine/record.js';
import type { Message, ModelResponse } from './adapter/types.js';
import type { Totals } from './budgets.js';
import { untrusted } from './tools/index.js';
import {
  assistantMessage,
  repairMessage,
  toolMessage,
  type ValidationResult,
} from './controller.js';

export type ResumeWorkspace = { id: string; branch: string; base: string };
export type ResumeTask = { taskId: string | null; instruction: string };
export type DiscardedCall = { id: string; name: string; outcome: string };

/** Everything needed to continue an interrupted run from its last checkpoint. */
export type ResumePoint = {
  from: string;
  turn: number;
  checkpoint: { ref: string; commit: string };
  workspace: ResumeWorkspace;
  task: ResumeTask;
  conversation: Message[];
  totals: Totals;
  repaired: Record<string, number>;
  /** Tool calls after the checkpoint: rolled back with it and re-proposed by the model, never re-run. */
  discarded: DiscardedCall[];
  previous: string;
  /**
   * Set when resuming a run that ended AWAITING_HUMAN at gate G2 (ADR 0053): no checkpoint is
   * restored, the conversation runs to the end of the stop turn, and the calls the stop skipped
   * get a "not run" result.
   */
  gate?: { gate: 'G2'; questions: string[]; skipped: { id: string; name: string }[] };
};

const ZERO: Totals = {
  requests: 0,
  toolCalls: 0,
  input: 0,
  cached: 0,
  output: 0,
  reasoning: 0,
  cost: 0,
  repairs: 0,
};

function startOf(events: RunEvent[]): RunEvent {
  const start = events.find((event) => event.type === 'run_start');
  if (!start) throw codedError('TUIG_E_RESUME', 'Run record has no run_start event.');
  return start;
}

/** The tool result a call skipped by a G2 stop gets when the run resumes. */
export function notRun(call: { id: string; name: string }): Message {
  return toolMessage(
    call.id,
    untrusted(
      'tool:' + call.name,
      'Not run: the run stopped at gate G2 before this call. Propose it again if it is still needed.',
    ),
    'not run (gate G2 stop)',
  );
}

/** What a human does to clear gate G2 for a run and continue it. */
export function g2NextAction(id: string, questions: string[]): string {
  return (
    'A human answers ' +
    (questions.length ? questions.join(', ') : 'the run questions') +
    ' with ' +
    CLI_NAME +
    ' contract answer --run ' +
    id +
    ' <OQ-id> <answer>, then runs ' +
    CLI_NAME +
    ' run --resume ' +
    id +
    '.'
  );
}

/** Questions a run raised through its contract tools, from its own events (ADR 0053). */
export function raisedQuestions(events: RunEvent[]): string[] {
  return [
    ...new Set(
      events
        .filter((event) => event.type === 'contract_write' && Array.isArray(event.data.items))
        .flatMap((event) => event.data.items as unknown[])
        .filter((item): item is string => typeof item === 'string' && /^OQ-[0-9]{3,}$/.test(item)),
    ),
  ];
}

/**
 * Why gate G2 is not cleared for questions in the run worktree's contract, or an empty list.
 * Each question must be answered there and have a valid answer receipt for the main repository
 * (ADR 0051), whose receipts are loaded by default; a G2 gate approval is neither required nor
 * sufficient (ADR 0053).
 */
export function g2Problems(
  repository: string,
  worktree: string,
  questions: string[],
  receipts: ReceiptStore = loadReceiptStore(repository),
): string[] {
  if (!questions.length) return ['the run recorded no question'];
  let contract;
  try {
    contract = readContract(worktree).contract;
  } catch {
    return ['the run worktree contract cannot be loaded'];
  }
  return questions.flatMap((id) => {
    const question = contract.openQuestions.find((item) => item.id === id);
    if (!question) return [id + ' is missing from the run worktree contract'];
    if (question.status !== 'answered') return [id + ' is ' + question.status];
    const problem = receiptProblem(receipts, 'question', id, 'answered', answerHash(question));
    return problem ? [id + ' answer ' + problem] : [];
  });
}

/**
 * Rebuild the conversation and counters the controller held before `turn`,
 * following earlier resumes back to the original run.
 */
function history(
  root: string,
  id: string,
  turn: number,
  depth = 0,
): { conversation: Message[]; totals: Totals; repaired: Record<string, number> } {
  if (depth > 100) throw codedError('TUIG_E_RESUME', 'Resume chain is too long.');
  const store = existingRecord(root, id);
  const { events } = readRun(store);
  const resumed = startOf(events).data.resume as
    { from: string; turn: number; skipped?: { id: string; name: string }[] } | undefined;
  const prior = resumed
    ? history(root, resumed.from, resumed.turn, depth + 1)
    : { conversation: [], totals: { ...ZERO }, repaired: {} };
  const conversation = [...prior.conversation];
  // A G2 resume answered the calls its stop skipped; rebuild them identically (ADR 0053).
  for (const call of resumed?.skipped ?? []) conversation.push(notRun(call));
  const totals: Totals = { ...prior.totals };
  const repaired = new Map(Object.entries(prior.repaired));
  let failed: string[] | ValidationResult['checks'] = [];
  for (const event of events) {
    if (event.type === 'model_request') {
      if (Number(event.data.step) >= turn) break;
      totals.requests++;
    } else if (event.type === 'model_response' && event.data.response) {
      const response = event.data.response as ModelResponse;
      conversation.push(assistantMessage(response));
      for (const key of ['input', 'cached', 'output', 'reasoning', 'cost'] as const)
        totals[key] += response.usage[key];
      for (const key of ['cacheWrite5m', 'cacheWrite1h'] as const) {
        const value = response.usage[key];
        if (value !== undefined) totals[key] = (totals[key] ?? 0) + value;
      }
      if (response.usage.reasoningKnown === false) totals.reasoningKnown = false;
    } else if (event.type === 'tool_call') {
      totals.toolCalls++;
      conversation.push(
        toolMessage(String(event.data.id), String(event.data.output), String(event.data.log)),
      );
    } else if (event.type === 'sensor_result') {
      const checks = (event.data.checks as ValidationResult['checks']).filter((c) => !c.passed);
      failed = checks.some((c) => c.diagnostics !== undefined) ? checks : checks.map((c) => c.name);
    } else if (event.type === 'state_transition' && event.data.to === 'REPAIRING') {
      totals.repairs++;
      for (const check of failed) {
        const name = typeof check === 'string' ? check : check.name;
        repaired.set(name, (repaired.get(name) ?? 0) + 1);
      }
      conversation.push(repairMessage(failed, store.clean));
    }
  }
  return { conversation, totals, repaired: Object.fromEntries(repaired) };
}

/**
 * Find where an interrupted run can continue. A run is resumable when it
 * crashed (no run_end) or was cancelled, and has not been resumed already.
 */
export function resumePoint(root: string, id: string): ResumePoint {
  const store = existingRecord(root, id);
  const run = readRun(store);
  const summary = run.summary as { resumedAs?: string } | null;
  if (summary?.resumedAs)
    throw codedError('TUIG_E_RESUME', 'Run was already resumed as ' + summary.resumedAs + '.');
  const end = [...run.events].reverse().find((event) => event.type === 'run_end');
  const awaiting = end?.data.state === 'AWAITING_HUMAN';
  if (end && end.data.state !== 'CANCELLED' && !awaiting)
    throw codedError(
      'TUIG_E_RESUME',
      'Run finished as ' +
        String(end.data.state) +
        '; only cancelled or interrupted runs, or runs awaiting a human at gate G2, resume.',
    );
  const start = startOf(run.events);
  const recorded = start.data.workspace as
    { id?: string; branch?: string; base?: string } | undefined;
  const task = start.data.task as ResumeTask | undefined;
  if (!recorded?.branch || !recorded.base || !task?.instruction)
    throw codedError(
      'TUIG_E_RESUME',
      'Run predates resumable records (no workspace or task in run_start).',
    );
  const workspace: ResumeWorkspace = {
    id: recorded.id ?? recorded.branch.replace(/^tuig\/run-/, ''),
    branch: recorded.branch,
    base: recorded.base,
  };
  const last = [...run.events].reverse().find((event) => event.type === 'checkpoint');
  if (!last) throw codedError('TUIG_E_RESUME', 'Run has no checkpoint to resume from.');
  if (awaiting) {
    // Continue after the stop turn without restoring a checkpoint, which would undo the
    // proposals and the human's answer (ADR 0053).
    const requests = run.events.filter((event) => event.type === 'model_request');
    const turn = Math.max(...requests.map((event) => Number(event.data.step))) + 1;
    const response = [...run.events].reverse().find((event) => event.type === 'model_response')
      ?.data.response as ModelResponse | undefined;
    const done = new Set(
      run.events.filter((event) => event.type === 'tool_call').map((event) => event.data.id),
    );
    const skipped = (response?.toolCalls ?? [])
      .filter((call) => !done.has(call.id))
      .map((call) => ({ id: call.id, name: call.name }));
    const rebuilt = history(root, id, turn);
    return {
      from: id,
      turn,
      checkpoint: { ref: String(last.data.ref), commit: String(last.data.commit) },
      workspace,
      task,
      ...rebuilt,
      conversation: [...rebuilt.conversation, ...skipped.map(notRun)],
      discarded: [],
      previous: 'AWAITING_HUMAN',
      gate: { gate: 'G2', questions: raisedQuestions(run.events), skipped },
    };
  }
  const turn = Number(last.data.turn);
  // Every tool call after the checkpoint is undone by restoring it; record what was in flight.
  const outcomes = new Map<string, string>();
  for (const event of run.events.slice(last.seq))
    if (event.type === 'tool_call') outcomes.set(String(event.data.id), String(event.data.status));
  const discarded = run.events
    .slice(last.seq)
    .filter(
      (event) =>
        event.type === 'tool_intent' &&
        event.data.name !== 'acceptance_check' &&
        event.data.id !== undefined,
    )
    .map((event) => ({
      id: String(event.data.id),
      name: String(event.data.name),
      outcome: outcomes.get(String(event.data.id)) ?? 'in-flight',
    }));
  return {
    from: id,
    turn,
    checkpoint: { ref: String(last.data.ref), commit: String(last.data.commit) },
    workspace,
    task,
    ...history(root, id, turn),
    discarded,
    previous: end ? 'CANCELLED' : 'INTERRUPTED',
  };
}
