import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { runGit, type GitResult } from '../../engine/git.js';
import { ProtectionError } from '../../engine/protected-tests.js';

/**
 * Git subcommands the agent may run without asking. Push, force, reset --hard,
 * rebase, filter-branch and clean are deliberately not offered.
 */
export const GIT_SUBCOMMANDS = ['status', 'diff', 'log', 'show', 'add', 'commit'] as const;
export type GitSubcommand = (typeof GIT_SUBCOMMANDS)[number];

/** Permitted flags per subcommand; true means the flag consumes the next argument. */
const FLAGS: Readonly<Record<GitSubcommand, Readonly<Record<string, boolean>>>> = {
  status: { '--short': false, '-s': false, '--porcelain': false, '--branch': false, '-b': false },
  diff: {
    '--stat': false,
    '--cached': false,
    '--staged': false,
    '--name-only': false,
    '--name-status': false,
    '--numstat': false,
    '--shortstat': false,
  },
  log: {
    '--oneline': false,
    '--stat': false,
    '--name-only': false,
    '--name-status': false,
    '-n': true,
  },
  show: { '--stat': false, '--name-only': false, '--name-status': false, '--oneline': false },
  add: { '-A': false, '--all': false, '-u': false, '--update': false },
  commit: { '-m': true, '--message': true, '-a': false, '--all': false },
};

/** Options the harness appends so repository configuration cannot run programs. */
const FORCED: Readonly<Record<GitSubcommand, readonly string[]>> = {
  status: [],
  diff: ['--no-color', '--no-ext-diff', '--no-textconv'],
  log: ['--no-color', '--no-ext-diff', '--no-textconv'],
  show: ['--no-color', '--no-ext-diff', '--no-textconv'],
  add: [],
  commit: ['--no-verify'],
};

/** Same credential and oracle names the file tools refuse. */
const CREDENTIAL =
  /^(?:\.env(?:\..*)?|\.aws|\.ssh|\.azure|\.gnupg|\.config|tests-hidden|credentials(?:\..*)?)$/i;

/** Agent Skills reach the model only through activate_skill (ADR 0055), never through Git. */
const SKILLS = /^\.agents$/i;
/** Top-level, case-insensitive pathspec that keeps `.agents` out of patches and file listings. */
export const SKILLS_EXCLUDE = ':(top,exclude,icase).agents';
/** The exclude without its leading `:`, as a file name: never accepted as an agent path. */
const EXCLUDE_NAME = SKILLS_EXCLUDE.slice(1).toLowerCase();
/** Log flags that print names or summaries only; any other log flag gets the exclude too. */
const LOG_NO_CONTENT = new Set(['--oneline', '--stat', '--name-only', '--name-status', '-n']);
/** A Windows 8.3 short-name alias such as `AGENTS~1` or `ENV~12`; refused on every platform. */
const SHORT_NAME = /~\d/;
/** Subcommands that read a bare argument before `--` as a revision when it is one. */
const REVISIONS: ReadonlySet<GitSubcommand> = new Set(['diff', 'log', 'show']);

export type GitToolResult = { output: string; status: 'ok' | 'nonzero_exit' | 'timeout' };

