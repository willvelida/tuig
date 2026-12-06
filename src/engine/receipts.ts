import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { CLI_NAME } from '../cli/name.js';
import { codedError } from '../cli/errors.js';
import { loadContract, type Contract, type OpenQuestion, type Requirement } from './contract.js';
import { repositoryIdentity } from './repository-state.js';

/**
 * Human receipts (ADR 0051). A receipt is the only evidence that a human accepted or rejected a
 * requirement, answered an open question or approved a gate. Receipts live in user-level state
 * beside trust (ADR 0018, ADR 0019), never in the repository, and are bound to the repository
 * identity and a sha256 of the exact content the human saw.
 */
export type RepositoryIdentity = { path: string; rootCommits: string[] };
export const GATES = {
  G1: 'scope',
  G2: 'ambiguity resolved',
  G3: 'plan approved',
  G4: 'result review',
} as const;
export type GateId = keyof typeof GATES;
export const RECEIPT_KINDS = {
  requirement: ['accepted', 'rejected'],
  question: ['answered'],
  gate: ['approved'],
} as const;
export type ReceiptKind = keyof typeof RECEIPT_KINDS;
export type ReceiptDecision = (typeof RECEIPT_KINDS)[ReceiptKind][number];
/** interactive: confirmed with `y` at a terminal. TUIG_HUMAN_CI: the explicit non-interactive opt-in. */
export type ReceiptVia = 'interactive' | 'TUIG_HUMAN_CI';
export type Receipt = {
  receipt: string;
  kind: ReceiptKind;
  id: string;
  decision: ReceiptDecision;
  sha256: string;
  repository: RepositoryIdentity;
  author: string;
  via: ReceiptVia;
  at: string;
};
/** What the gate compares against: the receipts and the identity of the main repository. */
export type ReceiptStore = {
  identity: RepositoryIdentity | undefined;
  receipts: readonly Receipt[];
  /** Set when the store or the identity could not be read; every receipt check then fails. */
  problem?: string;
};

const SCHEMA_VERSION = 1;
const MAX_STORE_BYTES = 16 * 1024 * 1024;
const ID_PATTERN: Record<ReceiptKind, RegExp> = {
  requirement: /^REQ-[0-9]{3,}$/,
  question: /^OQ-[0-9]{3,}$/,
  gate: /^G[1-4]$/,
};
const AUTHOR = /^human:[A-Za-z0-9._-]{1,64}$/;

export function receiptFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), CLI_NAME, 'receipts.json');
}

/** The local account name as a progress.log actor: `human:<name>`. */
export function humanAuthor(): string {
  let name = '';
  try {
    name = userInfo().username;
  } catch {
    // Accounts without a user database entry fall back below.
  }
  name = name.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64);
  return 'human:' + (name || 'unknown');
}

/** JSON with object keys sorted at every level, so equal content always hashes equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key]))
        .join(',') +
      '}'
    );
  }
  return JSON.stringify(value);
}
const sha256 = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');

/** Status and the provenance fields are not part of the reviewed content (ADR 0051). */
const UNHASHED = new Set(['status', 'source', 'as_of', 'author', 'confidence']);
const content = (item: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(item).filter(([key]) => !UNHASHED.has(key)));

/** The fields a requirement receipt binds: every field except status and provenance. */
export function requirementContent(requirement: Requirement): Record<string, unknown> {
  return content(requirement);
}
export function requirementHash(requirement: Requirement): string {
  return sha256({ receipt: 'tuig-requirement-v1', content: requirementContent(requirement) });
}
/** The fields an answer receipt binds: id, question, answer and links; not status or provenance. */
export function questionContent(question: OpenQuestion): Record<string, unknown> {
  return content(question);
}
export function answerHash(question: OpenQuestion): string {
  return sha256({ receipt: 'tuig-answer-v1', content: questionContent(question) });
}
/** What a gate approval covers: the contract without harness-owned fields and the progress log. */
export function contractState(contract: Contract): Record<string, unknown> {
  return {
    brief: contract.brief,
    requirements: contract.requirements,
    acceptance: contract.acceptance.map((criterion) =>
      Object.fromEntries(
        Object.entries(criterion).filter(([key]) => key !== 'passes' && key !== 'agent_claims'),
      ),
    ),
    assumptions: contract.assumptions,
    openQuestions: contract.openQuestions,
  };
}
export function gateHash(gate: GateId, contract: Contract): string {
  return sha256({ receipt: 'tuig-gate-v1', gate, contract: contractState(contract) });
}

