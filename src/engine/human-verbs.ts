import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import { codedError } from '../cli/errors.js';
import {
  CONTRACT_DIR,
  CONTRACT_FILES,
  MAX_CONTRACT_FILE_BYTES,
  parseContract,
  readContract,
  type Contract,
  type ContractFileKey,
  type ContractSources,
} from './contract.js';
import { repositoryIdentity } from './repository-state.js';
import { existingRecord, readRun } from './record.js';
import { openWorkspace } from './workspace.js';
import { CLI_NAME } from '../cli/name.js';
import {
  answerHash,
  canonicalJson,
  contractState,
  gateHash,
  GATES,
  newReceipt,
  questionContent,
  requirementContent,
  requirementHash,
  retryWindowsBusy,
  sameRepository,
  stageReceipts,
  withReceiptLock,
  type GateId,
  type Receipt,
  type ReceiptDecision,
  type ReceiptKind,
  type ReceiptLockOptions,
  type ReceiptStore,
  type ReceiptVia,
  type RepositoryIdentity,
} from './receipts.js';

/**
 * Human-only contract verbs (ADR 0051): `contract accept|reject|answer` and `gate approve`.
 * prepare reads and validates; commit takes the receipt lock, re-checks, checks sizes, writes the
 * receipt, edits the contract file and appends the progress.log event. The CLI asks for
 * confirmation between the two.
 */
export type HumanRequest =
  | { verb: 'accept' | 'reject'; id: string }
  /** run: answer in that run's worktree contract; the receipt still binds the main repository. */
  | { verb: 'answer'; id: string; answer: string; run?: string }
  | { verb: 'approve'; gate: string };
type EditKey = 'requirements' | 'openQuestions';
export type PreparedHumanVerb = {
  root: string;
  /** Where the contract is read and written: root, or a run worktree for answer --run (ADR 0053). */
  contractRoot: string;
  identity: RepositoryIdentity;
  kind: ReceiptKind;
  id: string;
  decision: ReceiptDecision;
  sha256: string;
  /** The contract file this verb rewrites and its new text; absent when nothing changes. */
  edit?: { key: EditKey; text: string };
  /** The validated contract sources the human is shown; commit refuses if they changed. */
  sources: ContractSources;
  /**
   * Exact content for the human, never summarised: strings are JSON literals and every hidden
   * or control code point in any line is a visible escape, with a warning line counting them.
   */
  display: string;
  prompt: string;
};
export type HumanVerbResult = {
  receipt: Receipt;
  changedFile: string | null;
  progressEvent: string;
};

const MAX_ANSWER = 4000;

/**
 * Every code point that is not plainly visible (ADR 0051): controls (Cc), format characters
 * (Cf, including bidirectional controls and tag characters), private use (Co), unassigned (Cn),
 * lone surrogates (Cs), line and paragraph separators, and every default-ignorable code point
 * (soft hyphen, word joiner, invisible operators, variation selectors and so on).
 */
const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/gu;

/** Shows each hidden code point as a visible `\uXXXX` (BMP) or `\u{XXXXX}` (astral) escape. */
export function escapeText(text: string): string {
  return text.replace(HIDDEN, (char) => {
    const code = char.codePointAt(0)!;
    const hex = code.toString(16);
    return code > 0xffff ? '\\u{' + hex + '}' : '\\u' + hex.padStart(4, '0');
  });
}

/**
 * How many hidden code points the strings (and object keys) in value contain, for the warning.
 * Tab and line feed are escaped too but not counted: multi-line text is common and visible.
 */
export function hiddenCount(value: unknown): number {
  if (typeof value === 'string') return value.replace(/[\t\n]/g, '').match(HIDDEN)?.length ?? 0;
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + hiddenCount(item), 0);
  if (value !== null && typeof value === 'object')
    return Object.entries(value).reduce(
      (sum, [key, item]) => sum + hiddenCount(key) + hiddenCount(item),
      0,
    );
  return 0;
}

/** JSON string literal with every hidden code point escaped as well (see HIDDEN). */
export function literal(value: unknown): string {
  return escapeText(JSON.stringify(value) ?? 'undefined');
}

/** Same safe YAML 1.2 options as the loader (ADR 0046). */
export function yamlDocument(source: string) {
  return parseDocument(source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), {
    version: '1.2',
    schema: 'core',
    customTags: [],
    merge: false,
    uniqueKeys: true,
    strict: true,
    prettyErrors: false,
  });
}

/**
 * Rewrites one item's fields through the YAML document model, so comments, key order and
 * scalar styles survive. The result must parse to exactly the expected contract (fail closed).
 */