/** Validate agent-supplied arguments; throws a policy error naming the first offender. */
export function gitArgv(subcommand: GitSubcommand, args: string[]): string[] {
  const allowed = FLAGS[subcommand];
  const argv: string[] = [];
  let paths = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!paths && arg === '--') {
      paths = true;
      argv.push(arg);
      continue;
    }
    if (!paths && arg.startsWith('-')) {
      const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
      if (!Object.hasOwn(allowed, flag))
        throw new Error(
          'Git flag ' + JSON.stringify(flag) + ' is not permitted for ' + subcommand + '.',
        );
      argv.push(arg);
      if (allowed[flag] && !arg.includes('=')) {
        const value = args[++i];
        if (value === undefined) throw new Error('Git flag ' + flag + ' requires a value.');
        if (flag === '-n' && !/^\d{1,4}$/.test(value)) throw new Error('git log -n needs a count.');
        argv.push(value);
      }
      continue;
    }
    // A long-form pathspec magic prefix such as `:(top,icase)` may itself contain `:`.
    const parts = [arg, arg.replace(/^:\([^)]*\)/, '')]
      .flatMap((form) => form.split(/[\\/:]/))
      .map((part) => part.replace(/^[!^]+/, ''));
    if (parts.some((part) => CREDENTIAL.test(part)))
      throw new Error('Git argument reaches a credential path.');
    if (parts.some((part) => SKILLS.test(part)))
      throw new Error('Git argument reaches .agents; skills are read only through activate_skill.');
    if (parts.some((part) => part.toLowerCase() === EXCLUDE_NAME))
      throw new Error('Git argument names the .agents exclude pathspec, which is reserved.');
    // Before `--`, diff, show and log read a bare argument as a revision first, where `~N`
    // is ancestry (`HEAD~1`); only the part after a `rev:path` colon is surely a path there.
    // A bare argument Git reads as a path is checked in excludeSkills and checkRealPaths.
    const colon = pathColon(arg);
    if (paths || !REVISIONS.has(subcommand)) refuseShortName(arg, arg);
    else if (colon !== -1) refuseShortName(arg, arg.slice(colon + 1));
    argv.push(arg);
  }
  return argv;
}

/**
 * Refuses a path that contains a Windows 8.3 short-name alias such as `AGENTS~1`. NTFS
 * resolves the alias to `.agents` (or `.ssh`, `.env`, ...) and Git for Windows accepts it as
 * a worktree pathspec, staging the content under a name no exclude or name check matches.
 */
function refuseShortName(arg: string, path: string): void {
  const parts = [path, path.replace(/^:\([^)]*\)/, '')]
    .flatMap((form) => form.split(/[\\/:]/))
    .map((part) => part.replace(/^[!^]+/, ''));
  if (parts.some((part) => SHORT_NAME.test(part)))
    throw new Error(
      'Git argument ' +
        JSON.stringify(arg) +
        ' contains a Windows short name (8.3 alias); name the path in full.',
    );
}

/**
 * Defence in depth for worktree paths: an argument that names an existing file or directory
 * is resolved with the platform's own path resolution (which expands 8.3 aliases and
 * symbolic links) and refused when it lands in `.agents`, a credential directory or outside
 * the workspace. Patterns, pathspec magic, `rev:path` forms and paths that do not exist yet
 * are left to the name checks.
 */
function checkRealPaths(root: string, subcommand: GitSubcommand, argv: string[]): void {
  const allowed = FLAGS[subcommand];
  let top: string | undefined;
  let paths = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!paths && arg === '--') {
      paths = true;
      continue;
    }
    if (!paths && arg.startsWith('-')) {
      if (allowed[arg]) i++;
      continue;
    }
    // `C:\...` is a path; any other `:` is pathspec magic or `rev:path`.
    if (/[*?[]/.test(arg) || arg.replace(/^[A-Za-z]:[\\/]/, '').includes(':')) continue;
    let real: string;
    try {
      real = realpathSync.native(resolve(root, arg));
    } catch {
      continue;
    }
    top ??= realpathSync.native(root);
    const rel = relative(top, real);
    const name = JSON.stringify(arg);
    if (/^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel))
      throw new Error('Git argument ' + name + ' resolves outside the workspace.');
    const parts = rel.split(/[\\/]/);
    if (parts.some((part) => CREDENTIAL.test(part)))
      throw new Error('Git argument ' + name + ' resolves to a credential path.');
    if (parts.some((part) => SKILLS.test(part)))
      throw new Error(
        'Git argument ' +
          name +
          ' resolves to .agents; skills are read only through activate_skill.',
      );
  }
}

/**
 * Subcommands whose output can carry file content or patches. `status`, `add` and `commit`
 * print names only and keep their arguments unchanged.
 */
function emitsContent(subcommand: GitSubcommand, argv: string[]): boolean {
  if (subcommand === 'show' || subcommand === 'diff') return true;
  if (subcommand !== 'log') return false;
  const end = argv.indexOf('--');
  return (end === -1 ? argv : argv.slice(0, end)).some(
    (arg, i, all) =>
      arg.startsWith('-') &&
      !LOG_NO_CONTENT.has(arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg) &&
      all[i - 1] !== '-n',
  );
}

