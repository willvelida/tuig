import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { Ajv, type ValidateFunction } from 'ajv';
import { parseDocument } from 'yaml';
import { codedError } from '../cli/errors.js';
import {
  ACCEPTANCE_SCHEMA,
  ASSUMPTIONS_SCHEMA,
  OPEN_QUESTIONS_SCHEMA,
  REQUIREMENTS_SCHEMA,
} from './contract-schemas.js';

export const CONTRACT_DIR = '.tuig/contract';
/** D6: MADR decision records for a consumer contract live beside, not inside, the contract. */
export const DECISIONS_DIR = '.tuig/decisions';
export const CONTRACT_FILES = {
  brief: 'brief.md',
  requirements: 'requirements.yaml',
  acceptance: 'acceptance.json',
  assumptions: 'assumptions.yaml',
  openQuestions: 'open-questions.yaml',
  progress: 'progress.log',
} as const;
export type ContractFileKey = keyof typeof CONTRACT_FILES;
export type ContractSources = Record<ContractFileKey, string>;
export const MAX_CONTRACT_FILE_BYTES = 1024 * 1024;
export const BRIEF_SECTIONS = ['Goal', 'Scope', 'Out of scope', 'Decisions'] as const;
export const PROGRESS_EVENTS = [
  'note',
  'started',
  'completed',
  'blocked',
  'decision',
  'check',
  'question',
] as const;

export type ReviewStatus = 'proposed' | 'accepted' | 'rejected';
type Provenance = {
  source: string;
  as_of: string;
  author: string;
  supersedes?: string[];
};
export type Requirement = Provenance & {
  id: string;
  title: string;
  statement: string;
  status: ReviewStatus;
  confidence: 'high' | 'medium' | 'low';
  rationale?: string;
  decisions?: string[];
  /** ADR 0049: absent means small. EARS wording is required only for accepted feature-sized items. */
  size?: 'feature' | 'small';
};
export type AgentClaim = {
  passes: boolean;
  note: string;
  as_of: string;
  author: string;
  inferential: true;
};
export type AcceptanceCriterion = {
  id: string;
  requirements: string[];
  description: string;
  checks: string[];
  /** Harness-only (ADR 0048). */
  passes: boolean;
  agent_claims?: AgentClaim[];
};
export type Assumption = Provenance & {
  id: string;
  statement: string;
  status: ReviewStatus;
  confidence: 'high' | 'medium' | 'low';
};
export type OpenQuestion = Provenance & {
  id: string;
  question: string;
  status: 'open' | 'answered' | 'withdrawn';
  answer?: string;
  related?: string[];
  confidence?: 'high' | 'medium' | 'low';
};
export type Brief = { title: string; sections: Record<string, string> };
export type ProgressEntry = {
  at: string;
  actor: string;
  event: (typeof PROGRESS_EVENTS)[number];
  message: string;
};
export type Contract = {
  brief: Brief;
  requirements: Requirement[];
  acceptance: AcceptanceCriterion[];
  assumptions: Assumption[];
  openQuestions: OpenQuestion[];
  progress: ProgressEntry[];
};
/** duplicateId is set when the issue is a repeated item ID, so the traceability gate can classify it. */
export type ContractIssue = { file: string; message: string; duplicateId?: string };

class ContractInvalid extends Error {
  constructor(readonly issues: ContractIssue[]) {
    super('invalid contract');
  }
}
const MAX_REPORTED = 5;
const clip = (value: string) => (value.length > 300 ? value.slice(0, 297) + '...' : value);
function contractError(issues: ContractIssue[]) {
  const shown = issues.slice(0, MAX_REPORTED).map((i) => clip(i.file + ': ' + i.message));
  const more = issues.length > MAX_REPORTED ? ` (+${issues.length - MAX_REPORTED} more)` : '';
  return Object.assign(
    codedError('TUIG_E_CONTRACT', 'Contract is invalid: ' + shown.join('; ') + more),
    { issues },
  );
}

let validators:
  | Record<'requirements' | 'acceptance' | 'assumptions' | 'openQuestions', ValidateFunction>
  | undefined;
