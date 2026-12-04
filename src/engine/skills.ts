import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isMap, isScalar, parseDocument } from 'yaml';
import { git } from './repository-state.js';
import { TEMPLATES } from './templates.js';

/**
 * Agent Skills (ADR 0054, ADR 0055): `SKILL.md` frontmatter validation, the sha256 skills lock
 * and drift detection. Every function here only reads; nothing applies an update.
 */
export const SKILLS_LOCK = '.tuig/skills.lock.json';
export const SKILLS_DIR = '.agents/skills';
/** Lowercase letters and digits in hyphen-separated runs: no leading, trailing or double hyphen. */
export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SKILL_LIMITS = { name: 64, description: 1024, compatibility: 500, bytes: 65536 };
/** Frontmatter fields defined by the Agent Skills format; anything else is rejected. */
const FIELDS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);

export type Skill = { name: string; description: string; body: string };
export type SkillLockEntry = { name: string; templateVersion: number; sha256: string };
export type SkillLock = { schema_version: 1; skills: SkillLockEntry[] };

export const skillPath = (name: string): string => SKILLS_DIR + '/' + name + '/SKILL.md';

/** sha256 over the LF-normalised bytes: every CR immediately before an LF is dropped. */
export function skillHash(content: string | Buffer): string {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
  const kept: number[] = [];
  for (let i = 0; i < bytes.length; i++)
    if (!(bytes[i] === 0x0d && bytes[i + 1] === 0x0a)) kept.push(bytes[i]!);
  return createHash('sha256').update(Buffer.from(kept)).digest('hex');
}

const length = (value: string): number => Array.from(value).length;

/** True for a YAML mapping node whose keys are all string scalars (`1: x` has a number key). */
const stringKeys = (node: unknown): boolean =>
  isMap(node) &&
  node.items.every((pair) => isScalar(pair.key) && typeof pair.key.value === 'string');

/** Validates one `SKILL.md` in the Agent Skills format; `directory` is its parent folder name. */
export function parseSkill(
  content: string,
  directory: string,
): { skill: Skill; errors: [] } | { skill?: undefined; errors: string[] } {
  const text = content.replaceAll('\r\n', '\n');
  if (Buffer.byteLength(text) > SKILL_LIMITS.bytes)
    return { errors: ['SKILL.md is larger than ' + SKILL_LIMITS.bytes + ' bytes.'] };
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!match) return { errors: ['SKILL.md must start with YAML frontmatter between --- lines.'] };
  const document = parseDocument(match[1]!, { uniqueKeys: true, prettyErrors: false });
  const value: unknown = document.errors.length ? undefined : document.toJS();
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { errors: ['Frontmatter must be a YAML mapping.'] };
  const fields = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(fields))
    if (!FIELDS.has(key)) errors.push('Unknown frontmatter field: ' + key + '.');
  const { name, description, compatibility, license, metadata } = fields;
  const allowedTools = fields['allowed-tools'];
  if (typeof name !== 'string' || !name) errors.push('name is required.');
  else {
    if (length(name) > SKILL_LIMITS.name)
      errors.push('name is longer than ' + SKILL_LIMITS.name + ' characters.');
    if (!SKILL_NAME.test(name))
      errors.push('name must use lowercase letters, digits and single hyphens, not at either end.');
    if (name !== directory) errors.push('name must match the directory name ' + directory + '.');
  }
  if (typeof description !== 'string' || !description.trim())
    errors.push('description is required and must not be empty.');
  else if (length(description) > SKILL_LIMITS.description)
    errors.push('description is longer than ' + SKILL_LIMITS.description + ' characters.');
  if (
    compatibility !== undefined &&
    (typeof compatibility !== 'string' || length(compatibility) > SKILL_LIMITS.compatibility)
  )
    errors.push(
      'compatibility must be a string of at most ' + SKILL_LIMITS.compatibility + ' characters.',
    );
  if (license !== undefined && typeof license !== 'string')
    errors.push('license must be a string.');
  if (allowedTools !== undefined && typeof allowedTools !== 'string')
    errors.push('allowed-tools must be a string.');
  if (
    metadata !== undefined &&
    (!metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      Object.values(metadata).some((item) => typeof item !== 'string') ||
      !stringKeys(document.get('metadata', true)))
  )
    errors.push('metadata must be a mapping of string keys to string values.');
  if (errors.length) return { errors };
  return {
    skill: {
      name: name as string,
      description: description as string,
      body: text.slice(match[0].length).replace(/^\n+/, ''),
    },
    errors: [],
  };
}