type Git = (args: string[]) => GitResult;

/**
 * Index of the `:` that separates `<rev>` from `<path>`, or -1. Like Git, a `:` inside
 * `@{...}` or `^{...}` belongs to the revision.
 */
function pathColon(arg: string): number {
  let depth = 0;
  for (let i = 0; i < arg.length; i++) {
    const c = arg[i];
    if (c === '{') depth++;
    else if (depth > 0 && c === '}') depth--;
    else if (depth === 0 && c === ':') return i;
  }
  return -1;
}

/**
 * True when paths under `rev` start at the repository top, so the exclude applies: the index
 * (empty `rev`), a commit, or a commit's `^{tree}`. A bare tree id could be `.agents` itself.
 */
function rooted(git: Git, rev: string): boolean {
  const commit = (name: string) =>
    git(['rev-parse', '--verify', '--quiet', name + '^{commit}']).status === 0;
  if (rev === '' || commit(rev)) return true;
  const tree = /^(.+)\^\{tree\}$/.exec(rev);
  return tree !== null && commit(tree[1]!);
}

/**
 * The objects Git would read `arg` as, one per side of a range; empty when it is not a
 * revision. Tags are peeled, so a tag of a blob reports the blob.
 */
function revisionObjects(git: Git, arg: string): { negated: boolean; type: string }[] {
  const parsed = git(['rev-parse', '--revs-only', '--no-flags', arg]);
  if (parsed.status !== 0) return [];
  return parsed.stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const type = git(['cat-file', '-t', line.trim().replace(/^\^/, '') + '^{}']);
      return {
        negated: line.startsWith('^'),
        type: type.status === 0 ? type.stdout.trim() : 'unknown',
      };
    });
}

/**
 * Refuses a revision that reaches a blob or tree no pathspec filters: a blob without a path,
 * a blob or tree inside a range, a `rev:path` whose `rev` is not rooted, and (for `diff`,
 * which prints the content beneath a tree) a tree that is not a commit's root tree.
 */
function checkRevision(
  git: Git,
  subcommand: GitSubcommand,
  arg: string,
  objects: { negated: boolean; type: string }[],
): void {
  const name = JSON.stringify(arg);
  const single = objects.length === 1 && !objects[0]!.negated;
  for (const { type } of objects) {
    if (type !== 'blob' && type !== 'tree') continue;
    const colon = pathColon(arg);
    if (type === 'blob' && colon === -1)
      throw new Error('Git argument ' + name + ' names a blob without a path; use <rev>:<path>.');
    if (!single)
      throw new Error('Git argument ' + name + ' ranges over a blob or tree; name each one.');
    const ok =
      colon !== -1 ? rooted(git, arg.slice(0, colon)) : subcommand !== 'diff' || rooted(git, arg);
    if (!ok)
      throw new Error(
        'Git argument ' +
          name +
          ' names a tree outside a commit; use <rev>:<path> or <rev>^{tree}.',
      );
  }
}

/**
 * Keeps `.agents` content out of a content-emitting Git call. Revisions that reach a blob or
 * tree no pathspec filters are refused. The agent's arguments are split as Git splits them
 * (revisions until the first argument that is not one, paths after) and rebuilt with an
 * explicit `--`, so the appended exclude pathspec can never be read as a revision such as an
 * index blob. A two-blob `diff` (both `rev:path`, already checked) takes no pathspec and gets
 * none.
 */