function schemaValidators() {
  if (!validators) {
    const ajv = new Ajv({ strict: true, allErrors: true });
    validators = {
      requirements: ajv.compile(REQUIREMENTS_SCHEMA),
      acceptance: ajv.compile(ACCEPTANCE_SCHEMA),
      assumptions: ajv.compile(ASSUMPTIONS_SCHEMA),
      openQuestions: ajv.compile(OPEN_QUESTIONS_SCHEMA),
    };
  }
  return validators;
}

const normalise = (source: string) => source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

/** Safe YAML 1.2 core-schema parse: one document, unique keys, no aliases or custom tags. */
function parseYaml(file: string, source: string): unknown {
  const doc = parseDocument(source, {
    version: '1.2',
    schema: 'core',
    customTags: [],
    merge: false,
    uniqueKeys: true,
    strict: true,
    prettyErrors: false,
  });
  const problems = [...doc.errors, ...doc.warnings];
  if (problems.length)
    throw new ContractInvalid(problems.map((p) => ({ file, message: 'YAML ' + p.message })));
  try {
    return doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    throw new ContractInvalid([{ file, message: 'YAML ' + (error as Error).message }]);
  }
}

function parseJson(file: string, source: string): unknown {
  try {
    return JSON.parse(source);
  } catch (error) {
    throw new ContractInvalid([{ file, message: 'JSON ' + (error as Error).message }]);
  }
}

function checkSchema<T>(
  key: 'requirements' | 'acceptance' | 'assumptions' | 'openQuestions',
  value: unknown,
  list: string,
): T[] {
  const file = CONTRACT_FILES[key];
  const validate = schemaValidators()[key];
  if (!validate(value))
    throw new ContractInvalid(
      (validate.errors ?? []).map((e) => ({
        file,
        message: (e.instancePath || '/') + ' ' + (e.message ?? 'is invalid'),
      })),
    );
  const items = (value as Record<string, T[]>)[list] as T[];
  const seen = new Set<string>();
  const issues: ContractIssue[] = [];
  items.forEach((item, index) => {
    const itemId = (item as { id: string }).id;
    if (seen.has(itemId))
      issues.push({
        file,
        message: `/${list}/${index}/id duplicates ${itemId}`,
        duplicateId: itemId,
      });
    seen.add(itemId);
  });
  if (issues.length) throw new ContractInvalid(issues);
  return items;
}

/** brief.md: `# Title`, then the BRIEF_SECTIONS level-2 headings once each, in order, non-empty. */
export function parseBrief(source: string): Brief {
  const file = CONTRACT_FILES.brief;
  const lines = normalise(source).split('\n');
  const issues: ContractIssue[] = [];
  const first = lines.findIndex((line) => line.trim() !== '');
  const title = first >= 0 ? /^# (\S.*)$/.exec(lines[first] as string)?.[1]?.trim() : undefined;
  if (!title) issues.push({ file, message: 'must start with a "# <title>" heading' });
  const sections: Record<string, string> = {};
  const order: string[] = [];
  let current: string | undefined;
  let fence: string | undefined;
  for (const line of lines.slice(first + 1)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length)))
      fence = fence ? undefined : marker;
    const heading = fence || marker ? undefined : /^## (\S.*)$/.exec(line)?.[1]?.trim();
    if (!fence && !marker && /^# /.test(line))
      issues.push({ file, message: 'must contain exactly one level-1 heading' });
    if (heading !== undefined) {
      if (Object.hasOwn(sections, heading))
        issues.push({ file, message: `duplicate section "## ${heading}"` });
      current = heading;
      sections[heading] = '';
      order.push(heading);
    } else if (current !== undefined) sections[current] += line + '\n';
  }
  for (const key of Object.keys(sections)) sections[key] = (sections[key] as string).trim();
  const required = order.filter((h) => (BRIEF_SECTIONS as readonly string[]).includes(h));
  for (const name of BRIEF_SECTIONS) {
    if (!Object.hasOwn(sections, name))
      issues.push({ file, message: `missing section "## ${name}"` });
    else if (!sections[name]) issues.push({ file, message: `section "## ${name}" is empty` });
  }
  if (
    BRIEF_SECTIONS.every((name) => required.includes(name)) &&
    required.some((name, index) => name !== BRIEF_SECTIONS[index])
  )
    issues.push({ file, message: 'sections must appear in order: ' + BRIEF_SECTIONS.join(', ') });
  if (issues.length) throw new ContractInvalid(issues);
  return { title: title as string, sections };
}

