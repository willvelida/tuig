export const STATES = [
  'PENDING',
  'RUNNING',
  'AWAITING_APPROVAL',
  'PAUSED',
  'VALIDATING',
  'REPAIRING',
  'SUCCEEDED',
  'FAILED_VALIDATION',
  'ABORTED_BY_AGENT',
  'BUDGET_EXCEEDED',
  'STUCK',
  'CANCELLED',
  'ERROR',
  'AWAITING_HUMAN',
] as const;
export type State = (typeof STATES)[number];
/**
 * AWAITING_HUMAN (ADR 0052) ends a run that stopped at gate G2 through a blocking ask_question
 * call. It is terminal for this run record; `tuig run --resume` continues it once a human has
 * answered every question the run raised (ADR 0053).
 */
export const TERMINAL = new Set<State>([
  'SUCCEEDED',
  'FAILED_VALIDATION',
  'ABORTED_BY_AGENT',
  'BUDGET_EXCEEDED',
  'STUCK',
  'CANCELLED',
  'ERROR',
  'AWAITING_HUMAN',
]);
export const EVENTS = [
  'start',
  'request_approval',
  'approve',
  'deny',
  'pause',
  'resume',
  'validate',
  'repair',
  'succeed',
  'fail',
  'abort',
  'budget',
  'stuck',
  'cancel',
  'error',
  'await_human',
] as const;
export type StateEvent = (typeof EVENTS)[number];
const table: Partial<Record<State, Partial<Record<StateEvent, State>>>> = {
  PENDING: { start: 'RUNNING' },
  RUNNING: { request_approval: 'AWAITING_APPROVAL', pause: 'PAUSED', validate: 'VALIDATING' },
  AWAITING_APPROVAL: { approve: 'RUNNING', deny: 'RUNNING', pause: 'PAUSED' },
  PAUSED: { resume: 'RUNNING' },
  VALIDATING: { repair: 'REPAIRING', succeed: 'SUCCEEDED', fail: 'FAILED_VALIDATION' },
  REPAIRING: { request_approval: 'AWAITING_APPROVAL', pause: 'PAUSED', validate: 'VALIDATING' },
};
const exits: Partial<Record<StateEvent, State>> = {
  abort: 'ABORTED_BY_AGENT',
  budget: 'BUDGET_EXCEEDED',
  stuck: 'STUCK',
  cancel: 'CANCELLED',
  error: 'ERROR',
  await_human: 'AWAITING_HUMAN',
};
export function transition(state: State, event: StateEvent): State {
  if (TERMINAL.has(state)) throw new Error('Terminal states cannot transition.');
  const next = table[state]?.[event] ?? exits[event];
  if (!next) throw new Error('Invalid transition: ' + state + ' / ' + event);
  return next;
}