export function sameRepository(a: RepositoryIdentity, b: RepositoryIdentity): boolean {
  return (
    a.path === b.path &&
    a.rootCommits.length === b.rootCommits.length &&
    [...a.rootCommits].sort().every((commit, index) => commit === [...b.rootCommits].sort()[index])
  );
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
function validReceipt(value: unknown): value is Receipt {
  if (!object(value)) return false;
  const keys = ['receipt', 'kind', 'id', 'decision', 'sha256', 'repository', 'author', 'via', 'at'];
  if (Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key)))
    return false;
  const kind = value.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(RECEIPT_KINDS, kind)) return false;
  const repository = value.repository;
  return (
    typeof value.receipt === 'string' &&
    /^[0-9a-f-]{36}$/.test(value.receipt) &&
    typeof value.id === 'string' &&
    ID_PATTERN[kind as ReceiptKind].test(value.id) &&
    (RECEIPT_KINDS[kind as ReceiptKind] as readonly unknown[]).includes(value.decision) &&
    typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256) &&
    object(repository) &&
    Object.keys(repository).length === 2 &&
    typeof repository.path === 'string' &&
    repository.path.length > 0 &&
    Array.isArray(repository.rootCommits) &&
    repository.rootCommits.length > 0 &&
    repository.rootCommits.every((commit) => typeof commit === 'string' && commit.length > 0) &&
    typeof value.author === 'string' &&
    AUTHOR.test(value.author) &&
    (value.via === 'interactive' || value.via === 'TUIG_HUMAN_CI') &&
    typeof value.at === 'string' &&
    !Number.isNaN(Date.parse(value.at))
  );
}

/** Every receipt in file, in the order written. Missing means none; anything unusable throws. */
export function readReceipts(file = receiptFile()): Receipt[] {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw codedError('TUIG_E_RECEIPT', 'User receipt state cannot be read.');
  }
  if (stat.isSymbolicLink() || !stat.isFile())
    throw codedError('TUIG_E_RECEIPT', 'User receipt state must be a regular file, not a symlink.');
  if (stat.size > MAX_STORE_BYTES)
    throw codedError('TUIG_E_RECEIPT', 'User receipt state exceeds 16 MiB.');
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw codedError('TUIG_E_RECEIPT', 'User receipt state is unreadable or invalid JSON.');
  }
  if (
    !object(value) ||
    value.schema_version !== SCHEMA_VERSION ||
    Object.keys(value).length !== 2 ||
    !Array.isArray(value.receipts) ||
    !value.receipts.every(validReceipt)
  )
    throw codedError('TUIG_E_RECEIPT', 'User receipt state has an invalid format.');
  return value.receipts;
}

/** Lock timing for appendReceipts. Production uses the defaults; tests shorten them. */
export type ReceiptLockOptions = {
  /** How long to wait for a live lock before TUIG_E_RECEIPT_LOCKED. Default 10 s. */
  timeoutMs?: number;
  /** A lock is only ever considered stale once it is at least this old. Default 30 s. */
  staleMs?: number;
  /** Test seam: runs after the rename and before the store is re-read for verification. */
  onWritten?: () => void;
  /** Test seam: runs once, the first time the lock is found held by someone else. */
  onBusy?: () => void;
};
type LockOwner = { pid: number; host: string; token: string };
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const MAX_LOCK_BYTES = 4096;