const PROGRESS_LINE = new RegExp(
  '^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]{1,3})?Z) ' +
    '((?:human|agent|harness):[A-Za-z0-9._-]+) (' +
    PROGRESS_EVENTS.join('|') +
    ') (\\S[^\\u0000-\\u001f\\u007f]{0,999})$',
);

/** progress.log: append-only `<UTC timestamp> <actor> <event> <message>` lines, LF-terminated. */
export function parseProgress(source: string): ProgressEntry[] {
  const file = CONTRACT_FILES.progress;
  const text = normalise(source);
  if (text === '') return [];
  const issues: ContractIssue[] = [];
  if (!text.endsWith('\n')) issues.push({ file, message: 'must end with a newline' });
  const entries: ProgressEntry[] = [];
  text
    .replace(/\n$/, '')
    .split('\n')
    .forEach((line, index) => {
      const match = PROGRESS_LINE.exec(line);
      const at = match?.[1];
      if (!match || !at || Number.isNaN(Date.parse(at)) || /\s$/.test(line)) {
        issues.push({
          file,
          message: `line ${index + 1} must be "<YYYY-MM-DDTHH:MM:SSZ> <human|agent|harness>:<name> <event> <message>"`,
        });
        return;
      }
      entries.push({
        at,
        actor: match[2] as string,
        event: match[3] as ProgressEntry['event'],
        message: match[4] as string,
      });
    });
  if (issues.length) throw new ContractInvalid(issues);
  return entries;
}

/** Pure validation of contract file contents. Throws TUIG_E_CONTRACT listing every file issue. */
export function parseContract(sources: ContractSources): Contract {
  const issues: ContractIssue[] = [];
  const attempt = <T>(key: ContractFileKey, parse: (source: string) => T): T | undefined => {
    const source = sources[key];
    if (typeof source !== 'string') {
      issues.push({ file: CONTRACT_FILES[key], message: 'is missing' });
      return undefined;
    }
    if (Buffer.byteLength(source, 'utf8') > MAX_CONTRACT_FILE_BYTES) {
      issues.push({ file: CONTRACT_FILES[key], message: 'exceeds 1 MiB' });
      return undefined;
    }
    try {
      return parse(normalise(source));
    } catch (error) {
      if (!(error instanceof ContractInvalid)) throw error;
      issues.push(...error.issues);
      return undefined;
    }
  };
  const yaml =
    <T>(key: 'requirements' | 'assumptions' | 'openQuestions', list: string) =>
    (source: string) =>
      checkSchema<T>(key, parseYaml(CONTRACT_FILES[key], source), list);
  const contract = {
    brief: attempt('brief', parseBrief),
    requirements: attempt('requirements', yaml<Requirement>('requirements', 'requirements')),
    acceptance: attempt('acceptance', (source) =>
      checkSchema<AcceptanceCriterion>(
        'acceptance',
        parseJson(CONTRACT_FILES.acceptance, source),
        'criteria',
      ),
    ),
    assumptions: attempt('assumptions', yaml<Assumption>('assumptions', 'assumptions')),
    openQuestions: attempt('openQuestions', yaml<OpenQuestion>('openQuestions', 'questions')),
    progress: attempt('progress', parseProgress),
  };
  if (issues.length) throw contractError(issues);
  return contract as Contract;
}

export type ContractFileReader = (path: string) => string;
const readUtf8: ContractFileReader = (path) => readFileSync(path, 'utf8');
const SYMLINK = 'must not be a symlink';
const failureCode = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : '';
};
const lstatOrUndefined = (path: string) => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};
/**
 * The directory entry of parent named `name`: the exact name when present, otherwise an entry
 * differing only in letter case, otherwise undefined. Comparing real entry names keeps contract
 * lookups case-sensitive on case-insensitive file systems, so every platform resolves the same
 * names. Throws when parent cannot be listed.
 */
