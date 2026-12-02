import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { git } from './repository-state.js';
import { GITIGNORE_ENTRIES, TEMPLATE_VERSION, TEMPLATES } from './templates.js';
import { SKILLS_LOCK, skillHash, validateSkillLock, type SkillLockEntry } from './skills.js';
/** Version recorded for files init creates now; existing lock entries keep theirs (ADR 0054). */
export const templateVersion = TEMPLATE_VERSION;
const SKILL_FILE = /^\.agents\/skills\/([^/]+)\/SKILL\.md$/;
const KNOWLEDGE_README_PATH = 'docs/knowledge/README.md';
function safe(root: string, relative: string): string {
  const parts = relative.split('/');
  let file = root;
  for (const part of parts) {
    file = join(file, part);
    try {
      if (lstatSync(file).isSymbolicLink())
        throw new Error('Refusing symlink in scaffolding path.');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return file;
}
const hash = (content: string): string => createHash('sha256').update(content).digest('hex');
export function templateDiff(
  cwd: string,
): { path: string; current: string | null; upstream: string; changed: boolean }[] {
  const root = realpathSync(git(['rev-parse', '--show-toplevel'], cwd));
  return Object.entries(TEMPLATES).map(([path, upstream]) => {
    const file = safe(root, path);
    const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
    return {
      path,
      current,
      upstream,
      changed: path === 'AGENTS.md' ? !current?.includes(upstream.trim()) : current !== upstream,
    };
  });
}
/**
 * Scaffolds missing files. `tuig init` passes `skills: true` to install the bundled Agent Skills
 * and pin them in the skills lock, and `knowledge: true` to add `docs/knowledge/README.md`;
 * programmatic fixture and measurement callers leave both off so their prompts and tools stay
 * as frozen (ADR 0054, ADR 0056).
 */
export function initialize(
  cwd: string,
  writeAgents = false,
  options: { skills?: boolean; knowledge?: boolean } = {},
): { created: string[]; preserved: string[]; proposal: string; conflicts: string[] } {
  const root = realpathSync(git(['rev-parse', '--show-toplevel'], cwd));
  // Validate every path before making changes, including generated bookkeeping.
  for (const path of [
    ...Object.keys(TEMPLATES),
    '.gitignore',
    '.tuig/template.lock.json',
    SKILLS_LOCK,
  ])
    safe(root, path);
  const lockPath = safe(root, '.tuig/template.lock.json');
  let files: Record<string, { templateVersion: number; sha256: string }> = {};
  let original = '';
  if (existsSync(lockPath)) {
    original = readFileSync(lockPath, 'utf8');
    const lock = JSON.parse(original) as { schema_version: number; files: typeof files };
    if (
      lock.schema_version !== 1 ||
      !lock.files ||
      typeof lock.files !== 'object' ||
      Array.isArray(lock.files)
    )
      throw new Error('Invalid template lock; repair it before init.');
    files = lock.files;
  }
  const skillsLockPath = safe(root, SKILLS_LOCK);
  let skills: SkillLockEntry[] = [];
  let skillsOriginal: string | undefined;
  if (options.skills && existsSync(skillsLockPath)) {
    skillsOriginal = readFileSync(skillsLockPath, 'utf8');
    try {
      skills = validateSkillLock(JSON.parse(skillsOriginal)).skills;
    } catch {
      throw new Error('Invalid skills lock; repair it before init.');
    }
  }
  const created: string[] = [],
    preserved: string[] = [],
    conflicts: string[] = [];
  for (const [relative, content] of Object.entries(TEMPLATES)) {
    if (relative === 'AGENTS.md' && !writeAgents) continue;
    const skill = SKILL_FILE.exec(relative)?.[1];
    if (skill !== undefined && !options.skills) continue;
    if (relative === KNOWLEDGE_README_PATH && !options.knowledge) continue;
    const file = safe(root, relative);
    if (existsSync(file)) {
      const current = readFileSync(file, 'utf8');
      if (relative === 'AGENTS.md' && !current.includes('<!-- tuig:start -->')) {
        writeFileSync(file, current + (current.endsWith('\n') ? '\n' : '\n\n') + content);
        files[relative] = { templateVersion, sha256: hash(readFileSync(file, 'utf8')) };
      } else {
        preserved.push(relative);
        const same =
          skill !== undefined
            ? skillHash(current) === skillHash(content)
            : relative === 'AGENTS.md'
              ? current.includes(content.trim())
              : current === content;
        if (!same) conflicts.push(relative);
        // An unpinned skill whose bytes are exactly the bundled ones is pinned; nothing else is.
        else if (skill !== undefined && !skills.some((entry) => entry.name === skill))
          skills = [...skills, { name: skill, templateVersion, sha256: skillHash(content) }];
      }
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, { flag: 'wx' });
      created.push(relative);
      files[relative] = { templateVersion, sha256: hash(content) };
      // Only skills init installed are pinned; existing entries are never rewritten otherwise.
      if (skill !== undefined)
        skills = [
          ...skills.filter((entry) => entry.name !== skill),
          { name: skill, templateVersion, sha256: skillHash(content) },
        ];
    }
  }
  const ignore = safe(root, '.gitignore');
  let current = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
  const lines = current.split(/\r?\n/);
  const missing = GITIGNORE_ENTRIES.filter(
    (line) => !lines.includes(line) && !lines.includes('/' + line),
  );
  if (missing.length) {
    if (current && !current.endsWith('\n')) current += '\n';
    writeFileSync(ignore, current + missing.join('\n') + '\n');
  }
  const lock = JSON.stringify({ schema_version: 1, files }, null, 2) + '\n';
  mkdirSync(dirname(lockPath), { recursive: true });
  if (original !== lock) writeFileSync(lockPath, lock);
  if (skillsOriginal !== undefined || skills.length) {
    skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const skillsLock = JSON.stringify({ schema_version: 1, skills }, null, 2) + '\n';
    if (skillsOriginal !== skillsLock) writeFileSync(skillsLockPath, skillsLock);
  }
  return { created, preserved, conflicts, proposal: TEMPLATES['AGENTS.md'] ?? '' };
}