export function receiptLockFile(file = receiptFile()): string {
  return file + '.lock';
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Windows refuses to open, replace or delete a file while it is being deleted or another process
 * holds it open without delete sharing (a concurrent reader, the indexer or antivirus), and
 * reports EPERM, EACCES or EBUSY. These clear by themselves. Elsewhere they are real errors.
 */
export function windowsBusy(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
}

/**
 * Runs a filesystem step, repeating it while Windows reports the file busy (windowsBusy), for at
 * most `limitMs` (default 2 s). Any other error, or a busy file past the limit, is thrown.
 */
export function retryWindowsBusy<T>(
  body: () => T,
  limitMs = 2000,
  platform: NodeJS.Platform = process.platform,
): T {
  const deadline = Date.now() + limitMs;
  let delay = 5;
  for (;;) {
    try {
      return body();
    } catch (error) {
      if (!windowsBusy(error, platform) || Date.now() >= deadline) throw error;
      sleep(delay);
      delay = Math.min(delay * 2, 100);
    }
  }
}

/** Creates path exclusively (O_EXCL, never through a symlink) holding owner. False if it exists. */
function createExclusive(path: string, owner: LockOwner): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows reports a lock that is being deleted as EPERM or EACCES: treat it as held.
    if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
      return false;
    throw codedError('TUIG_E_RECEIPT', 'The receipt lock cannot be created.');
  }
  try {
    writeSync(fd, JSON.stringify(owner));
  } catch {
    closeSync(fd);
    rmSync(path, { force: true });
    throw codedError('TUIG_E_RECEIPT', 'The receipt lock cannot be written.');
  }
  closeSync(fd);
  return true;
}

type LockState =
  | { state: 'absent' }
  | { state: 'held'; owner: LockOwner | undefined; ageMs: number; text: string };

/**
 * The lock as it stands. A symlink or any other non-regular file is refused, never followed.
 * On Windows a lock that is being deleted, or is briefly open elsewhere, cannot be read
 * (windowsBusy): it counts as held by an unknown owner and is never stale, so the caller waits.
 * `strict` rethrows that case instead, for the owner's own release.
 */
function inspectLock(path: string, strict = false): LockState {
  const busy = (error: unknown): LockState => {
    if (strict) throw error;
    return { state: 'held', owner: undefined, ageMs: 0, text: '' };
  };
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    if (windowsBusy(error)) return busy(error);
    throw codedError('TUIG_E_RECEIPT', 'The receipt lock cannot be read.');
  }
  if (stat.isSymbolicLink() || !stat.isFile())
    throw codedError('TUIG_E_RECEIPT', 'The receipt lock must be a regular file, not a symlink.');
  let text = '';
  if (stat.size <= MAX_LOCK_BYTES) {
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
      if (windowsBusy(error)) return busy(error);
      throw codedError('TUIG_E_RECEIPT', 'The receipt lock cannot be read.');
    }
  }
  let owner: LockOwner | undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (
      object(value) &&
      Number.isSafeInteger(value.pid) &&
      (value.pid as number) > 0 &&
      typeof value.host === 'string' &&
      typeof value.token === 'string'
    )
      owner = { pid: value.pid as number, host: value.host, token: value.token };
  } catch {
    // An empty or partly written lock has no owner.
  }
  return { state: 'held', owner, ageMs: Date.now() - stat.mtimeMs, text };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Stale-lock policy (ADR 0051): a lock is stale only when it is at least staleMs old and either
 * has no readable owner, or its owner is on this host and that process no longer exists. A lock
 * from another host, or whose process is alive, is never removed. Removal happens only while
 * holding the exclusive break file, after re-reading the lock and finding it unchanged, so a
 * live lock created in the meantime is never deleted.
 */
function stale(lock: LockState, staleMs: number): boolean {
  if (lock.state !== 'held' || lock.ageMs < staleMs) return false;
  if (!lock.owner) return true;
  return lock.owner.host === hostname() && !processAlive(lock.owner.pid);
}