export function entryNamed(parent: string, name: string): string | undefined {
  return matchEntry(readdirSync(parent), name);
}
const matchEntry = (entries: readonly string[], name: string) => {
  if (entries.includes(name)) return name;
  const lower = name.toLowerCase();
  return entries.find((entry) => entry.toLowerCase() === lower);
};
const caseMismatch = (name: string) => `must be named exactly ${name} (names are case-sensitive)`;
const notFound = (error: unknown) => {
  const code = (error as { code?: unknown })?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};
const isInside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

/**
 * Reads `.tuig/contract/` under root without writing, spawning or network access.
 * Symlinked `.tuig`, `.tuig/contract` or contract files are rejected so nothing outside root is read.
 * `readFile` is an internal seam for tests; callers should omit it.
 */
export function loadContract(root: string, readFile: ContractFileReader = readUtf8): Contract {
  return readContract(root, readFile).contract;
}

/** As loadContract, also returning the raw file text it validated (for reference scanning). */
export function readContract(
  root: string,
  readFile: ContractFileReader = readUtf8,
): { contract: Contract; sources: ContractSources } {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw codedError('TUIG_E_CONTRACT_MISSING');
  }
  const segments = CONTRACT_DIR.split('/');
  let dir = realRoot;
  for (const [index, segment] of segments.entries()) {
    const label = segments.slice(0, index + 1).join('/');
    let entry: string | undefined;
    try {
      entry = entryNamed(dir, segment);
    } catch (error) {
      if (notFound(error)) throw codedError('TUIG_E_CONTRACT_MISSING');
      throw contractError([{ file: label, message: 'could not be resolved' + failureCode(error) }]);
    }
    if (entry === undefined) throw codedError('TUIG_E_CONTRACT_MISSING');
    if (entry !== segment) throw contractError([{ file: label, message: caseMismatch(label) }]);
    dir = join(dir, segment);
    const stat = lstatOrUndefined(dir);
    if (stat?.isSymbolicLink()) throw contractError([{ file: label, message: SYMLINK }]);
    if (!stat?.isDirectory()) throw codedError('TUIG_E_CONTRACT_MISSING');
  }
  let realDir: string | undefined;
  try {
    realDir = realpathSync(dir);
  } catch (error) {
    throw contractError([
      { file: CONTRACT_DIR, message: 'could not be resolved' + failureCode(error) },
    ]);
  }
  if (!isInside(realRoot, realDir))
    throw contractError([{ file: CONTRACT_DIR, message: 'must be inside the repository root' }]);
  let entries: string[];
  try {
    entries = readdirSync(realDir);
  } catch (error) {
    throw contractError([
      { file: CONTRACT_DIR, message: 'could not be read' + failureCode(error) },
    ]);
  }
  const sources: Partial<ContractSources> = {};
  const issues: ContractIssue[] = [];
  for (const [key, name] of Object.entries(CONTRACT_FILES) as [ContractFileKey, string][]) {
    const entry = matchEntry(entries, name);
    if (entry === undefined) continue;
    if (entry !== name) {
      issues.push({ file: name, message: caseMismatch(name) });
      continue;
    }
    const path = join(realDir, name);
    const stat = lstatOrUndefined(path);
    if (!stat) continue;
    if (stat.isSymbolicLink()) issues.push({ file: name, message: SYMLINK });
    else if (!stat.isFile()) issues.push({ file: name, message: 'must be a regular file' });
    else if (stat.size > MAX_CONTRACT_FILE_BYTES)
      issues.push({ file: name, message: 'exceeds 1 MiB' });
    else {
      try {
        sources[key] = readFile(path);
      } catch (error) {
        issues.push({ file: name, message: 'could not be read' + failureCode(error) });
      }
    }
  }
  try {
    const contract = parseContract(sources as ContractSources);
    return { contract, sources: sources as ContractSources };
  } catch (error) {
    const known = (error as { issues?: ContractIssue[] }).issues;
    if (!issues.length || !known) throw error;
    const reported = new Set(issues.map((issue) => issue.file));
    throw contractError([...issues, ...known.filter((issue) => !reported.has(issue.file))]);
  }
}