function editContract(
  sources: ContractSources,
  key: EditKey,
  list: string,
  index: number,
  changes: Record<string, string>,
  expected: unknown[],
): string {
  const doc = yamlDocument(sources[key]);
  for (const [field, value] of Object.entries(changes)) doc.setIn([list, index, field], value);
  const text = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  checkContractSize(CONTRACT_FILES[key], text);
  const edited = parseContract({ ...sources, [key]: text });
  const actual = key === 'requirements' ? edited.requirements : edited.openQuestions;
  if (canonicalJson(actual) !== canonicalJson(expected))
    throw codedError(
      'TUIG_E_CONTRACT',
      'Contract is invalid: ' +
        CONTRACT_FILES[key] +
        ': the edit could not be applied without changing other content',
    );
  return text;
}

const fieldLines = (record: Record<string, unknown>) =>
  Object.entries(record).map(([key, value]) => '  ' + key + ': ' + literal(value));

function display(
  identity: RepositoryIdentity,
  action: string,
  bound: string[],
  context: string[],
  sha256: string,
  shown: unknown,
): string {
  const hidden = hiddenCount([identity, shown]);
  return [
    'Repository: ' + literal(identity.path),
    'Root commits: ' + identity.rootCommits.map(literal).join(', '),
    'Action: ' + action,
    ...(hidden
      ? [
          `WARNING: this display contains ${hidden} hidden or control character${hidden === 1 ? '' : 's'}, shown as \\u escapes. The receipt binds the original characters. Answer y only if you expect them.`,
        ]
      : []),
    'Exact content the receipt binds (strings are JSON-escaped, not summarised):',
    ...bound,
    ...(context.length ? ['Context, not bound by the receipt:', ...context] : []),
    'Content sha256: ' + sha256,
    'The receipt is written to user-level state outside the repository.',
  ]
    .map(escapeText)
    .join('\n');
}

function findIndex(items: readonly { id: string }[], id: string, pattern: RegExp): number {
  if (!pattern.test(id)) throw codedError('TUIG_E_USAGE', 'Invalid contract item ID.');
  const index = items.findIndex((item) => item.id === id);
  if (index < 0) throw codedError('TUIG_E_CONTRACT_ITEM');
  return index;
}

/** The worktree of run id in root, which must still be that run's worktree. */
function runWorktree(root: string, run: string): string {
  const refuse = () =>
    codedError(
      'TUIG_E_USAGE',
      `Run ${literal(run)} does not exist or has no usable worktree; check ${CLI_NAME} runs show <id>.`,
    );
  let workspace: { id?: unknown; base?: unknown } | undefined;
  let gitDir: unknown;
  try {
    const start = readRun(existingRecord(root, run)).events.find(
      (event) => event.type === 'run_start',
    );
    workspace = start?.data.workspace as typeof workspace;
    gitDir = (start?.data.workspaceIdentity as { gitDir?: unknown } | undefined)?.gitDir;
  } catch {
    throw refuse();
  }
  if (typeof workspace?.id !== 'string' || typeof workspace.base !== 'string') throw refuse();
  try {
    // Git on the worktree is pinned to the directory recorded at run start (ADR 0063).
    return openWorkspace(
      root,
      workspace.id,
      workspace.base,
      typeof gitDir === 'string' ? gitDir : undefined,
    ).path;
  } catch {
    throw refuse();
  }
}

