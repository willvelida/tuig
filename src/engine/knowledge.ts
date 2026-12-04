import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

/**
 * The Markdown knowledge base (ADR 0056): one item per `docs/knowledge/<id>.md` file with YAML
 * frontmatter. `docs/knowledge/README.md` documents the format and is not an item. Everything
 * here only reads; agents add items through the knowledge_propose harness tool.
 */
export const KNOWLEDGE_DIR = 'docs/knowledge';
export const KNOWLEDGE_README = 'README.md';
/** Lowercase letters and digits in hyphen-separated runs, like skill names. */
export const KNOWLEDGE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const KNOWLEDGE_STATUSES = ['proposed', 'accepted'] as const;
export const KNOWLEDGE_CONFIDENCE = ['low', 'medium', 'high'] as const;
export const ITEM_LIMITS = {
  id: 64,
  source: 500,
  conflicts: 20,
  bytes: 65536,
  /** Entries walked under docs/knowledge/ before the listing gives up. */
  entries: 2000,
};
const FIELDS = new Set(['id', 'status', 'source', 'confidence', 'created', 'conflicts_with']);
const DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

export type KnowledgeItem = {
  id: string;
  status: (typeof KNOWLEDGE_STATUSES)[number];
  source: string;
  confidence: (typeof KNOWLEDGE_CONFIDENCE)[number];
  created: string;
  conflicts_with?: string[];
  body: string;
};

export const knowledgeHash = (bytes: Buffer | string): string =>
  createHash('sha256').update(bytes).digest('hex');

/** True for an ISO date (`YYYY-MM-DD`, optionally with a time) that names a real day. */
function isoDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const day = new Date(value.slice(0, 10) + 'T00:00:00Z');
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value.slice(0, 10);
}

/** Validates one item file; `fileId` is its file name without `.md`. */
export function parseKnowledgeItem(
  content: string,
  fileId: string,
): { item: KnowledgeItem; errors: [] } | { item?: undefined; errors: string[] } {
  const text = content.replaceAll('\r\n', '\n');
  if (Buffer.byteLength(text) > ITEM_LIMITS.bytes)
    return { errors: ['larger than ' + ITEM_LIMITS.bytes + ' bytes.'] };
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!match) return { errors: ['must start with YAML frontmatter between --- lines.'] };
  const document = parseDocument(match[1]!, { uniqueKeys: true, prettyErrors: false });
  const value: unknown = document.errors.length ? undefined : document.toJS();
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { errors: ['frontmatter must be a YAML mapping.'] };
  const fields = value as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(fields))
    if (!FIELDS.has(key)) errors.push('unknown frontmatter field ' + key + '.');
  const { id, status, source, confidence, created } = fields;
  const conflicts = fields.conflicts_with;
  if (typeof id !== 'string' || !KNOWLEDGE_ID.test(id) || id.length > ITEM_LIMITS.id)
    errors.push(
      'id must be kebab-case (lowercase letters, digits, single hyphens), at most ' +
        ITEM_LIMITS.id +
        ' characters.',
    );
  else if (id !== fileId) errors.push('id must match the file name ' + fileId + '.md.');
  if (!(KNOWLEDGE_STATUSES as readonly unknown[]).includes(status))
    errors.push('status must be proposed or accepted.');
  if (typeof source !== 'string' || !source.trim() || source.length > ITEM_LIMITS.source)
    errors.push(
      'source must be a non-empty string of at most ' + ITEM_LIMITS.source + ' characters.',
    );
  if (!(KNOWLEDGE_CONFIDENCE as readonly unknown[]).includes(confidence))
    errors.push('confidence must be low, medium or high.');
  if (typeof created !== 'string' || !isoDate(created))
    errors.push('created must be an ISO date such as 2026-12-03.');
  if (
    conflicts !== undefined &&
    (!Array.isArray(conflicts) ||
      conflicts.length > ITEM_LIMITS.conflicts ||
      new Set(conflicts).size !== conflicts.length ||
      conflicts.some((ref) => typeof ref !== 'string' || !KNOWLEDGE_ID.test(ref) || ref === fileId))
  )
    errors.push(
      'conflicts_with must be a list of at most ' +
        ITEM_LIMITS.conflicts +
        ' distinct other item ids.',
    );
  if (errors.length) return { errors };
  return {
    item: {
      id: id as string,
      status: status as KnowledgeItem['status'],
      source: source as string,
      confidence: confidence as KnowledgeItem['confidence'],
      created: created as string,
      ...(conflicts !== undefined ? { conflicts_with: conflicts as string[] } : {}),
      body: text.slice(match[0].length).replace(/^\n+/, ''),
    },
    errors: [],
  };
}

/**
 * The knowledge directory when `docs/knowledge/` is a real directory (neither `docs` nor
 * `knowledge` a symbolic link), otherwise undefined.
 */
export function knowledgeDirectory(root: string): string | undefined {
  let dir = root;
  for (const part of KNOWLEDGE_DIR.split('/')) {
    dir = join(dir, part);
    try {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    } catch {
      return undefined;
    }
  }
  return dir;
}

/** Whether a run offers the knowledge tools: decided once at run start (ADR 0056). */
export function knowledgePresent(root: string): boolean {
  return knowledgeDirectory(root) !== undefined;
}

export type KnowledgeEntry = {
  /** Repository-relative path with `/` separators. */
  path: string;
  id: string;
  errors: string[];
  item?: KnowledgeItem;
};

/**
 * Every item file under `docs/knowledge/`, sorted by path: `*.md` files except the top-level
 * README. Hidden entries and symbolic links are skipped. Undefined when there is no knowledge
 * base. Duplicate ids across subdirectories are reported as errors.
 */
export function knowledgeItems(root: string): KnowledgeEntry[] | undefined {
  const top = knowledgeDirectory(root);
  if (top === undefined) return undefined;
  const entries: KnowledgeEntry[] = [];
  let walked = 0;
  const walk = (dir: string, rel: string): void => {
    const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const child of children) {
      if (++walked > ITEM_LIMITS.entries)
        throw new Error(
          KNOWLEDGE_DIR +
            '/ has more than ' +
            ITEM_LIMITS.entries +
            ' entries; split or archive it.',
        );
      if (child.name.startsWith('.') || child.isSymbolicLink()) continue;
      const path = rel + '/' + child.name;
      if (child.isDirectory()) walk(join(dir, child.name), path);
      else if (
        child.isFile() &&
        child.name.endsWith('.md') &&
        !(rel === KNOWLEDGE_DIR && child.name.toLowerCase() === KNOWLEDGE_README.toLowerCase())
      ) {
        const id = child.name.slice(0, -3);
        const parsed = parseKnowledgeItem(readFileSync(join(dir, child.name), 'utf8'), id);
        entries.push({
          path,
          id,
          errors: parsed.errors,
          ...(parsed.item ? { item: parsed.item } : {}),
        });
      }
    }
  };
  walk(top, KNOWLEDGE_DIR);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const seen = new Map<string, string>();
  for (const entry of entries) {
    const first = seen.get(entry.id);
    if (first !== undefined)
      entry.errors = [...entry.errors, 'id ' + entry.id + ' is also used by ' + first + '.'];
    else seen.set(entry.id, entry.path);
  }
  return entries;
}
