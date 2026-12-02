import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
// Template version 2 (ADR 0054). templates/init/v1/ stays on disk, byte-for-byte unchanged (ADR 0019).
const base = new URL('../templates/init/v2/', import.meta.url);
// Normalize CRLF checkouts so the bundle, the binary and recorded hashes match on every platform.
const read = (path) => readFileSync(new URL(path, base), 'utf8').replaceAll('\r\n', '\n');
const files = {
  '.tuig/config.json': 'config.json',
  '.tuig/checks.json': 'checks.json',
  'AGENTS.md': 'agents-section.md',
  // The knowledge base README (ADR 0056); init writes it only with { knowledge: true }.
  'docs/knowledge/README.md': 'knowledge-readme.md',
};
for (const name of readdirSync(new URL('skills/', base)).sort())
  files['.agents/skills/' + name + '/SKILL.md'] = 'skills/' + name + '/SKILL.md';
const templates = Object.fromEntries(
  Object.entries(files).map(([target, file]) => [target, read(file)]),
);
const ignore = read('gitignore-entries.txt').split('\n').filter(Boolean);
writeFileSync(
  new URL('../src/engine/templates.ts', import.meta.url),
  '// Generated from templates/init/v2/ by scripts/bundle-templates.mjs.\n' +
    'export const TEMPLATE_VERSION = 2;\n' +
    'export const TEMPLATES: Readonly<Record<string, string>> = ' +
    JSON.stringify(templates, null, 2) +
    ';\n' +
    'export const GITIGNORE_ENTRIES: readonly string[] = ' +
    JSON.stringify(ignore) +
    ';\n',
);