function excludeSkills(git: Git, subcommand: GitSubcommand, argv: string[]): string[] {
  if (!emitsContent(subcommand, argv)) return argv;
  const end = argv.indexOf('--');
  const before = end === -1 ? argv : argv.slice(0, end);
  const after = end === -1 ? [] : argv.slice(end + 1);
  const options: string[] = [];
  const revisions: string[] = [];
  const paths: string[] = [];
  let blobs = 0;
  before.forEach((arg, i) => {
    if (arg.startsWith('-') || (subcommand === 'log' && before[i - 1] === '-n')) {
      options.push(arg);
      return;
    }
    if (paths.length > 0) {
      refuseShortName(arg, arg);
      paths.push(arg);
      return;
    }
    const objects = revisionObjects(git, arg);
    // Before an explicit `--` Git reads every argument as a revision.
    if (objects.length === 0 && end === -1) {
      refuseShortName(arg, arg);
      paths.push(arg);
      return;
    }
    checkRevision(git, subcommand, arg, objects);
    if (objects.length === 1 && objects[0]!.type === 'blob') blobs++;
    revisions.push(arg);
  });
  if (
    subcommand === 'diff' &&
    end === -1 &&
    paths.length === 0 &&
    revisions.length === 2 &&
    blobs === 2
  )
    return argv;
  return [...options, ...revisions, '--', ...paths, ...after, SKILLS_EXCLUDE];
}

/**
 * The minimal environment agent Git runs with; `home` is a throwaway directory. Nothing is
 * inherited but PATH and the locale, so no `GIT_*` variable from the harness's environment
 * (such as GIT_DIR, GIT_CONFIG_PARAMETERS or GIT_EXTERNAL_DIFF) reaches it (ADR 0063).
 */
function agentGitEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    LANG: process.env.LANG ?? 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    // No system-wide attributes file: no filter or diff driver attribute from outside the run.
    GIT_ATTR_NOSYSTEM: '1',
    // The environment overrides any configured editor; `false` fails, so nothing is edited.
    GIT_EDITOR: 'false',
    GIT_SEQUENCE_EDITOR: 'false',
    // A partial clone never fetches missing objects on the agent's behalf.
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_AUTHOR_NAME: 'tuig agent',
    GIT_AUTHOR_EMAIL: 'agent@tuig.invalid',
    GIT_COMMITTER_NAME: 'tuig agent',
    GIT_COMMITTER_EMAIL: 'agent@tuig.invalid',
  };
}

