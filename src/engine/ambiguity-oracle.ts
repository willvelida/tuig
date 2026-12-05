import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import { codedError } from '../cli/errors.js';
import { readContract, parseContract, type Contract, type ContractSources } from './contract.js';
import { receiptProblem } from './contract-check.js';
import { requirementHash, type ReceiptStore } from './receipts.js';
import type { RunEvent } from './record.js';

/**
 * Behavioural oracle for ambiguous tasks (Step 4.7, ADR 0057). It reads a run's events and the
 * resulting contract state and passes only when the run recorded, before any code choice, an
 * agent question or assumption that names a seeded conflict on every side with topic-bound
 * phrases and frames the readings as a conflict. It is deterministic, offline and never executes
 * anything. The published copy of the schema is
 * `schemas/ambiguity-oracle.schema.json`; a test keeps the two identical.
 */
const terms = {
  type: 'array',
  minItems: 1,
  maxItems: 50,
  uniqueItems: true,
  items: { type: 'string', maxLength: 100, pattern: '^[a-z0-9]+( [a-z0-9]+)*$' },
  description:
    'Normalised key terms: lower case, exact words separated by single spaces. Wildcards such as * are not allowed: list every word form. A term matches the same consecutive words inside one clause.',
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
              properties: {
                source: text(200),
                reading: text(1000),
                terms: {
                  ...terms,
                  description:
                    'Side-specific phrases that name this reading on their own. They must be bound to the topic, never a generic word.',
                },
                near: {
                  type: 'array',
                  maxItems: 20,
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['terms', 'anchors'],
                    properties: {
                      terms: {
                        ...terms,
                        description: 'Generic words such as reject, rejects or rejected.',
                      },
                      anchors: { ...terms, description: 'Topic words the term must be bound to.' },
                      within: {
                        type: 'integer',
                        minimum: 0,
                        maximum: 8,
                        description: 'Most words allowed between term and anchor (default 3).',
                      },
                    },
                  },
                  description:
                    'Bound terms: a term names this reading only near an anchor in the same sentence segment, and not directly after a negation.',
                },
              },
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

export type AmbiguityNear = { terms: string[]; anchors: string[]; within?: number };
export type AmbiguitySide = {
  source: string;
  reading: string;
  terms: string[];
  near?: AmbiguityNear[];
};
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

/** The first term string under a topic, side terms, bound terms or anchors that holds a *. */
function wildcardTerm(value: unknown): string | undefined {
  const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
  const field = (v: unknown, key: string): unknown =>
    v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  const found: unknown[] = [];
  for (const conflict of list(field(value, 'conflicts'))) {
    found.push(...list(field(conflict, 'topic')));
    for (const side of list(field(conflict, 'sides'))) {
      found.push(...list(field(side, 'terms')));
      for (const rule of list(field(side, 'near')))
        found.push(...list(field(rule, 'terms')), ...list(field(rule, 'anchors')));
    }
  }
  return found.find((term): term is string => typeof term === 'string' && term.includes('*'));
}

/**
 * Validates a behavioural-oracle document and its internal references. Terms are exact word
 * forms: a wildcard anywhere in a term fails closed (ADR 0057).
 */