function breakStaleLock(path: string, seen: LockState & { state: 'held' }, staleMs: number): void {
  const breaker = path + '.break';
  const owner = { pid: process.pid, host: hostname(), token: randomUUID() };
  if (!createExclusive(breaker, owner)) return;
  try {
    const now = inspectLock(path);
    if (now.state === 'held' && now.text === seen.text && stale(now, staleMs))
      retryWindowsBusy(() => rmSync(path, { force: true }));
  } finally {
    retryWindowsBusy(() => rmSync(breaker, { force: true }));
  }
}

const safeHost = (host: string) => (/^[A-Za-z0-9._-]{1,253}$/.test(host) ? host : 'unknown');

/**
 * Runs body while holding the exclusive user-level receipt lock beside file; always releases it.
 * One lock serialises every receipt write and every complete human-verb commit (the receipt,
 * the contract edit and the progress.log event), across all repositories (ADR 0051).
 */
export function withReceiptLock<T>(file: string, options: ReceiptLockOptions, body: () => T): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const path = receiptLockFile(file);
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const owner: LockOwner = { pid: process.pid, host: hostname(), token: randomUUID() };
  const deadline = Date.now() + timeoutMs;
  let delay = 5;
  let busy = false;
  for (;;) {
    if (createExclusive(path, owner)) break;
    if (!busy) {
      busy = true;
      options.onBusy?.();
    }
    let lock = inspectLock(path);
    if (lock.state === 'held' && stale(lock, staleMs)) {
      breakStaleLock(path, lock, staleMs);
      if (createExclusive(path, owner)) break;
      lock = inspectLock(path);
    }
    if (Date.now() >= deadline) {
      const holder =
        lock.state !== 'held'
          ? 'another process'
          : lock.owner
            ? `process ${lock.owner.pid} on host ${safeHost(lock.owner.host)}`
            : 'an unknown process';
      const stuck =
        lock.state === 'held' && stale(lock, staleMs)
          ? ` The lock is stale but ${path}.break exists, so it was not removed.`
          : '';
      throw codedError(
        'TUIG_E_RECEIPT_LOCKED',
        `User receipt state is locked by ${holder}; nothing was written. Lock: ${path}.${stuck}`,
      );
    }
    sleep(Math.min(delay + Math.random() * delay, Math.max(1, deadline - Date.now())));
    delay = Math.min(delay * 2, 200);
  }
  try {
    return body();
  } finally {
    try {
      // Read and remove our own lock; on Windows a reader can briefly hold it (windowsBusy).
      retryWindowsBusy(() => {
        const lock = inspectLock(path, true);
        if (lock.state === 'held' && lock.owner?.token === owner.token)
          rmSync(path, { force: true });
      });
    } catch {
      // A lock replaced by something else is not ours to remove.
    }
  }
}

/**
 * Call only while holding withReceiptLock. Reads the store, appends receipts and serialises the
 * result. If that would exceed the 16 MiB read limit it refuses (TUIG_E_RECEIPT_TOO_LARGE)
 * before anything is written, so existing receipts stay readable. Returns the write step: an
 * atomic replacement, then a re-read that fails closed (TUIG_E_RECEIPT_UNVERIFIED) if any new
 * receipt is missing.
 */
export function stageReceipts(
  receipts: readonly Receipt[],
  file: string,
  options: ReceiptLockOptions = {},
): () => void {
  if (!receipts.every(validReceipt))
    throw codedError('TUIG_E_RECEIPT', 'Refusing invalid receipt.');
  const value = { schema_version: SCHEMA_VERSION, receipts: [...readReceipts(file), ...receipts] };
  const text = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(text, 'utf8') > MAX_STORE_BYTES)
    throw codedError(
      'TUIG_E_RECEIPT_TOO_LARGE',
      `Recording the receipt would make user receipt state exceed 16 MiB; nothing was written. Store: ${file}`,
    );
  return () => {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
      // On Windows a concurrent reader can briefly block the replacement (windowsBusy).
      retryWindowsBusy(() => renameSync(temp, file));
    } catch {
      rmSync(temp, { force: true });
      throw codedError('TUIG_E_RECEIPT', 'User receipt state cannot be written.');
    }
    options.onWritten?.();
    let stored: Receipt[];
    try {
      stored = readReceipts(file);
    } catch {
      throw codedError('TUIG_E_RECEIPT_UNVERIFIED');
    }
    const written = new Set(stored.map((receipt) => canonicalJson(receipt)));
    if (!receipts.every((receipt) => written.has(canonicalJson(receipt))))
      throw codedError('TUIG_E_RECEIPT_UNVERIFIED');
  };
}