/** Reads and validates root's contract and computes what the human is asked to confirm. */
export function prepareHumanVerb(root: string, request: HumanRequest): PreparedHumanVerb {
  const identity = repositoryIdentity(root);
  const run = request.verb === 'answer' ? request.run : undefined;
  const contractRoot = run === undefined ? identity.path : runWorktree(identity.path, run);
  const { contract, sources } = readContract(contractRoot);
  const base = { root: identity.path, contractRoot, identity, sources };
  if (request.verb === 'accept' || request.verb === 'reject') {
    const index = findIndex(contract.requirements, request.id, /^REQ-[0-9]{3,}$/);
    const requirement = contract.requirements[index]!;
    const decision = request.verb === 'accept' ? 'accepted' : 'rejected';
    const sha256 = requirementHash(requirement);
    const expected = contract.requirements.map((item, at) =>
      at === index ? { ...item, status: decision } : item,
    );
    const edit =
      requirement.status === decision
        ? undefined
        : {
            key: 'requirements' as const,
            text: editContract(
              sources,
              'requirements',
              'requirements',
              index,
              { status: decision },
              expected,
            ),
          };
    const bound = requirementContent(requirement);
    const context = {
      status: requirement.status,
      source: requirement.source,
      as_of: requirement.as_of,
      author: requirement.author,
      confidence: requirement.confidence,
    };
    return {
      ...base,
      kind: 'requirement',
      id: requirement.id,
      decision,
      sha256,
      ...(edit ? { edit } : {}),
      display: display(
        identity,
        `${request.verb} requirement ${requirement.id}: sets status ${decision} in ${CONTRACT_DIR}/${CONTRACT_FILES.requirements} (now ${requirement.status})`,
        fieldLines(bound),
        fieldLines(context),
        sha256,
        [bound, context],
      ),
      prompt: escapeText(
        `${request.verb === 'accept' ? 'Accept' : 'Reject'} ${requirement.id} as shown? [y/N] `,
      ),
    };
  }
  if (request.verb === 'answer') {
    const index = findIndex(contract.openQuestions, request.id, /^OQ-[0-9]{3,}$/);
    if (
      typeof request.answer !== 'string' ||
      !/\S/.test(request.answer) ||
      request.answer.length > MAX_ANSWER
    )
      throw codedError('TUIG_E_USAGE', 'The answer must be 1 to 4000 characters of text.');
    const question = contract.openQuestions[index]!;
    const answered = { ...question, status: 'answered' as const, answer: request.answer };
    const sha256 = answerHash(answered);
    const expected = contract.openQuestions.map((item, at) => (at === index ? answered : item));
    const edit =
      question.status === 'answered' && question.answer === request.answer
        ? undefined
        : {
            key: 'openQuestions' as const,
            text: editContract(
              sources,
              'openQuestions',
              'questions',
              index,
              { status: 'answered', answer: request.answer },
              expected,
            ),
          };
    const bound = questionContent(answered);
    const context = {
      status: question.status,
      source: question.source,
      as_of: question.as_of,
      author: question.author,
    };
    return {
      ...base,
      kind: 'question',
      id: question.id,
      decision: 'answered',
      sha256,
      ...(edit ? { edit } : {}),
      display: display(
        identity,
        `answer question ${question.id}: sets status answered and the answer below in ${
          run === undefined
            ? CONTRACT_DIR + '/' + CONTRACT_FILES.openQuestions
            : `the worktree contract of run ${literal(run)} (${literal(contractRoot)})`
        } (now ${question.status})`,
        fieldLines(bound),
        fieldLines(context),
        sha256,
        [bound, context],
      ),
      prompt: escapeText(`Record this answer to ${question.id}? [y/N] `),
    };
  }
  if (request.verb !== 'approve' || !Object.hasOwn(GATES, request.gate))
    throw codedError('TUIG_E_USAGE', 'Gate must be G1, G2, G3 or G4.');
  const gate = request.gate as GateId;
  const sha256 = gateHash(gate, contract);
  const state = { gate, contract: contractState(contract) };
  return {
    ...base,
    kind: 'gate',
    id: gate,
    decision: 'approved',
    sha256,
    display: display(
      identity,
      `approve gate ${gate} (${GATES[gate]}) for the contract state below; any later contract change makes the approval stale`,
      JSON.stringify(state, null, 2)
        .split('\n')
        .map((line) => '  ' + line),
      [],
      sha256,
      state,
    ),
    prompt: escapeText(`Approve ${gate} (${GATES[gate]}) for this contract state? [y/N] `),
  };
}

export function replaceFile(dir: string, name: string, text: string | Uint8Array): void {
  const temp = join(dir, '.' + name + '.' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    // On Windows a concurrent reader can briefly block the replacement (windowsBusy).
    retryWindowsBusy(() => renameSync(temp, join(dir, name)));
  } catch {
    rmSync(temp, { force: true });
    throw codedError(
      'TUIG_E_CONTRACT_WRITE',
      `${CONTRACT_DIR}/${name} could not be replaced after the receipt was recorded.`,
    );
  }
}

/** Refuses text over the loader's per-file limit, so a write never makes the contract unreadable. */
export function checkContractSize(name: string, text: string): void {
  if (Buffer.byteLength(text, 'utf8') > MAX_CONTRACT_FILE_BYTES)
    throw codedError(
      'TUIG_E_CONTRACT_TOO_LARGE',
      `${CONTRACT_DIR}/${name} would exceed 1 MiB; nothing was written.`,
    );
}

/**
 * Commits a confirmed verb as one unit under the user-level receipt lock (ADR 0051): re-checks the
 * repository and contract against what the human saw, checks every new file size, then writes
 * the receipt (verified by re-reading), the contract edit and the progress.log event, read fresh
 * under the lock. A refusal before the receipt writes nothing. A failure after it leaves the
 * receipt as the authority; repeating the verb completes the edit and event.
 */
