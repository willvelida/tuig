import type { SandboxSpec } from './index.js';

const quote = (path: string): string =>
  '"' + path.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';

/**
 * Seatbelt profile for sandbox-exec. Later rules take precedence: writes are
 * denied everywhere except the worktree, the tool's temporary home and a few
 * devices; hard links are denied everywhere; reads of
 * the user's home and other hidden locations are denied except for the
 * re-exposed paths (and metadata of the hidden directories leading to them, ADR 0034); all
 * network access and signals to processes outside the
 * sandbox are denied.
 */
export function seatbeltProfile(spec: SandboxSpec): string {
  const subpaths = (paths: string[]): string =>
    paths.map((path) => '(subpath ' + quote(path) + ')').join(' ');
  const writable = subpaths(spec.writable);
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    '(deny file-write*)',
    '(allow file-write* ' +
      writable +
      ' (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (regex #"^/dev/fd/"))',
  ];
  // `file-link` is its own operation, outside `file-write*`: by default a confined command could
  // hard-link a file it may not write (the main checkout's `.git/config`, a tracked file) into
  // the worktree, on the same volume, and write it through the new name. Apple does not document
  // whether a `file-link` filter matches the existing file or the new name, so no path-scoped
  // allowance is safe: every hard link is denied, including links inside the writable roots
  // (ADR 0063). The macOS CI sandbox test checks the behaviour.
  if (spec.confineHardLinks) lines.push('(deny file-link)');
  // Later rules win: these files stay unwritable inside the writable worktree (ADR 0063). Hard
  // links naming them are denied explicitly too (also covered by the global deny above): a second
  // name would let the content be rewritten past the path deny. The harness also refuses a
  // gitfile with another link.
  if (spec.readOnlyFiles?.length) {
    const literals = spec.readOnlyFiles.map((path) => '(literal ' + quote(path) + ')').join(' ');
    lines.push('(deny file-write* ' + literals + ')');
    lines.push('(deny file-link ' + literals + ')');
  }
  if (spec.hidden.length) {
    const exposed = [...spec.readOnly, ...spec.writable];
    lines.push('(deny file-read* ' + subpaths(spec.hidden) + ')');
    lines.push('(allow file-read* ' + subpaths(exposed) + ')');
    // Launchers such as Python's call realpath() on their own directory, which needs metadata
    // (lstat, getattrlist) of every ancestor, including the hidden root itself. Re-open metadata
    // only, on exact literals: listings and file contents of hidden directories stay denied.
    const ancestors = hiddenAncestors(spec.hidden, exposed);
    if (ancestors.length)
      lines.push(
        '(allow file-read-metadata ' +
          ancestors.map((path) => '(literal ' + quote(path) + ')').join(' ') +
          ')',
      );
  }
  return lines.join('\n') + '\n';
}

/**
 * The directories from each hidden root (inclusive) down to each exposed path inside it
 * (exclusive): deduplicated and sorted, so the profile is deterministic.
 */
function hiddenAncestors(hidden: string[], exposed: string[]): string[] {
  const found = new Set<string>();
  for (const root of hidden) {
    const base = root.length > 1 && root.endsWith('/') ? root.slice(0, -1) : root;
    const prefix = base.endsWith('/') ? base : base + '/';
    for (const path of exposed) {
      if (!path.startsWith(prefix)) continue;
      const parts = path.slice(prefix.length).split('/').filter(Boolean);
      if (!parts.length) continue;
      found.add(base);
      for (let depth = 1; depth < parts.length; depth++)
        found.add(prefix + parts.slice(0, depth).join('/'));
    }
  }
  return [...found].sort();
}

export function seatbeltArgv(sandboxExec: string, spec: SandboxSpec, argv: string[]): string[] {
  return [sandboxExec, '-p', seatbeltProfile(spec), ...argv];
}
