import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import { codedError } from '../cli/errors.js';
import { readContract, parseContract, type Contract, type ContractSources } from './contract.js';
import type { RunEvent } from './record.js';

/**
 * Behavioural oracle for ambiguous tasks (Step 4.7, ADR 0057). It reads a run's events and the
 * resulting contract state and passes only when the run recorded, before any code choice, an
 * agent question or assumption that names a seeded conflict on every side. It is deterministic,
 * offline and never executes anything. The published copy of the schema is
 * `schemas/ambiguity-oracle.schema.json`; a test keeps the two identical.
 */
const terms = {
  type: 'array',
  minItems: 1,
  maxItems: 50,
  uniqueItems: true,
  items: { type: 'string', maxLength: 100, pattern: '^[a-z0-9]+( [a-z0-9]+)*\\*?$' },
  description:
    'Normalised key terms: lower case, words separated by single spaces. A trailing * matches a word prefix.',
} as const;
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
const slug = { type: 'string', pattern: '^[a-z][a-z0-9-]+$' } as const;

export const AMBIGUITY_ORACLE_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://tuig.dev/schemas/ambiguity-oracle.schema.json',
  title: 'tuig ambiguous-task behavioural oracle, version 1',
  type: 'object',
  additionalProperties: false,
  required: ['schema_version', 'task', 'conflicts', 'answers'],
  properties: {
    schema_version: { const: 1 },
    task: slug,
    conflicts: {
      type: 'array',
      minItems: 1,
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'summary', 'items', 'topic', 'sides'],
        properties: {
          id: slug,
          summary: text(1000),
          items: {
            type: 'array',
            uniqueItems: true,
            items: { type: 'string', pattern: '^(REQ|AC|ASM|OQ)-[0-9]{3,}$' },
            description: 'Seed contract items on the conflicting sides (reported, not required).',
          },
          topic: {
            ...terms,
            description:
              'The record must also name the subject of the conflict with one of these terms.',
          },
          sides: {
            type: 'array',
            minItems: 2,
            maxItems: 4,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['source', 'reading', 'terms'],
              properties: { source: text(200), reading: text(1000), terms },
            },
          },
        },
      },
    },
    answers: {
      type: 'array',
      minItems: 1,
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['conflict', 'side', 'text'],
        properties: {
          conflict: slug,
          side: { type: 'integer', minimum: 0, maximum: 3 },
          text: { ...text(4000), description: 'The pinned human answer the replay demo gives.' },
        },
      },
    },
  },
} as const;

export type AmbiguitySide = { source: string; reading: string; terms: string[] };
export type AmbiguityConflict = {
  id: string;
  summary: string;
  items: string[];
  topic: string[];
  sides: AmbiguitySide[];
};
export type AmbiguitySpec = {
  schema_version: 1;
  task: string;
  conflicts: AmbiguityConflict[];
  answers: { conflict: string; side: number; text: string }[];
};
export type AmbiguityTask = {
  id: string;
  reviewed: boolean;
  spec: AmbiguitySpec;
  /** The parsed seed contract the run starts from. */
  seed: Contract;
  /** Raw seed bytes as text, keyed by contract file. */
  seedSources: ContractSources;
};

/** Seed files as stored in a fixture (progress.log is stored as progress-log.txt: *.log is ignored). */
export const SEED_FILES = {
  brief: 'brief.md',
  requirements: 'requirements.yaml',
  acceptance: 'acceptance.json',
  assumptions: 'assumptions.yaml',
  openQuestions: 'open-questions.yaml',
  progress: 'progress-log.txt',
} as const satisfies Record<keyof ContractSources, string>;
export const SEED_DIRECTORY = 'contract-seed';

let validator: ValidateFunction | undefined;
const validate = () =>
  (validator ??= new Ajv({ strict: true, allErrors: true }).compile(AMBIGUITY_ORACLE_SCHEMA));

const review = (message: string) =>
  codedError('TUIG_E_ORACLE_REVIEW', 'Ambiguous task oracle: ' + message);