export function commitHumanVerb(
  prepared: PreparedHumanVerb,
  options: {
    via: ReceiptVia;
    author: string;
    file: string;
    at?: string;
    lock?: ReceiptLockOptions;
  },
): HumanVerbResult {
  const lock = options.lock ?? {};
  return withReceiptLock(options.file, lock, () => {
    const changed = () => codedError('TUIG_E_CONTRACT_CHANGED');
    if (!sameRepository(repositoryIdentity(prepared.root), prepared.identity)) throw changed();
    let current: ContractSources;
    try {
      current = readContract(prepared.contractRoot).sources;
    } catch {
      throw changed();
    }
    for (const key of Object.keys(CONTRACT_FILES) as ContractFileKey[])
      if (key !== 'progress' && current[key] !== prepared.sources[key]) throw changed();
    const receipt = newReceipt(
      {
        kind: prepared.kind,
        id: prepared.id,
        decision: prepared.decision,
        sha256: prepared.sha256,
        repository: prepared.identity,
        author: options.author,
        via: options.via,
      },
      options.at,
    );
    const progressEvent = progressLine(receipt);
    // progress.log as it stands now, under the lock, so no other verb's event is lost.
    const progress = current.progress + progressEvent + '\n';
    // Every size is checked before anything is written (ADR 0051).
    if (prepared.edit) checkContractSize(CONTRACT_FILES[prepared.edit.key], prepared.edit.text);
    checkContractSize(CONTRACT_FILES.progress, progress);
    const writeReceipt = stageReceipts([receipt], options.file, lock);
    // A receipt that is not stored stops the verb here, before the contract is edited.
    writeReceipt();
    const dir = join(prepared.contractRoot, ...CONTRACT_DIR.split('/'));
    let changedFile: string | null = null;
    if (prepared.edit) {
      replaceFile(dir, CONTRACT_FILES[prepared.edit.key], prepared.edit.text);
      changedFile = CONTRACT_DIR + '/' + CONTRACT_FILES[prepared.edit.key];
    }
    replaceFile(dir, CONTRACT_FILES.progress, progress);
    return { receipt, changedFile, progressEvent };
  });
}

/**
 * The progress.log event for a receipt: `<at> <human author> decision human-receipt <decision>
 * <id> sha256=<hex> via=<interactive|TUIG_HUMAN_CI> receipt=<uuid>`. It is a readable trail only;
 * the user-level receipt is the authority.
 */
export function progressLine(receipt: Receipt): string {
  return [
    receipt.at,
    receipt.author,
    'decision',
    'human-receipt',
    receipt.decision,
    receipt.id,
    'sha256=' + receipt.sha256,
    'via=' + receipt.via,
    'receipt=' + receipt.receipt,
  ].join(' ');
}

export type GateState = {
  gate: GateId;
  name: string;
  status: 'approved' | 'stale' | 'missing';
  /** sha256 of the current contract state for this gate. */
  sha256: string;
  approval?: { at: string; author: string; via: ReceiptVia; sha256: string };
};

/** Read-only gate query: the latest approval in this repository against the current contract. */
export function gateStatus(contract: Contract, store: ReceiptStore): GateState[] {
  if (store.problem !== undefined || store.identity === undefined)
    throw codedError('TUIG_E_RECEIPT', 'Receipts cannot be verified: ' + store.problem);
  const identity = store.identity;
  return (Object.keys(GATES) as GateId[]).map((gate) => {
    const sha256 = gateHash(gate, contract);
    const latest = store.receipts
      .filter(
        (receipt) =>
          receipt.kind === 'gate' &&
          receipt.id === gate &&
          receipt.decision === 'approved' &&
          sameRepository(receipt.repository, identity),
      )
      .at(-1);
    return {
      gate,
      name: GATES[gate],
      status: !latest ? 'missing' : latest.sha256 === sha256 ? 'approved' : 'stale',
      sha256,
      ...(latest
        ? {
            approval: {
              at: latest.at,
              author: latest.author,
              via: latest.via,
              sha256: latest.sha256,
            },
          }
        : {}),
    };
  });
}

/** True when gate has a current human approval for root's contract. Never throws. */
export function gateApproved(root: string, gate: GateId, store: ReceiptStore): boolean {
  try {
    const { contract } = readContract(root);
    return gateStatus(contract, store).some(
      (state) => state.gate === gate && state.status === 'approved',
    );
  } catch {
    return false;
  }
}
