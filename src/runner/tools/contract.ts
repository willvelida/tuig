import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isSeq } from 'yaml';
import { appendEvent, type RecordStore } from '../../engine/record.js';
import {
  CONTRACT_DIR,
  CONTRACT_FILES,
  parseContract,
  readContract,
  type Assumption,
  type Contract,
  type ContractFileKey,
  type ContractSources,
  type OpenQuestion,
  type ProgressEntry,
  type Requirement,
} from '../../engine/contract.js';
import { contractPresent } from '../../engine/contract-check.js';
import {
  canonicalJson,
  receiptFile,
  withReceiptLock,
  type ReceiptLockOptions,
} from '../../engine/receipts.js';
import { checkContractSize, replaceFile, yamlDocument } from '../../engine/human-verbs.js';
import { CLI_NAME } from '../../cli/name.js';

/**
 * Agent contract tools (Step 4.4, ADR 0052). They only ever add items through the harness:
 * requirements and assumptions land as `proposed`, questions as `open`, all with an
 * `agent:<run-id>` author, a `source` naming the run, `as_of` and the agent's confidence. IDs are
 * allocated here. They never edit an existing item, never write acceptance.json (so never
 * `passes` or `agent_claims`), never answer a question and never set `accepted`.
 */
export const CONTRACT_TOOLS = [
  'contract_propose',
  'ask_question',
  'record_assumption',
  'log_progress',
] as const;
export type ContractToolName = (typeof CONTRACT_TOOLS)[number];
/** progress.log events an agent may write; `decision` and `question` lines come from humans or ask_question. */
export const AGENT_PROGRESS_EVENTS = ['note', 'started', 'completed', 'blocked', 'check'] as const;
/** Fields only the harness or a human sets. Supplying any of them is refused, never ignored. */
export const FORBIDDEN_FIELDS = [
  'id',
  'status',
  'accepted',
  'passes',
  'agent_claims',
  'author',
  'answer',
  'source',
  'as_of',
] as const;

const text = (maxLength: number, description: string) => ({
  type: 'string',
  minLength: 1,
  maxLength,
  pattern: '\\S',
  description,
});
const ids = (pattern: string, description: string) => ({
  type: 'array',
  maxItems: 20,
  uniqueItems: true,
  items: { type: 'string', pattern },
  description,
});
const confidence = {
  enum: ['high', 'medium', 'low'],
  description: 'How sure you are, from the evidence you have.',
};
const object = (description: string, properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  description,
  properties,
  required,
  additionalProperties: false,
});

export const CONTRACT_TOOL_SCHEMAS = {
  contract_propose: object(
    'Propose a requirement for .tuig/contract/requirements.yaml. The harness records it as status proposed with an agent author; only a human can accept it.',
    {
      title: text(200, 'Short requirement title.'),
      statement: text(4000, 'What the system must do.'),
      confidence,
      rationale: text(4000, 'Why, with the evidence.'),
      size: { enum: ['feature', 'small'], description: 'Work size; feature needs EARS wording.' },
      supersedes: ids('^REQ-[0-9]{3,}$', 'Existing requirements this one would replace.'),
    },
    ['title', 'statement', 'confidence'],
  ),
  ask_question: object(
    'Record an open question for the human in .tuig/contract/open-questions.yaml. blocking true stops the run at gate G2 until a human answers.',
    {
      question: text(4000, 'The question, with the options you see.'),
      blocking: {
        type: 'boolean',
        description: 'true: stop the run at gate G2 now; false: record and continue.',
      },
      confidence,
      related: ids('^(REQ|AC|ASM|OQ)-[0-9]{3,}$', 'Existing contract items the question concerns.'),
    },
    ['question', 'blocking'],
  ),
  record_assumption: object(
    'Record an assumption in .tuig/contract/assumptions.yaml as status proposed with an agent author.',
    {
      statement: text(4000, 'The assumption.'),
      confidence,
      supersedes: ids('^ASM-[0-9]{3,}$', 'Existing assumptions this one would replace.'),
    },
    ['statement', 'confidence'],
  ),
  log_progress: object(
    'Append one line to .tuig/contract/progress.log.',
    {
      event: { enum: [...AGENT_PROGRESS_EVENTS] },
      message: {
        type: 'string',
        minLength: 1,
        maxLength: 1000,
        pattern: '^\\S(?:[^\\u0000-\\u001f\\u007f]*\\S)?$',
        description: 'One line, no control characters.',
      },
    },
    ['event', 'message'],
  ),
} as const;