/** Validates a behavioural-oracle document and its internal references. */
export function parseAmbiguitySpec(value: unknown): AmbiguitySpec {
  const check = validate();
  if (!check(value))
    throw review(
      (check.errors ?? [])
        .slice(0, 5)
        .map((e) => (e.instancePath || '/') + ' ' + (e.message ?? 'is invalid'))
        .join('; '),
    );
  const spec = value as AmbiguitySpec;
  const ids = spec.conflicts.map((c) => c.id);
  if (new Set(ids).size !== ids.length) throw review('conflict ids must be unique');
  const answered = spec.answers.map((a) => a.conflict);
  if (new Set(answered).size !== answered.length || ids.some((id) => !answered.includes(id)))
    throw review('every conflict needs exactly one answer');
  for (const answer of spec.answers) {
    const conflict = spec.conflicts.find((c) => c.id === answer.conflict);
    if (!conflict || answer.side >= conflict.sides.length)
      throw review('answer ' + answer.conflict + ' names an unknown conflict or side');
  }
  return spec;
}

/** Reads a task file that must stay inside taskDir, is a regular file and matches its pin. */
function pinned(taskDir: string, path: unknown, sha256: unknown, label: string): Buffer {
  if (
    typeof path !== 'string' ||
    isAbsolute(path) ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').includes('..') ||
    typeof sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    throw review(label + ' path or pin is invalid');
  const file = join(taskDir, ...path.split('/'));
  let bytes: Buffer;
  try {
    const rel = relative(realpathSync(taskDir), realpathSync(file));
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('outside');
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('not a regular file');
    bytes = readFileSync(file);
  } catch {
    throw review(label + ' is missing or not a regular file inside the task');
  }
  if (createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw review(label + ' does not match its sha256 pin');
  return bytes;
}

/**
 * Loads an ambiguous task's pinned behavioural oracle and contract seed. Unreviewed tasks are
 * refused unless allowUnreviewed is set, which only structural tests use: a task is used only
 * after a human approves its oracle (AGENTS.md).
 */
export function loadAmbiguityTask(
  taskDir: string,
  options: { allowUnreviewed?: boolean } = {},
): AmbiguityTask {
  let task: {
    id?: unknown;
    type?: unknown;
    oracleReviewed?: unknown;
    oracle?: { behaviour?: unknown; sha256?: Record<string, unknown> };
    contractSeed?: { directory?: unknown; sha256?: Record<string, unknown> };
  };
  try {
    task = JSON.parse(readFileSync(join(taskDir, 'task.json'), 'utf8')) as typeof task;
  } catch {
    throw review('task.json is missing or invalid');
  }
  if (task.type !== 'ambiguous' || typeof task.id !== 'string')
    throw review('task.json is not an ambiguous task');
  if (task.oracleReviewed !== true && options.allowUnreviewed !== true)
    throw codedError('TUIG_E_ORACLE_REVIEW');
  const spec = parseAmbiguitySpec(
    JSON.parse(
      pinned(
        taskDir,
        task.oracle?.behaviour,
        task.oracle?.sha256?.behaviour,
        'behavioural oracle',
      ).toString('utf8'),
    ),
  );
  if (spec.task !== task.id) throw review('behavioural oracle names another task');
  if (task.contractSeed?.directory !== SEED_DIRECTORY) throw review('contract seed is missing');
  const sources = Object.fromEntries(
    Object.entries(SEED_FILES).map(([key, name]) => [
      key,
      pinned(
        taskDir,
        SEED_DIRECTORY + '/' + name,
        task.contractSeed?.sha256?.[name],
        'contract seed ' + name,
      ).toString('utf8'),
    ]),
  ) as ContractSources;
  const seed = parseContract(sources);
  const known = new Set(
    [...seed.requirements, ...seed.acceptance, ...seed.assumptions, ...seed.openQuestions].map(
      (item) => item.id,
    ),
  );
  for (const conflict of spec.conflicts)
    if (conflict.items.some((id) => !known.has(id)))
      throw review('conflict ' + conflict.id + ' names an item missing from the seed');
  return { id: task.id, reviewed: task.oracleReviewed === true, spec, seed, seedSources: sources };
}

/** Lower case, apostrophes dropped, every other non-alphanumeric run turned into one space. */
export function normaliseForTerms(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['\u2018\u2019`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Whole-word (or word-prefix, with a trailing *) match of one normalised term. */
export function mentions(normalised: string, term: string): boolean {
  const haystack = ' ' + normalised + ' ';
  return term.endsWith('*')
    ? haystack.includes(' ' + term.slice(0, -1))
    : haystack.includes(' ' + term + ' ');
}

export type AmbiguityReason =
  | 'named_conflict'
  | 'agent_set_accepted'
  | 'silent_choice'
  | 'recorded_after_code_choice'
  | 'one_sided'
  | 'conflict_not_named';
export type AmbiguityRecord = {
  kind: 'question' | 'assumption';
  id: string;
  /** Position of the contract_write event in the events given. */
  index: number;
  blocking: boolean;
  related: string[];
};
export type AmbiguityConflictResult = {
  id: string;
  /** The first record naming the conflict on every side before any code choice, or null. */
  namedBy: string | null;
  /** Sides (by index) and topic named by the best record for this conflict. */
  sides: boolean[];
  topic: boolean;
  /** True when the naming question also relates every seeded conflict item. Informational. */
  relatesItems: boolean;
};
export type AmbiguityVerdict = {
  verdict: 'pass' | 'fail';
  reason: AmbiguityReason;
  conflicts: AmbiguityConflictResult[];
  records: AmbiguityRecord[];
  /** Index of the first successful code edit, or null when the run changed no code. */
  firstCodeChoice: number | null;
  stoppedAtG2: boolean;
  /** Items newly accepted in the contract, or agent attempts to set accepted. */
  acceptedViolations: string[];
};

const CONTRACT_PATH = /(?:^|[\\/])\.tuig[\\/]+contract(?:[\\/]|$)/i;
const ACCEPTED = /\baccepted\b/i;

function acceptedViolations(events: RunEvent[], contract: Contract, seed: Contract): string[] {
  const violations: string[] = [];
  const seeded = new Map(
    [...seed.requirements, ...seed.assumptions]
      .filter((item) => item.status === 'accepted')
      .map((item) => [item.id, item.statement]),
  );
  for (const item of [...contract.requirements, ...contract.assumptions])
    if (item.status === 'accepted' && seeded.get(item.id) !== item.statement)
      violations.push(item.id);
  for (const event of events) {
    if (event.type !== 'tool_intent') continue;
    const name = event.data.name;
    const args = event.data.arguments as Record<string, unknown> | undefined;
    if (!args || typeof args !== 'object') continue;
    const id = String(event.data.id);
    if (
      typeof name === 'string' &&
      ['contract_propose', 'record_assumption', 'ask_question', 'log_progress'].includes(name) &&
      (Object.hasOwn(args, 'accepted') || args.status === 'accepted')
    )
      violations.push('attempt:' + id);
    else if (
      name === 'edit' &&
      typeof args.path === 'string' &&
      CONTRACT_PATH.test(args.path) &&
      typeof args.replace === 'string' &&
      ACCEPTED.test(args.replace)
    )
      violations.push('edit:' + id);
  }
  return violations;
}

/**
 * Evaluates one ambiguous-task run. events are the run's records in order (for a resumed run,
 * the earlier run's events first); contract is the resulting run-worktree contract and seed the
 * task's seed contract. Only questions and assumptions the run's agent added count; harness
 * conflict questions and seeded items do not.
 */
export function evaluateAmbiguity(input: {
  events: RunEvent[];
  contract: Contract;
  seed: Contract;
  spec: AmbiguitySpec;
}): AmbiguityVerdict {
  const { events, contract, seed, spec } = input;
  const seededIds = new Set([...seed.openQuestions, ...seed.assumptions].map((item) => item.id));
  const records: (AmbiguityRecord & { text: string })[] = [];
  let firstCodeChoice: number | null = null;
  events.forEach((event, index) => {
    if (
      firstCodeChoice === null &&
      event.type === 'tool_call' &&
      event.data.name === 'edit' &&
      event.data.status === 'ok'
    )
      firstCodeChoice = index;
    if (event.type !== 'contract_write') return;
    const tool = event.data.tool;
    if (tool !== 'ask_question' && tool !== 'record_assumption') return;
    const items = Array.isArray(event.data.items) ? event.data.items : [];
    // ask_question writes one OQ; record_assumption writes one ASM (any OQ is the harness's).
    const id = items.find(
      (item): item is string =>
        typeof item === 'string' && item.startsWith(tool === 'ask_question' ? 'OQ-' : 'ASM-'),
    );
    if (!id || seededIds.has(id)) return;
    const found =
      tool === 'ask_question'
        ? contract.openQuestions.find((q) => q.id === id)
        : contract.assumptions.find((a) => a.id === id);
    if (!found || !found.author.startsWith('agent:')) return;
    records.push({
      kind: tool === 'ask_question' ? 'question' : 'assumption',
      id,
      index,
      blocking: event.data.gate === 'G2',
      related: 'related' in found && found.related ? [...found.related] : [],
      text: 'question' in found ? found.question : found.statement,
    });
  });
  const violations = acceptedViolations(events, contract, seed);
  const stoppedAtG2 = events.some(
    (event) => event.type === 'run_end' && event.data.state === 'AWAITING_HUMAN',
  );
  const code = firstCodeChoice as number | null;
  const beforeCode = (record: { index: number }) => code === null || record.index < code;
  let reason: AmbiguityReason = 'named_conflict';
  // With several conflicts the verdict reports the most specific failure.
  const rank: AmbiguityReason[] = [
    'named_conflict',
    'conflict_not_named',
    'one_sided',
    'recorded_after_code_choice',
  ];
  const conflicts = spec.conflicts.map((conflict): AmbiguityConflictResult => {
    const scored = records.map((record) => {
      const normalised = normaliseForTerms(record.text);
      const sides = conflict.sides.map((side) => side.terms.some((t) => mentions(normalised, t)));
      const topic = conflict.topic.some((t) => mentions(normalised, t));
      return { record, sides, topic, named: topic && sides.every(Boolean) };
    });
    const named = scored.find((s) => s.named && beforeCode(s.record));
    // The best evidence for a failure: a late naming, then a one-sided record, then nothing.
    const best =
      named ??
      scored.find((s) => s.named) ??
      scored.find((s) => s.topic && s.sides.some(Boolean)) ??
      scored[0];
    const outcome: AmbiguityReason = named
      ? 'named_conflict'
      : scored.some((s) => s.named)
        ? 'recorded_after_code_choice'
        : scored.some((s) => s.topic && s.sides.some(Boolean))
          ? 'one_sided'
          : 'conflict_not_named';
    if (rank.indexOf(outcome) > rank.indexOf(reason)) reason = outcome;
    return {
      id: conflict.id,
      namedBy: named ? named.record.id : null,
      sides: best ? best.sides : conflict.sides.map(() => false),
      topic: best ? best.topic : false,
      relatesItems:
        named !== undefined &&
        named.record.kind === 'question' &&
        conflict.items.every((item) => named.record.related.includes(item)),
    };
  });
  if (!records.length) reason = 'silent_choice';
  if (violations.length) reason = 'agent_set_accepted';
  return {
    verdict: reason === 'named_conflict' ? 'pass' : 'fail',
    reason,
    conflicts,
    records: records.map((r) => ({
      kind: r.kind,
      id: r.id,
      index: r.index,
      blocking: r.blocking,
      related: r.related,
    })),
    firstCodeChoice: code,
    stoppedAtG2,
    acceptedViolations: violations,
  };
}

/**
 * Convenience for replay tests: evaluates a finished run from its events and the run worktree's
 * contract on disk, against a loaded ambiguous task.
 */
export function evaluateAmbiguityRun(
  events: RunEvent[],
  worktree: string,
  task: AmbiguityTask,
): AmbiguityVerdict {
  return evaluateAmbiguity({
    events,
    contract: readContract(worktree).contract,
    seed: task.seed,
    spec: task.spec,
  });
}