/** Throws on a symlink anywhere along `relative`, so reads stay inside the repository. */
function plainFile(root: string, relative: string): string {
  let file = root;
  for (const part of relative.split('/')) {
    file = join(file, part);
    try {
      if (lstatSync(file).isSymbolicLink())
        throw new Error('Refusing symlink in ' + relative + '.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return file;
}

/** Validates a parsed skills lock; throws with a reason when it is malformed. */
export function validateSkillLock(value: unknown): SkillLock {
  const lock = value as Partial<SkillLock> | null;
  if (
    !lock ||
    typeof lock !== 'object' ||
    Array.isArray(lock) ||
    lock.schema_version !== 1 ||
    !Array.isArray(lock.skills) ||
    Object.keys(lock).some((key) => key !== 'schema_version' && key !== 'skills')
  )
    throw new Error('Invalid ' + SKILLS_LOCK + ': expected { schema_version: 1, skills: [] }.');
  const seen = new Set<string>();
  for (const entry of lock.skills as unknown[]) {
    const e = entry as Partial<SkillLockEntry> | null;
    if (
      !e ||
      typeof e !== 'object' ||
      Object.keys(e).some((key) => !['name', 'templateVersion', 'sha256'].includes(key)) ||
      typeof e.name !== 'string' ||
      !SKILL_NAME.test(e.name) ||
      length(e.name) > SKILL_LIMITS.name ||
      seen.has(e.name) ||
      !Number.isSafeInteger(e.templateVersion) ||
      (e.templateVersion as number) < 1 ||
      typeof e.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(e.sha256)
    )
      throw new Error('Invalid ' + SKILLS_LOCK + ' entry.');
    seen.add(e.name);
  }
  return lock as SkillLock;
}

/** The lock at root, undefined when absent. Throws when it is unreadable or malformed. */
export function readSkillLock(root: string): SkillLock | undefined {
  const file = plainFile(root, SKILLS_LOCK);
  if (!existsSync(file)) return undefined;
  return validateSkillLock(JSON.parse(readFileSync(file, 'utf8')));
}

export type SkillState = {
  name: string;
  status: 'ok' | 'missing' | 'hash_mismatch' | 'invalid';
  detail: string;
  skill?: Skill;
};

/** Checks one locked skill: present, valid frontmatter, and the LF-normalised hash matches. */
export function lockedSkill(root: string, entry: SkillLockEntry): SkillState {
  const name = entry.name;
  let content: Buffer;
  try {
    const file = plainFile(root, skillPath(name));
    if (!existsSync(file))
      return { name, status: 'missing', detail: skillPath(name) + ' is missing.' };
    if (lstatSync(file).size > SKILL_LIMITS.bytes)
      return { name, status: 'invalid', detail: 'SKILL.md is too large.' };
    content = readFileSync(file);
  } catch (error) {
    return { name, status: 'invalid', detail: (error as Error).message };
  }
  if (skillHash(content) !== entry.sha256)
    return {
      name,
      status: 'hash_mismatch',
      detail: skillPath(name) + ' does not match its sha256 in ' + SKILLS_LOCK + '.',
    };
  const parsed = parseSkill(content.toString('utf8'), name);
  if (!parsed.skill) return { name, status: 'invalid', detail: parsed.errors.join(' ') };
  return { name, status: 'ok', detail: 'Matches the lock.', skill: parsed.skill };
}

/** Every locked skill's state; undefined when there is no lock. Throws on a malformed lock. */
export function skillStates(root: string): SkillState[] | undefined {
  const lock = readSkillLock(root);
  return lock?.skills.map((entry) => lockedSkill(root, entry));
}

/**
 * Skills offered to a run (ADR 0055): undefined unless the lock lists at least one skill; then
 * the skills whose hash and frontmatter verify. Decided once, when the run starts.
 */
export function runSkills(root: string): Skill[] | undefined {
  let states: SkillState[] | undefined;
  try {
    states = skillStates(root);
  } catch {
    return undefined;
  }
  if (!states?.length) return undefined;
  return states.flatMap((state) => (state.skill ? [state.skill] : []));
}

/** Activation re-checks the lock and the hash at call time; the body only on a match. */
export function activateSkill(
  root: string,
  name: string,
): { ok: true; skill: Skill } | { ok: false; reason: string } {
  let lock: SkillLock | undefined;
  try {
    lock = readSkillLock(root);
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
  const entry = lock?.skills.find((item) => item.name === name);
  if (!entry)
    return { ok: false, reason: 'Skill ' + name + ' is not listed in ' + SKILLS_LOCK + '.' };
  const state = lockedSkill(root, entry);
  if (!state.skill)
    return {
      ok: false,
      reason:
        'Activation refused: ' + state.detail + ' A human can review it with tuig skills diff.',
    };
  return { ok: true, skill: state.skill };
}

/** Line diff with full context: ' ' kept, '-' only in `from`, '+' only in `to`. */
export function lineDiff(from: string, to: string): string {
  const a = from === '' ? [] : from.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
  const b = to === '' ? [] : to.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const lines: string[] = [];
  let i = 0,
    j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(' ' + a[i]);
      i++;
      j++;
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!))
      lines.push('+' + b[j++]);
    else lines.push('-' + a[i++]);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

export type SkillDiff = {
  name: string;
  path: string;
  status: 'current' | 'update_available' | 'modified' | 'missing' | 'not_installed' | 'unlocked';
  locked: SkillLockEntry | null;
  installedSha256: string | null;
  upstreamSha256: string | null;
  /** Frontmatter validation errors of the installed file; empty when valid or absent. */
  errors: string[];
  diff: string;
};

/**
 * Read-only comparison of installed skills with the lock and the skills bundled in this binary.
 * `diff` runs from the installed file to the bundled one. It never writes anything.
 */
export function skillsDiff(cwd: string): { lock: boolean; skills: SkillDiff[] } {
  const root = realpathSync(git(['rev-parse', '--show-toplevel'], cwd));
  const lock = readSkillLock(root);
  const upstream = new Map<string, string>();
  for (const [path, content] of Object.entries(TEMPLATES)) {
    const match = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (match) upstream.set(match[1]!, content);
  }
  const names = [
    ...new Set([...upstream.keys(), ...(lock?.skills.map((s) => s.name) ?? [])]),
  ].sort();
  return {
    lock: lock !== undefined,
    skills: names.map((name) => {
      const path = skillPath(name);
      const file = plainFile(root, path);
      const installed = existsSync(file) ? readFileSync(file) : null;
      const locked = lock?.skills.find((entry) => entry.name === name) ?? null;
      const bundled = upstream.get(name) ?? null;
      const installedSha256 = installed ? skillHash(installed) : null;
      const upstreamSha256 = bundled === null ? null : skillHash(bundled);
      let status: SkillDiff['status'];
      if (!locked) status = installed ? 'unlocked' : 'not_installed';
      else if (!installed) status = 'missing';
      else if (installedSha256 !== locked.sha256) status = 'modified';
      else if (upstreamSha256 !== null && upstreamSha256 !== installedSha256)
        status = 'update_available';
      else status = 'current';
      const current = installed ? installed.toString('utf8') : '';
      return {
        name,
        path,
        status,
        locked,
        installedSha256,
        upstreamSha256,
        errors: installed ? parseSkill(current, name).errors : [],
        diff:
          bundled === null || upstreamSha256 === installedSha256 ? '' : lineDiff(current, bundled),
      };
    }),
  };
}
