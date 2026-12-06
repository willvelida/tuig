import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { gitOutput, runGit, type GitResult } from './git.js';
import { ProtectionError } from './protection-error.js';

/**
 * Git on a run worktree, pinned to the Git directory recorded for it (ADR 0063). Both the
 * agent Git tool and the harness's own worktree calls (snapshots, checkpoints, diffs, cleanup,
 * the secret gate, the protected-test checks and the identity check) run through `pinnedGit`,
 * so Git never discovers a repository from the worktree's `.git`, which the agent can reach.
 */

export const GITFILE_FIX =
  'Restore the run worktree .git file to name the Git directory recorded at run start, or start a new run.';
const LINK_FIX =
  'Remove every other hard link to the run worktree .git file so it has a single name, or start a new run.';

/**
 * The Git directory a worktree Git call pins with `--git-dir`. With the directory recorded for
 * the worktree (`recorded`), the worktree's `.git` must still name it: a gitfile of at most
 * 4 KiB, with no other hard link, whose `gitdir:` resolves to it, or that directory itself.
 * Anything else (a gitfile pointing elsewhere or linked under another name, a symlink, a missing
 * or oversized file) is refused with TUIG_E_WORKSPACE, so a Git directory the agent built is
 * never used. Without a recorded directory only a real `.git` directory is used; a gitfile is
 * never trusted.
 */
export function trustedGitDir(root: string, recorded?: string): string {
  const refuse = (message: string, fix = GITFILE_FIX): never => {
    throw new ProtectionError('TUIG_E_WORKSPACE', message, fix);
  };
  const dotGit = join(root, '.git');
  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(dotGit);
  } catch {
    stat = undefined;
  }
  if (recorded === undefined) {
    if (stat?.isDirectory()) return realpathSync.native(dotGit);
    return refuse(
      'No Git directory was recorded for this worktree; its .git gitfile is not trusted.',
    );
  }
  // A second name for the gitfile is a way to rewrite it past a path-based write deny (macOS).
  if (stat?.isFile() && stat.nlink > 1)
    refuse(
      'Run workspace Git identity is not trusted: the worktree .git file has ' +
        stat.nlink +
        ' hard links; it must have one.',
      LINK_FIX,
    );
  let expected: string;
  try {
    expected = realpathSync.native(recorded);
  } catch {
    return refuse('Run workspace Git identity changed: the recorded Git directory is missing.');
  }
  let actual: string | undefined;
  try {
    if (stat?.isDirectory()) actual = realpathSync.native(dotGit);
    else if (stat?.isFile() && stat.size <= 4096) {
      const target = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(dotGit, 'utf8'))?.[1];
      if (target !== undefined) actual = realpathSync.native(resolve(root, target));
    }
  } catch {
    actual = undefined;
  }
  if (actual !== expected)
    refuse(
      'Run workspace Git identity changed: the worktree .git gitfile no longer names the Git' +
        ' directory recorded at run start.',
    );
  return expected;
}

/**
 * The Git directory the main repository at `root` registered for the linked worktree at
 * `worktree` (`<common>/worktrees/<name>`, whose `gitdir` file points back at `<worktree>/.git`),
 * or undefined. Read from the main repository's own Git directory, never from the worktree, so it
 * serves as the recorded directory for a worktree the harness created but whose run recorded none.
 */