/**
 * Appends receipts with an atomic replacement that keeps every existing entry. The read, size
 * check, append and rename run under the exclusive lock, and the store is re-read afterwards: if
 * any new receipt is missing the call fails closed (TUIG_E_RECEIPT_UNVERIFIED).
 */
export function appendReceipts(
  receipts: readonly Receipt[],
  file = receiptFile(),
  options: ReceiptLockOptions = {},
): void {
  if (!receipts.every(validReceipt))
    throw codedError('TUIG_E_RECEIPT', 'Refusing invalid receipt.');
  withReceiptLock(file, options, () => stageReceipts(receipts, file, options)());
}

/** The receipts and identity the gate checks root's contract against. Never throws. */
export function loadReceiptStore(root: string, file = receiptFile()): ReceiptStore {
  let identity: RepositoryIdentity | undefined;
  try {
    identity = repositoryIdentity(root);
  } catch {
    return { identity, receipts: [], problem: 'the repository identity could not be read' };
  }
  try {
    return { identity, receipts: readReceipts(file) };
  } catch {
    return { identity, receipts: [], problem: 'the user receipt state is unreadable or invalid' };
  }
}

export function newReceipt(
  fields: Pick<Receipt, 'kind' | 'id' | 'decision' | 'sha256' | 'repository' | 'author' | 'via'>,
  at = new Date().toISOString(),
): Receipt {
  return {
    receipt: randomUUID(),
    kind: fields.kind,
    id: fields.id,
    decision: fields.decision,
    sha256: fields.sha256,
    repository: { path: fields.repository.path, rootCommits: [...fields.repository.rootCommits] },
    author: fields.author,
    via: fields.via,
    at,
  };
}

/** Receipts for every accepted requirement and answered question in contract, as they stand. */
export function receiptsForContract(
  contract: Contract,
  repository: RepositoryIdentity,
  options: { author?: string; via?: ReceiptVia; at?: string } = {},
): Receipt[] {
  const common = {
    repository,
    author: options.author ?? humanAuthor(),
    via: options.via ?? 'TUIG_HUMAN_CI',
  };
  return [
    ...contract.requirements
      .filter((requirement) => requirement.status === 'accepted')
      .map((requirement) =>
        newReceipt(
          {
            ...common,
            kind: 'requirement',
            id: requirement.id,
            decision: 'accepted',
            sha256: requirementHash(requirement),
          },
          options.at,
        ),
      ),
    ...contract.openQuestions
      .filter((question) => question.status === 'answered')
      .map((question) =>
        newReceipt(
          {
            ...common,
            kind: 'question',
            id: question.id,
            decision: 'answered',
            sha256: answerHash(question),
          },
          options.at,
        ),
      ),
  ];
}

/**
 * Seeds receipts for root's contract as it stands: every accepted requirement and answered
 * question. For test fixtures and for a human adopting receipts on an existing reviewed contract.
 * Not a CLI verb and never an agent tool. A missing or invalid contract records nothing.
 */
export function recordContractReceipts(
  root: string,
  options: { file?: string; author?: string; via?: ReceiptVia } = {},
): number {
  let contract: Contract;
  try {
    contract = loadContract(root);
  } catch {
    return 0;
  }
  const receipts = receiptsForContract(contract, repositoryIdentity(root), options);
  if (receipts.length) appendReceipts(receipts, options.file ?? receiptFile());
  return receipts.length;
}