export type ContractToolResult = {
  status: 'ok' | 'policy_denied';
  output: string;
  /** Set when a blocking ask_question was recorded: the run stops at this gate. */
  awaiting?: 'G2';
  /** Set when a failed write could not be undone: the run ends ERROR (fail closed). */
  fatal?: 'TUIG_E_CONTRACT_RESTORE';
};
/** The file and record operations of one contract write. */
export type ContractWriteIo = {
  read: (path: string) => Buffer;
  replace: (dir: string, name: string, data: string | Uint8Array) => void;
  append: (store: RecordStore, type: 'contract_write', data: Record<string, unknown>) => void;
};
const IO: ContractWriteIo = {
  read: (path) => readFileSync(path),
  replace: replaceFile,
  append: (store, type, data) => {
    appendEvent(store, type, data);
  },
};
export type ContractToolOptions = {
  /** The run worktree whose .tuig/contract/ the tools write. */
  root: string;
  store: RecordStore;
  /** User-level receipt store; its lock serialises contract writes with human verbs (ADR 0051). */
  receiptFile?: string;
  lock?: ReceiptLockOptions;
  now?: () => Date;
  /**
   * Test seam for failure injection: replaces the file and record operations. executeTool never
   * passes it, so production calls always use the real operations.
   */
  io?: Partial<ContractWriteIo>;
};

const failure = (error: string, message: string, next_action: string): ContractToolResult => ({
  status: 'policy_denied',
  output: JSON.stringify({ error, message, next_action }),
});

/**
 * Writes back the prior bytes of every touched file, then re-reads each one and compares the
 * bytes. Returns the contract-relative paths that are not verified as restored.
 */
function restore(
  dir: string,
  written: readonly ContractFileKey[],
  prior: ReadonlyMap<ContractFileKey, Buffer>,
  io: ContractWriteIo,
): string[] {
  const unrestored: string[] = [];
  for (const key of [...written].reverse()) {
    const name = CONTRACT_FILES[key];
    const bytes = prior.get(key)!;
    let restored = false;
    try {
      io.replace(dir, name, bytes);
      restored = io.read(join(dir, name)).equals(bytes);
    } catch {
      restored = false;
    }
    if (!restored) unrestored.push(CONTRACT_DIR + '/' + name);
  }
  return unrestored.reverse();
}

/** The fail-closed result when a failed write could not be undone (ADR 0052). */
const restoreFailed = (files: string[]): ContractToolResult => ({
  status: 'policy_denied',
  output: JSON.stringify({
    error: 'contract_restore_failed',
    code: 'TUIG_E_CONTRACT_RESTORE',
    message:
      'The contract write failed and the previous content of ' +
      files.join(', ') +
      ' could not be restored and verified, so the run worktree contract may hold changes that the run record does not show. The run stops with ERROR.',
    files,
    next_action:
      'Stop. A human restores ' +
      files.join(', ') +
      " in the run worktree from the run's last checkpoint commit and runs " +
      CLI_NAME +
      ' contract check before starting a new run.',
  }),
  fatal: 'TUIG_E_CONTRACT_RESTORE',
});

export function isContractTool(name: string): name is ContractToolName {
  return (CONTRACT_TOOLS as readonly string[]).includes(name);
}

/**
 * The structured refusal for a contract tool call that supplies a harness- or human-owned field,
 * or undefined. Checked before schema validation so the refusal names the field.
 */
export function contractRefusal(name: string, args: unknown): string | undefined {
  if (!isContractTool(name) || !args || typeof args !== 'object' || Array.isArray(args))
    return undefined;
  const refused = FORBIDDEN_FIELDS.filter((field) => Object.hasOwn(args, field));
  if (!refused.length) return undefined;
  return JSON.stringify({
    error: 'proposal_only',
    refused,
    message:
      'Contract tools only propose. The harness allocates IDs and sets status (proposed, or open for questions), the agent author, source and as_of. Only a human accepts requirements or answers questions (' +
      CLI_NAME +
      ' contract accept/answer), and acceptance passes is set only by the harness.',
    next_action:
      'Call ' +
      name +
      ' again without ' +
      refused.join(', ') +
      '. If a human decision is needed, use ask_question.',
  });
}