export function registeredGitDir(root: string, worktree: string): string | undefined {
  let admin: string;
  let target: string;
  let names: string[];
  try {
    const common = realpathSync(
      gitOutput(['rev-parse', '--path-format=absolute', '--git-common-dir'], root),
    );
    admin = join(common, 'worktrees');
    target = realpathSync.native(worktree);
    names = readdirSync(admin);
  } catch {
    return undefined;
  }
  for (const name of names) {
    const directory = join(admin, name);
    try {
      if (!lstatSync(directory).isDirectory()) continue;
      const file = join(directory, 'gitdir');
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 4096) continue;
      const pointer = resolve(directory, readFileSync(file, 'utf8').replace(/\r?\n$/, ''));
      if (basename(pointer) === '.git' && realpathSync.native(dirname(pointer)) === target)
        return realpathSync(directory);
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Settings forced on every pinned worktree Git call, after the repository's own configuration,
 * so no configured program runs and Git never runs inside a nested repository: no editor, pager
 * or global attributes file, no automatic gc or maintenance, no transport, no submodule
 * recursion, summary or inline submodule diff.
 */
const NEUTRAL_CONFIG: readonly string[] = [
  'core.attributesFile=/dev/null',
  'core.editor=false',
  'sequence.editor=false',
  'core.pager=cat',
  'gc.auto=0',
  'maintenance.auto=false',
  'protocol.allow=never',
  'status.submoduleSummary=false',
  'submodule.recurse=false',
  'diff.submodule=short',
].flatMap((setting) => ['-c', setting]);

export type PinnedOptions = {
  /** Variables added to the runner's environment for this call (for example GIT_INDEX_FILE). */
  extraEnv?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  maxBuffer?: number;
};
export type PinnedGit = (args: string[], options?: PinnedOptions) => GitResult;

/**
 * A Git runner pinned to `gitDir` and the worktree `root`, with every configured filter driver
 * switched off. Filter commands live only in configuration, so each driver the effective
 * configuration names (from any source Git will read for this call) gets empty `clean`, `smudge`
 * and `process` commands, which Git treats as no filter, whatever `.gitattributes` or
 * `info/attributes` assigns it. `settings` are further `-c` arguments for every call.
 */
export function pinnedGit(
  root: string,
  gitDir: string,
  env: NodeJS.ProcessEnv,
  settings: readonly string[] = [],
): PinnedGit {
  const base = [
    '--no-pager',
    '--git-dir=' + gitDir,
    '--work-tree=' + root,
    ...NEUTRAL_CONFIG,
    ...settings,
  ];
  const names = runGit(
    [...base, 'config', '-z', '--name-only', '--get-regexp', '^filter\\.'],
    root,
    { env, timeoutMs: 10000 },
  );
  // Exit 1 means no filter is configured.
  if (names.error || (names.status !== 0 && names.status !== 1))
    throw new Error('Could not read the Git filter configuration.');
  const drivers = new Set<string>();
  for (const key of names.stdout.split('\0')) {
    const dot = key.lastIndexOf('.');
    // `filter.<name>.<variable>`; a key without a subsection names no driver.
    if (!key.startsWith('filter.') || dot <= 'filter'.length) continue;
    drivers.add(key.slice('filter.'.length, dot));
  }
  const off: string[] = [];
  for (const name of drivers) {
    // `-c` splits at the first `=`, so such a name could not be overridden: refuse.
    if (name.includes('='))
      throw new Error('Git filter driver ' + JSON.stringify(name) + ' cannot be switched off.');
    for (const variable of ['clean', 'smudge', 'process'])
      off.push('-c', 'filter.' + name + '.' + variable + '=');
    off.push('-c', 'filter.' + name + '.required=false');
  }
  return (args, options = {}) =>
    runGit([...base, ...off, ...args], root, {
      env: options.extraEnv ? { ...env, ...options.extraEnv } : env,
      timeoutMs: options.timeoutMs ?? 10000,
      ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
    });
}

/** Variables that would move Git to another repository, index or object store, or diff program. */
const RELOCATING = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
]);

/**
 * The environment for the harness's own worktree Git: the harness's environment (the human's
 * global configuration and identity stay in effect) without relocating variables, with no
 * system attributes file, editor, pager, lazy fetch or terminal prompt.
 */
function harnessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!RELOCATING.has(name.toUpperCase())) env[name] = value;
  return {
    ...env,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_EDITOR: 'false',
    GIT_SEQUENCE_EDITOR: 'false',
    GIT_PAGER: 'cat',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

/**
 * A pinned runner for the harness's own Git calls on the worktree at `root`, after checking that
 * its `.git` still names `recorded` (see trustedGitDir; refused with TUIG_E_WORKSPACE).
 */
export function harnessGit(root: string, recorded?: string): PinnedGit {
  return pinnedGit(root, trustedGitDir(root, recorded), harnessEnv());
}

/** Trimmed stdout of a pinned call, throwing on any failure. */
export function pinnedOutput(git: PinnedGit, args: string[], options?: PinnedOptions): string {
  const result = git(args, options);
  if (result.error || result.status !== 0) throw new Error('Git command failed: git ' + args[0]);
  return result.stdout.trim();
}

/** Paths of the submodule (gitlink, mode 160000) entries in `ls-files --stage -z` or `ls-tree -r -z` output. */
export function gitlinkPaths(listing: string): string[] {
  return listing
    .split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

/**
 * Stages the worktree's files (tracked and untracked, honouring ignore rules) into the private
 * index `run` points at, starting from `start`, and returns the tree. Submodule entries already
 * in `start` are excluded from the `add`, so they keep the commit recorded there and Git never
 * compares them with the worktree: that comparison runs `git status` inside the nested
 * repository, under its own configuration. A nested repository not in `start` is recorded as a
 * new submodule entry from its HEAD, which runs nothing in it (ADR 0063). `scratch` is a private
 * directory for the pathspec file.
 */
export function stageWorktree(
  run: (args: string[]) => string,
  start: string,
  scratch: string,
): string {
  run(['read-tree', start]);
  const links = gitlinkPaths(run(['ls-files', '--stage', '-z']));
  if (!links.length) run(['add', '--all', '--', '.']);
  else {
    // A file, not argv: a repository may have more submodules than a command line holds.
    const file = join(scratch, 'pathspec');
    writeFileSync(
      file,
      ['.', ...links.map((path) => ':(exclude,literal)' + path)]
        .map((spec) => spec + '\0')
        .join(''),
      { mode: 0o600, flag: 'wx' },
    );
    run(['add', '--all', '--pathspec-from-file=' + file, '--pathspec-file-nul']);
  }
  return run(['write-tree']).trim();
}