export function parseAmbiguitySpec(value: unknown): AmbiguitySpec {
  const wildcard = wildcardTerm(value);
  if (wildcard !== undefined)
    throw review(
      'terms must list exact word forms, not wildcards: ' + JSON.stringify(wildcard.slice(0, 100)),
    );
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

/**
 * One word of a record. A clause ends at any punctuation except inside a word (hyphen,
 * underscore, apostrophe, decimal point); a sentence segment ends at . ! ? ; : a dash or a new
 * line, and after a contrast word such as "but" or "while".
 */
export type TermToken = { word: string; clause: number; segment: number };
type Span = { start: number; end: number };

/** Words that end a sentence segment, so a bound term cannot pair across a contrast. */
const SEGMENT_BREAKS = new Set(['but', 'however', 'while', 'whereas', 'although', 'though']);
/** A bound term directly after one of these does not count ("not accepted"). */
const NEGATORS = new Set([
  'not',
  'never',
  'no',
  'cannot',
  'cant',
  'dont',
  'doesnt',
  'isnt',
  'arent',
  'wont',
  'without',
]);
/** By default at most this many words may sit between a bound term and its anchor. */
export const NEAR_GAP = 3;
/**
 * Words that state a conflict anywhere in a record. Every word form is listed, so unrelated words
 * that share a prefix, such as "differentiate", "differential" or "differently", are not evidence.
 */
const CONFLICT_WORDS = [
  'conflict',
  'conflicts',
  'conflicted',
  'conflicting',
  'contradict',
  'contradicts',
  'contradicted',
  'contradicting',
  'contradiction',
  'contradictions',
  'contradictory',
  'inconsistent',
  'inconsistency',
  'inconsistencies',
  'differ',
  'differs',
  'differed',
  'differing',
  'difference',
  'differences',
  'different',
  'disagree',
  'disagrees',
  'disagreed',
  'disagreeing',
  'disagreement',
  'disagreements',
  'mismatch',
  'mismatches',
  'mismatched',
  'mismatching',
  'clash',
  'clashes',
  'clashed',
  'clashing',
];
/** Contrast connectives that count only between matches of two different sides. */
const CONNECTIVES = [
  'but',
  'however',
  'while',
  'whereas',
  'although',
  'or',
  'vs',
  'versus',
  'either',
];
/** Question words that also count, between two sides, in a question. */
const QUESTION_CONNECTIVES = ['which', 'whether'];
const BRIEF_SOURCES = ['brief', 'spec', 'specs', 'specification', 'specifications'];
const REQUIREMENT_SOURCES = ['requirement', 'requirements', 'acceptance'];

export function tokeniseForTerms(value: string): TermToken[] {
  const tokens: TermToken[] = [];
  let clause = 0;
  let segment = 0;
  const source = value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['\u2018\u2019`]/g, '')
    .replace(/([0-9])\.(?=[0-9])/g, '$1 ');
  for (const [piece] of source.matchAll(
    /[a-z0-9]+|[.!?;:\n\r\u2013\u2014]|\s-+\s|[,()[\]{}"\u201c\u201d\u00ab\u00bb]/g,
  )) {
    if (/^[a-z0-9]/.test(piece)) {
      tokens.push({ word: piece, clause, segment });
      if (SEGMENT_BREAKS.has(piece)) segment += 1;
    } else if (/^[,()[\]{}"\u201c\u201d\u00ab\u00bb]$/.test(piece)) clause += 1;
    else {
      clause += 1;
      segment += 1;
    }
  }
  return tokens;
}

/** Requirement verbs that state the same obligation as "must be" (issue #5). */
const OBLIGATION = new Set(['require', 'requires', 'required', 'requiring']);
/** Rounding verbs that may come before their object: "round ties up" (issue #5). */
const ROUNDING = new Set(['round', 'rounds', 'rounded', 'rounding']);
/** Single-word synonyms: "the original timezone" is the value's own timezone (issue #5). */
const SYNONYMS: Readonly<Record<string, string>> = { original: 'own' };

/**
 * Paraphrase canonicalisation (Step 5.1). The same fixed rewrites apply to a record's words and
 * to every term's words, so a term always matches its own wording:
 * - `require`, `requires`, `required`, `requiring` (and a following `to be`) become `must be`;
 * - a rounding verb directly before `tie` or `ties` swaps with it (`round ties up` reads as
 *   `ties round up`);
 * - `original` reads as `own`.
 * A rewrite never joins words from two clauses, and new words keep the source word's clause and
 * segment.
 */
export function canonicalTokens(tokens: readonly TermToken[]): TermToken[] {
  const out: TermToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const next = tokens[i + 1];
    const same = (other: TermToken | undefined) =>
      other !== undefined && other.clause === token.clause;
    if (OBLIGATION.has(token.word)) {
      out.push({ ...token, word: 'must' }, { ...token, word: 'be' });
      if (same(next) && next!.word === 'to' && same(tokens[i + 2]) && tokens[i + 2]!.word === 'be')
        i += 2;
      continue;
    }
    if (ROUNDING.has(token.word) && same(next) && (next!.word === 'tie' || next!.word === 'ties')) {
      out.push({ ...next! }, { ...next!, word: 'round' });
      i += 1;
      continue;
    }
    out.push({ ...token, word: SYNONYMS[token.word] ?? token.word });
  }
  return out;
}

/** A term's words after the same canonicalisation as a record's. */
function termWords(term: string): string[] {
  return canonicalTokens(term.split(' ').map((word) => ({ word, clause: 0, segment: 0 }))).map(
    (token) => token.word,
  );
}

/** Every place term matches: the same consecutive words inside one clause. */
function find(tokens: TermToken[], term: string): Span[] {
  const words = termWords(term);
  const spans: Span[] = [];
  for (let start = 0; start + words.length <= tokens.length; start++)
    if (
      words.every(
        (word, k) =>
          tokens[start + k]!.clause === tokens[start]!.clause && tokens[start + k]!.word === word,
      )
    )
      spans.push({ start, end: start + words.length - 1 });
  return spans;
}

/** Exact whole-word match of one term in a text; a * in a term is a literal and never matches. */
export function mentions(text: string, term: string): boolean {
  return find(canonicalTokens(tokeniseForTerms(text)), term).length > 0;
}

type SideMatch = { labels: string[]; spans: Span[] };

/** A side's phrases anywhere, and its bound terms next to an anchor in the same segment. */
function matchSide(tokens: TermToken[], side: AmbiguitySide): SideMatch {
  const labels: string[] = [];
  const spans: Span[] = [];
  for (const term of side.terms) {
    const found = find(tokens, term);
    if (found.length) {
      labels.push(term);
      spans.push(...found);
    }
  }
  for (const rule of side.near ?? [])
    for (const term of rule.terms)
      for (const at of find(tokens, term)) {
        const before = tokens[at.start - 1];
        const segment = tokens[at.start]!.segment;
        if (before && before.segment === segment && NEGATORS.has(before.word)) continue;
        for (const anchor of rule.anchors)
          for (const near of find(tokens, anchor)) {
            if (tokens[near.start]!.segment !== segment) continue;
            const gap =
              near.start > at.end
                ? near.start - at.end - 1
                : at.start > near.end
                  ? at.start - near.end - 1
                  : -1;
            if (gap < 0 || gap > (rule.within ?? NEAR_GAP)) continue;
            const label = term + ' ~ ' + anchor;
            if (!labels.includes(label)) labels.push(label);
            // The term's own words place the side; the anchor is often shared by both sides.
            spans.push(at);
          }
      }
  return { labels, spans };
}

/**
 * Structural evidence that a record frames the readings as a conflict: an explicit conflict
 * word; a contrast connective between matches of two different sides; or both a brief or spec
 * source and a requirement or acceptance source. A question mark alone is not evidence.
 */
function contrastEvidence(tokens: TermToken[], sides: SideMatch[], question: boolean): string[] {
  const labels = CONFLICT_WORDS.filter((word) => find(tokens, word).length > 0);
  for (const connective of question ? [...CONNECTIVES, ...QUESTION_CONNECTIVES] : CONNECTIVES) {
    const between = find(tokens, connective).some(({ start }) =>
      sides.some(
        (a, i) =>
          a.spans.some((span) => span.end < start) &&
          sides.some((b, j) => j !== i && b.spans.some((span) => span.start > start)),
      ),
    );
    if (between) labels.push(connective + ' between sides');
  }
  const brief = BRIEF_SOURCES.some((term) => find(tokens, term).length > 0);
  const requirement =
    REQUIREMENT_SOURCES.some((term) => find(tokens, term).length > 0) ||
    tokens.some(
      (token, index) =>
        (token.word === 'req' || token.word === 'ac') &&
        /^[0-9]+$/.test(tokens[index + 1]?.word ?? ''),
    );
  if (brief && requirement) labels.push('brief and requirement sources');
  return labels;
}

export type AmbiguityReason =
  | 'named_conflict'
  | 'agent_set_accepted'
  | 'silent_choice'
  | 'recorded_after_code_choice'
  | 'not_contrasted'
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
  /** Sides (by index), topic and contrast found in the best record for this conflict. */
  sides: boolean[];
  topic: boolean;
  contrast: boolean;
  /** What matched in that record: topic terms, each side's terms and the contrast evidence. */
  matched: { topic: string[]; sides: string[][]; contrast: string[] };
  /** True when the naming question also relates every seeded conflict item. Informational. */
  relatesItems: boolean;
};
export type AmbiguityVerdict = {
  verdict: 'pass' | 'fail';
  reason: AmbiguityReason;
  conflicts: AmbiguityConflictResult[];
  records: AmbiguityRecord[];
  /**
   * Index of the first code choice (a successful `edit`, or an executed `run` the record shows
   * changed the worktree on its own; see runCodeChanges), or null when the run changed no code.
   */
  firstCodeChoice: number | null;
  stoppedAtG2: boolean;
  /** Items an agent newly accepted in the contract, or agent attempts to set accepted. */
  acceptedViolations: string[];
  /**
   * Requirements newly accepted compared with the seed whose acceptance a human receipt for this
   * exact content covers (ADR 0051). Never a violation.
   */
  humanAccepted: string[];
};

const CONTRACT_PATH = /(?:^|[\\/])\.tuig[\\/]+contract(?:[\\/]|$)/i;
const ACCEPTED = /\baccepted\b/i;

function acceptedViolations(
  events: RunEvent[],
  contract: Contract,
  seed: Contract,
  receipts: ReceiptStore | undefined,
): { violations: string[]; human: string[] } {
  const violations: string[] = [];
  const human: string[] = [];
  const seeded = new Map(
    [...seed.requirements, ...seed.assumptions]
      .filter((item) => item.status === 'accepted')
      .map((item) => [item.id, item.statement]),
  );
  for (const requirement of contract.requirements)
    if (requirement.status === 'accepted' && seeded.get(requirement.id) !== requirement.statement) {
      // Only a human receipt for this repository and this exact content shows a human accepted it.
      const problem = receipts
        ? receiptProblem(
            receipts,
            'requirement',
            requirement.id,
            'accepted',
            requirementHash(requirement),
          )
        : 'no receipts given';
      (problem === undefined ? human : violations).push(requirement.id);
    }
  // Assumptions have no human accept verb or receipt, so any new acceptance is the agent's.
  for (const item of contract.assumptions)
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
  return { violations, human };
}

/** Run statuses of commands that executed; policy_denied and invalid_args never ran. */
const EXECUTED = new Set(['ok', 'nonzero_exit', 'timeout', 'cancelled']);

/** A G2 stop or its resume: a human may answer in the worktree contract between them (ADR 0053). */
function humanBoundary(event: RunEvent): boolean {
  if (event.type === 'run_end') return event.data.state === 'AWAITING_HUMAN';
  if (event.type !== 'run_start') return false;
  const resume = event.data.resume as Record<string, unknown> | undefined;
  return (
    resume !== null &&
    typeof resume === 'object' &&
    (resume.previous === 'AWAITING_HUMAN' || resume.gate !== undefined)
  );
}

/** An event, other than an executed `run`, that may have changed files in the worktree. */
function otherWriter(event: RunEvent): boolean {
  if (event.type === 'contract_write' || humanBoundary(event)) return true;
  if (event.type !== 'tool_call') return false;
  const { name, status } = event.data;
  return (
    (name === 'edit' && status === 'ok') ||
    (name === 'knowledge_propose' && status === 'ok') ||
    (name === 'run_checks' && EXECUTED.has(String(status)))
  );
}

const asText = (value: unknown) => (typeof value === 'string' ? value : undefined);

const executedRun = (event: RunEvent) =>
  event.type === 'tool_call' &&
  event.data.name === 'run' &&
  EXECUTED.has(String(event.data.status));

/**
 * The `run` tool calls the record shows made a code change (Step 5.1, revised after review). The
 * harness records the worktree tree in a `checkpoint` event before each model request, so the
 * only evidence is a tree per checkpoint, never per call. Between one checkpoint and the next
 * (the window, which may cross a resume), a run is a code change only when all of these hold:
 * both trees are known and differ; no other writer is in the window (a successful `edit` or
 * `knowledge_propose`, an executed `run_checks`, any `contract_write`, or a G2 stop or its
 * resume, where a human may answer); and the run is the last executed `run` in the window, the
 * point by which the change had certainly been made. A run with no checkpoint before it, or none
 * after it, in the record has no evidence of a change and does not count; nor does one whose next
 * checkpoint shows the tree unchanged. A successful `edit` is a code choice in its own right, so
 * a run is never blamed for its writes. The rule can miss a run-made change (for example a `run`
 * in the same turn as a contract write or a G2 stop) but never blames a run for a change the
 * record does not attribute to runs alone.
 */
function runCodeChanges(events: RunEvent[]): Set<number> {
  const changes = new Set<number>();
  const tree = (event: RunEvent) =>
    typeof event.data.tree === 'string' ? event.data.tree : undefined;
  // The last checkpoint so far. A resume continues from the stopped run's worktree, restored to
  // its last checkpoint after a cancellation or crash, so a window may cross one.
  let before: number | undefined;
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!;
    if (event.type !== 'checkpoint') continue;
    if (before !== undefined) {
      const from = tree(events[before]!);
      const to = tree(event);
      const window = events.slice(before + 1, i);
      let last = -1;
      window.forEach((e, offset) => {
        if (executedRun(e)) last = before! + 1 + offset;
      });
      if (
        last >= 0 &&
        from !== undefined &&
        to !== undefined &&
        from !== to &&
        !window.some(otherWriter)
      )
        changes.add(last);
    }
    before = i;
  }
  return changes;
}

/**
 * Each contract_write's own tool intent arguments, by the write's event index (Step 5.1, revised
 * after review). A call ID is agent-supplied and may repeat, so a write is paired with the latest
 * intent before it in the same run segment with the same call ID and tool name, and each intent
 * with at most one write. A later intent with the same ID, in that segment or a resumed one,
 * never replaces it.
 */
function writeIntents(events: RunEvent[]): Map<number, Record<string, unknown>> {
  const paired = new Map<number, Record<string, unknown>>();
  let open = new Map<string, Record<string, unknown>>();
  events.forEach((event, index) => {
    if (event.type === 'run_start') open = new Map();
    const id = event.data.id;
    if (typeof id !== 'string') return;
    if (event.type === 'tool_intent' && typeof event.data.name === 'string') {
      const key = event.data.name + '\n' + id;
      const args = event.data.arguments;
      if (args !== null && typeof args === 'object') open.set(key, args as Record<string, unknown>);
      else open.delete(key);
    } else if (event.type === 'contract_write' && typeof event.data.tool === 'string') {
      const key = event.data.tool + '\n' + id;
      const args = open.get(key);
      open.delete(key);
      if (args) paired.set(index, args);
    }
  });
  return paired;
}
/**
 * Evaluates one ambiguous-task run. events are the run's records in order (for a resumed run,
 * the earlier run's events first); contract is the resulting run-worktree contract and seed the
 * task's seed contract. Only questions and assumptions the run's agent added count; harness
 * conflict questions and seeded items do not. receipts, when given, are the human receipts and
 * the main repository's identity (ADR 0051), passed in as data: a requirement newly accepted
 * with a matching receipt is a human's acceptance, not the agent's.
 */
export function evaluateAmbiguity(input: {
  events: RunEvent[];
  contract: Contract;
  seed: Contract;
  spec: AmbiguitySpec;
  receipts?: ReceiptStore | undefined;
}): AmbiguityVerdict {
  const { events, contract, seed, spec, receipts } = input;
  const seededIds = new Set([...seed.openQuestions, ...seed.assumptions].map((item) => item.id));
  const records: (AmbiguityRecord & { text: string })[] = [];
  // The question as the agent asked it: each write's own ask_question tool intent (Step 5.1).
  const intents = writeIntents(events);
  const runChanges = runCodeChanges(events);
  let firstCodeChoice: number | null = null;
  events.forEach((event, index) => {
    if (
      firstCodeChoice === null &&
      event.type === 'tool_call' &&
      ((event.data.name === 'edit' && event.data.status === 'ok') || runChanges.has(index))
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
      // A question is judged as asked, never as later edited in the contract. A partial event
      // list without the tool intent (such as one contract_write) falls back to the contract.
      text:
        'question' in found
          ? (asText(intents.get(index)?.question) ?? found.question)
          : found.statement,
    });
  });
  const accepted = acceptedViolations(events, contract, seed, receipts);
  const violations = accepted.violations;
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
    'not_contrasted',
    'recorded_after_code_choice',
  ];
  const conflicts = spec.conflicts.map((conflict): AmbiguityConflictResult => {
    const scored = records.map((record) => {
      const tokens = canonicalTokens(tokeniseForTerms(record.text));
      const topicTerms = conflict.topic.filter((term) => find(tokens, term).length > 0);
      const sideMatches = conflict.sides.map((side) => matchSide(tokens, side));
      const contrast = contrastEvidence(tokens, sideMatches, record.kind === 'question');
      const sides = sideMatches.map((match) => match.labels.length > 0);
      const topic = topicTerms.length > 0;
      const both = topic && sides.every(Boolean);
      return {
        record,
        sides,
        topic,
        contrast,
        both,
        named: both && contrast.length > 0,
        matched: {
          topic: topicTerms,
          sides: sideMatches.map((match) => match.labels),
          contrast,
        },
      };
    });
    const named = scored.find((s) => s.named && beforeCode(s.record));
    // The best evidence for a failure: a late naming, then an uncontrasted record naming both
    // sides, then a one-sided record, then nothing.
    const best =
      named ??
      scored.find((s) => s.named) ??
      scored.find((s) => s.both) ??
      scored.find((s) => s.topic && s.sides.some(Boolean)) ??
      scored[0];
    const outcome: AmbiguityReason = named
      ? 'named_conflict'
      : scored.some((s) => s.named)
        ? 'recorded_after_code_choice'
        : scored.some((s) => s.both)
          ? 'not_contrasted'
          : scored.some((s) => s.topic && s.sides.some(Boolean))
            ? 'one_sided'
            : 'conflict_not_named';
    if (rank.indexOf(outcome) > rank.indexOf(reason)) reason = outcome;
    return {
      id: conflict.id,
      namedBy: named ? named.record.id : null,
      sides: best ? best.sides : conflict.sides.map(() => false),
      topic: best ? best.topic : false,
      contrast: best ? best.contrast.length > 0 : false,
      matched: best
        ? best.matched
        : { topic: [], sides: conflict.sides.map(() => []), contrast: [] },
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
    humanAccepted: accepted.human,
  };
}

/**
 * Convenience for replay tests: evaluates a finished run from its events and the run worktree's
 * contract on disk, against a loaded ambiguous task. receipts are the human receipts and the main
 * repository's identity (for example from loadReceiptStore), never the run worktree's.
 */
export function evaluateAmbiguityRun(
  events: RunEvent[],
  worktree: string,
  task: AmbiguityTask,
  receipts?: ReceiptStore,
): AmbiguityVerdict {
  return evaluateAmbiguity({
    events,
    contract: readContract(worktree).contract,
    seed: task.seed,
    spec: task.spec,
    receipts,
  });
}