const nextId = (prefix: string, items: readonly { id: string }[]): string => {
  const max = items.reduce((highest, item) => {
    const match = new RegExp('^' + prefix + '-([0-9]+)$').exec(item.id);
    return match ? Math.max(highest, Number(match[1])) : highest;
  }, 0);
  return prefix + '-' + String(max + 1).padStart(3, '0');
};

/** Appends item to the YAML list through the document model, keeping comments and other items. */
function appendItem(source: string, list: string, item: Record<string, unknown>): string {
  const doc = yamlDocument(source);
  const seq = doc.get(list, true);
  if (!isSeq(seq)) throw new Error(list + ' is not a list');
  seq.flow = false;
  seq.items.push(doc.createNode(item));
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

type Plan = {
  changes: Partial<Record<ContractFileKey, string>>;
  expected: Contract;
  items: string[];
  conflict?: { question: string; with: string[] };
  reply: Record<string, unknown>;
};

const fieldKeys: Record<'requirements' | 'assumptions' | 'openQuestions', string> = {
  requirements: 'requirements',
  assumptions: 'assumptions',
  openQuestions: 'questions',
};

function plan(
  name: ContractToolName,
  args: Record<string, unknown>,
  contract: Contract,
  sources: ContractSources,
  provenance: { source: string; as_of: string; author: string; at: string },
): Plan | ContractToolResult {
  const { source, as_of, author, at } = provenance;
  const changes: Plan['changes'] = {};
  const expected: Contract = {
    ...contract,
    requirements: [...contract.requirements],
    assumptions: [...contract.assumptions],
    openQuestions: [...contract.openQuestions],
    progress: [...contract.progress],
  };
  const add = (
    key: 'requirements' | 'assumptions' | 'openQuestions',
    item: Requirement | Assumption | OpenQuestion,
  ) => {
    changes[key] = appendItem(
      changes[key] ?? sources[key],
      fieldKeys[key],
      item as unknown as Record<string, unknown>,
    );
    (expected[key] as (typeof item)[]).push(item);
  };
  const log = (event: ProgressEntry['event'], message: string) => {
    const line = at + ' ' + author + ' ' + event + ' ' + message;
    changes.progress = (changes.progress ?? sources.progress) + line + '\n';
    expected.progress.push({ at, actor: author, event, message });
  };
  const unknown = (refs: string[], known: (ref: string) => boolean) => {
    const missing = refs.filter((ref) => !known(ref));
    return missing.length
      ? failure(
          'unknown_reference',
          'These IDs do not exist in the contract: ' + missing.join(', ') + '.',
          'Use only IDs shown in the contract excerpt, then call ' + name + ' again.',
        )
      : undefined;
  };
  const conflictQuestion = (id: string, others: string[]): Plan['conflict'] => {
    const question: OpenQuestion = {
      id: nextId('OQ', expected.openQuestions),
      question:
        id +
        ' (proposed by ' +
        author +
        ') conflicts with ' +
        others.join(', ') +
        '. Both are kept. Which should apply?',
      status: 'open',
      related: [...others, id],
      source,
      as_of,
      author,
    };
    add('openQuestions', question);
    return { question: question.id, with: others };
  };
  if (name === 'contract_propose') {
    const supersedes = (args.supersedes as string[] | undefined) ?? [];
    const missing = unknown(supersedes, (ref) => contract.requirements.some((r) => r.id === ref));
    if (missing) return missing;
    const id = nextId('REQ', contract.requirements);
    const title = args.title as string;
    const statement = args.statement as string;
    const item: Requirement = {
      id,
      title,
      statement,
      status: 'proposed',
      source,
      as_of,
      author,
      confidence: args.confidence as Requirement['confidence'],
      ...(args.rationale !== undefined ? { rationale: args.rationale as string } : {}),
      ...(supersedes.length ? { supersedes } : {}),
      ...(args.size !== undefined ? { size: args.size as 'feature' | 'small' } : {}),
    };
    const same = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
    const others = [
      ...supersedes,
      ...contract.requirements
        .filter(
          (r) =>
            r.status !== 'rejected' &&
            !supersedes.includes(r.id) &&
            same(r.title) === same(title) &&
            r.statement !== statement,
        )
        .map((r) => r.id),
    ];
    add('requirements', item);
    const conflict = others.length ? conflictQuestion(id, others) : undefined;
    return {
      changes,
      expected,
      items: conflict ? [id, conflict.question] : [id],
      ...(conflict ? { conflict } : {}),
      reply: { id, status: 'proposed', file: CONTRACT_DIR + '/' + CONTRACT_FILES.requirements },
    };
  }
  if (name === 'record_assumption') {
    const supersedes = (args.supersedes as string[] | undefined) ?? [];
    const missing = unknown(supersedes, (ref) => contract.assumptions.some((a) => a.id === ref));
    if (missing) return missing;
    const id = nextId('ASM', contract.assumptions);
    add('assumptions', {
      id,
      statement: args.statement as string,
      status: 'proposed',
      source,
      as_of,
      author,
      confidence: args.confidence as Assumption['confidence'],
      ...(supersedes.length ? { supersedes } : {}),
    });
    const conflict = supersedes.length ? conflictQuestion(id, supersedes) : undefined;
    return {
      changes,
      expected,
      items: conflict ? [id, conflict.question] : [id],
      ...(conflict ? { conflict } : {}),
      reply: { id, status: 'proposed', file: CONTRACT_DIR + '/' + CONTRACT_FILES.assumptions },
    };
  }
  if (name === 'ask_question') {
    const related = (args.related as string[] | undefined) ?? [];
    const known = new Set(
      [
        ...contract.requirements,
        ...contract.acceptance,
        ...contract.assumptions,
        ...contract.openQuestions,
      ].map((item) => item.id),
    );
    const missing = unknown(related, (ref) => known.has(ref));
    if (missing) return missing;
    const question: OpenQuestion = {
      id: nextId('OQ', contract.openQuestions),
      question: args.question as string,
      status: 'open',
      ...(related.length ? { related } : {}),
      source,
      as_of,
      author,
    };
    if (args.confidence !== undefined)
      question.confidence = args.confidence as NonNullable<OpenQuestion['confidence']>;
    const id = question.id;
    add('openQuestions', question);
    const blocking = args.blocking === true;
    log('question', 'Raised ' + id + (blocking ? ' and stopped at gate G2.' : '.'));
    return {
      changes,
      expected,
      items: [id],
      reply: {
        id,
        status: 'open',
        file: CONTRACT_DIR + '/' + CONTRACT_FILES.openQuestions,
        ...(blocking
          ? {
              gate: 'G2',
              note: 'The run stops at gate G2 now. It resumes after a human answers.',
            }
          : {}),
      },
    };
  }
  log(args.event as ProgressEntry['event'], args.message as string);
  return {
    changes,
    expected,
    items: [],
    reply: { status: 'logged', file: CONTRACT_DIR + '/' + CONTRACT_FILES.progress },
  };
}

/**
 * Runs one validated contract tool call. Under the user-level receipt lock it re-reads the
 * worktree contract, plans the additions, validates the complete result with the loader and its
 * size limits, replaces the files atomically, re-loads the contract and records the
 * contract_write event. A failure at any point after the first replacement (the event append
 * included) restores the exact prior bytes of every touched file and verifies them by re-reading;
 * if that cannot be verified the result is fatal and the run ends ERROR (ADR 0052).
 */
export function contractTool(
  call: { id: string; name: ContractToolName; arguments: Record<string, unknown> },
  options: ContractToolOptions,
): ContractToolResult {
  const io: ContractWriteIo = { ...IO, ...options.io };
  const runId = basename(options.store.directory);
  const at = (options.now ?? (() => new Date()))().toISOString();
  const provenance = {
    source: 'agent discovery in tuig run ' + runId,
    as_of: at.slice(0, 10),
    author: 'agent:' + runId,
    at,
  };
  if (!contractPresent(options.root))
    return failure(
      'contract_missing',
      'This repository has no ' + CONTRACT_DIR + '/, so contract tools are unavailable.',
      'Continue without contract tools. If the task is too ambiguous to finish, explain why with abort_with_reason; a human can add a contract (docs/reference/contract.md).',
    );
  const dir = join(options.root, ...CONTRACT_DIR.split('/'));
  try {
    return withReceiptLock(options.receiptFile ?? receiptFile(), options.lock ?? {}, () => {
      let loaded: { contract: Contract; sources: ContractSources };
      try {
        loaded = readContract(options.root);
      } catch (error) {
        return failure(
          'contract_invalid',
          String((error as Error).message ?? 'The contract could not be loaded.').slice(0, 1000),
          'Do not edit ' +
            CONTRACT_DIR +
            '/ directly. Tell the human the contract is invalid (' +
            CLI_NAME +
            ' contract check shows why), then continue without contract tools or use abort_with_reason.',
        );
      }
      const planned = plan(call.name, call.arguments, loaded.contract, loaded.sources, provenance);
      if (!('changes' in planned)) return planned;
      const keys = Object.keys(planned.changes) as ContractFileKey[];
      try {
        for (const key of keys) checkContractSize(CONTRACT_FILES[key], planned.changes[key]!);
        const parsed = parseContract({ ...loaded.sources, ...planned.changes });
        if (canonicalJson(parsed) !== canonicalJson(planned.expected))
          throw new Error('the addition would change other contract content');
      } catch (error) {
        return failure(
          'contract_unchanged',
          'Nothing was written: ' + String((error as Error).message).slice(0, 1000),
          'Shorten the input or ask the human to archive old progress.log entries, then retry.',
        );
      }
      // The exact prior bytes of every file the write touches, so a failure restores them.
      const prior = new Map<ContractFileKey, Buffer>();
      try {
        for (const key of keys) {
          const bytes = io.read(join(dir, CONTRACT_FILES[key]));
          if (bytes.toString('utf8') !== loaded.sources[key])
            throw new Error('changed while it was read');
          prior.set(key, bytes);
        }
      } catch {
        return failure(
          'contract_unchanged',
          'Nothing was written: the current contract files could not be captured for rollback.',
          'Retry the call; if it fails again, tell the human ' +
            CONTRACT_DIR +
            '/ is not readable and continue without contract tools.',
        );
      }
      const written: ContractFileKey[] = [];
      let recording = false;
      try {
        for (const key of keys) {
          written.push(key);
          io.replace(dir, CONTRACT_FILES[key], planned.changes[key]!);
        }
        if (canonicalJson(readContract(options.root).contract) !== canonicalJson(planned.expected))
          throw new Error('re-read mismatch');
        // The event is part of the write: G2 clearance and the final gate read it (ADR 0052).
        recording = true;
        io.append(options.store, 'contract_write', {
          id: call.id,
          tool: call.name,
          files: keys.map((key) => CONTRACT_DIR + '/' + CONTRACT_FILES[key]),
          items: planned.items,
          ...(planned.conflict ? { conflict: planned.conflict } : {}),
          ...(call.name === 'ask_question' && call.arguments.blocking === true
            ? { gate: 'G2' }
            : {}),
        });
      } catch {
        const unrestored = restore(dir, written, prior, io);
        if (unrestored.length) return restoreFailed(unrestored);
        return failure(
          'contract_write_failed',
          (recording
            ? 'The run record could not record the contract write, so it was undone'
            : 'The contract could not be written, so the write was undone') +
            ': the previous content of every touched file was restored and verified, and the contract is unchanged.',
          'Tell the human ' +
            (recording ? 'the run record' : CONTRACT_DIR + '/') +
            ' could not be written, then continue without contract tools or use abort_with_reason.',
        );
      }
      return {
        status: 'ok',
        output: JSON.stringify({
          ...planned.reply,
          ...(planned.conflict
            ? {
                conflict: planned.conflict,
                note:
                  'Conflicting items are kept; ' +
                  planned.conflict.question +
                  ' asks the human which applies.',
              }
            : {}),
        }),
        ...(call.name === 'ask_question' && call.arguments.blocking === true
          ? { awaiting: 'G2' as const }
          : {}),
      };
    });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === 'TUIG_E_RECEIPT_LOCKED'
      ? failure(
          'contract_locked',
          'Another ' + CLI_NAME + ' command holds the contract lock; nothing was written.',
          'Retry the call shortly.',
        )
      : failure(
          'contract_write_failed',
          'The contract could not be written; nothing was changed.',
          'Tell the human the user-level receipt state or ' +
            CONTRACT_DIR +
            '/ is not usable, then continue or stop.',
        );
  }
}