/** Runs `body` with the agent Git environment and a throwaway HOME, removed afterwards. */
function withAgentGit<T>(body: (env: NodeJS.ProcessEnv) => T): T {
  // A throwaway HOME keeps user aliases, credential helpers and global hooks out.
  const home = mkdtempSync(join(tmpdir(), 'tuig-git-home-'));
  try {
    return body(agentGitEnv(home));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const GITFILE_FIX =
  'Restore the run worktree .git file to name the Git directory recorded at run start, or start a new run.';

/**
 * The Git directory every host-side agent Git call pins with `--git-dir` (ADR 0063). With the
 * directory the harness recorded at run start (`recorded`), the worktree's `.git` must still
 * name it: a gitfile whose `gitdir:` resolves to it, or that directory itself. Anything else (a
 * gitfile pointing elsewhere, a symlink, a missing or oversized file) is refused with
 * TUIG_E_WORKSPACE, so a Git directory the agent built is never used. Without a recorded
 * directory only a real `.git` directory is used; a gitfile is never trusted.
 */
export function agentGitDir(root: string, recorded?: string): string {
  const refuse = (message: string): never => {
    throw new ProtectionError('TUIG_E_WORKSPACE', message, GITFILE_FIX);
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
  let expected: string;
  try {
    expected = realpathSync.native(recorded);
  } catch {
    return refuse('The Git directory recorded at run start is missing.');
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
      'The run worktree .git gitfile no longer names the Git directory recorded at run start.',
    );
  return expected;
}

/**
 * Settings forced on every host-side agent Git call, after the repository's own configuration,
 * so no configured program runs (ADR 0063): no editor, pager or global attributes file, no
 * automatic gc or maintenance, no transport, no submodule summary, no signing.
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
  'commit.gpgSign=false',
  'tag.gpgSign=false',
  'log.showSignature=false',
].flatMap((setting) => ['-c', setting]);

/**
 * A Git runner pinned to `gitDir` and the worktree `root`, so Git never discovers a repository
 * from the worktree's `.git`, with every configured filter driver switched off. Filter commands
 * live only in configuration, so each driver the effective configuration names (from any
 * source Git will read for this call) gets empty `clean`, `smudge` and `process` commands, which
 * Git treats as no filter, whatever `.gitattributes` or `info/attributes` assigns it.
 */
function pinnedGit(root: string, gitDir: string, env: NodeJS.ProcessEnv): Git {
  const base = ['--no-pager', '--git-dir=' + gitDir, '--work-tree=' + root, ...NEUTRAL_CONFIG];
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
  return (args) => runGit([...base, ...off, ...args], root, { env, timeoutMs: 10000 });
}

/**
 * Refuses a call while the index holds a submodule (gitlink) whose worktree path contains a
 * repository: status, diff, add and commit check such a submodule by running Git inside it,
 * where its own configuration (filters included) applies and nothing here can switch it off.
 * A run worktree never initialises submodules, so a repository there was made during the run.
 */
function refuseNestedRepositories(git: Git, root: string): void {
  const index = git(['ls-files', '--stage', '-z']);
  if (index.error || index.status !== 0) throw new Error('Could not read the Git index.');
  for (const entry of index.stdout.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const path = entry.slice(entry.indexOf('\t') + 1);
    let nested = false;
    try {
      lstatSync(join(root, path, '.git'));
      nested = true;
    } catch {
      nested = false;
    }
    if (nested)
      throw new Error(
        'Git submodule ' +
          JSON.stringify(path) +
          ' contains a repository; host-side Git would run its configuration. Remove the' +
          ' nested repository or the submodule entry first.',
      );
  }
}

/**
 * The worktree-relative paths an agent `git commit` with these arguments would include, as a
 * sorted superset (Step 5.1): every path staged against HEAD (or against the empty tree on an
 * unborn branch), plus every tracked path changed in the worktree when the commit takes `-a` or
 * `--all`. With a pathspec, Git commits the matching paths' worktree state instead, so both lists
 * are limited to that pathspec. Renames list both sides. Throws when the arguments are not
 * permitted or Git cannot list the paths, so the caller fails closed. Git is pinned to `gitDir`,
 * the directory recorded at run start (see agentGitDir).
 */
export function commitPaths(root: string, args: string[], gitDir?: string): string[] {
  const argv = gitArgv('commit', args);
  const pinned = agentGitDir(root, gitDir);
  let all = false;
  const pathspecs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      pathspecs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-m' || arg === '--message') i++;
    else if (arg === '-a' || arg === '--all') all = true;
    else if (!arg.startsWith('-')) pathspecs.push(arg);
  }
  return withAgentGit((env) => {
    const git = pinnedGit(root, pinned, env);
    refuseNestedRepositories(git, root);
    const list = (extra: string[]): string[] => {
      const result = git([
        '-c',
        'core.quotePath=false',
        'diff',
        '--name-only',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=none',
        ...extra,
        ...(pathspecs.length ? ['--', ...pathspecs] : []),
      ]);
      if (result.error || result.status !== 0)
        throw new Error('Could not list the paths this commit would include.');
      return result.stdout.split('\0').filter(Boolean);
    };
    const paths = new Set(list(['--cached']));
    if (all || pathspecs.length) for (const path of list([])) paths.add(path);
    return [...paths].sort();
  });
}

/**
 * Run an allow-listed Git subcommand inside the worktree with a minimal environment, pinned to
 * `gitDir`, the Git directory recorded at run start (see agentGitDir), with program-running
 * settings neutralised (ADR 0063).
 */
export function gitTool(
  root: string,
  subcommand: GitSubcommand,
  args: string[],
  gitDir?: string,
): GitToolResult {
  const argv = gitArgv(subcommand, args);
  const pinned = agentGitDir(root, gitDir);
  checkRealPaths(root, subcommand, argv);
  return withAgentGit((env) => {
    const git = pinnedGit(root, pinned, env);
    refuseNestedRepositories(git, root);
    const result = git([
      subcommand,
      ...FORCED[subcommand],
      ...excludeSkills(git, subcommand, argv),
    ]);
    const timeout = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    const output =
      result.stdout +
      result.stderr +
      (result.error ? '\nProcess failed: ' + result.error.message : '');
    return { output, status: timeout ? 'timeout' : result.status === 0 ? 'ok' : 'nonzero_exit' };
  });
}
