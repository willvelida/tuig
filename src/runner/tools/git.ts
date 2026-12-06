import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { type GitResult } from '../../engine/git.js';
import { ProtectionError } from '../../engine/protection-error.js';
import { gitlinkPaths, pinnedGit, trustedGitDir } from '../../engine/worktree-git.js';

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

/**
 * The Git directory every host-side agent Git call pins with `--git-dir` (ADR 0063): the one the
 * harness recorded at run start, which the worktree's `.git` must still name (see trustedGitDir);
 * anything else is refused with TUIG_E_WORKSPACE. Without a recorded directory only a real `.git`
 * directory is used; a gitfile is never trusted.
 */
export function agentGitDir(root: string, recorded?: string): string {
  return trustedGitDir(root, recorded);
}

/** Settings forced on agent Git calls on top of the shared neutral ones: no signing. */
const AGENT_CONFIG: readonly string[] = [
  'commit.gpgSign=false',
  'tag.gpgSign=false',
  'log.showSignature=false',
].flatMap((setting) => ['-c', setting]);

/**
 * Refuses a call while HEAD or the index holds a submodule (gitlink) entry, whether or not a
 * repository is at its path now: status, diff, add and commit check such a submodule by running
 * Git inside it, where its own configuration (filters included) applies and nothing here can
 * switch it off, and the repository can be put back between calls. A gitlink in HEAD would also
 * reach the harness's own snapshots. Adding an untracked nested repository runs nothing in it;
 * refuseNestedRepositories refuses such an add (or commit) first, so the agent is not locked out.
 */
function refuseSubmodules(git: Git): void {
  const index = git(['ls-files', '--stage', '-z']);
  if (index.error || index.status !== 0) throw new Error('Could not read the Git index.');
  let path = gitlinkPaths(index.stdout)[0];
  let where = 'index';
  if (
    path === undefined &&
    git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).status === 0
  ) {
    const head = git(['ls-tree', '-r', '-z', '--full-tree', 'HEAD']);
    if (head.error || head.status !== 0) throw new Error('Could not read the HEAD tree.');
    path = gitlinkPaths(head.stdout)[0];
    where = 'HEAD';
  }
  if (path !== undefined)
    throw new Error(
      'Git submodule ' +
        JSON.stringify(path) +
        ' is in the ' +
        where +
        '; host-side Git would run Git inside it under its own configuration, so agent Git is' +
        ' refused while any submodule entry exists.',
    );
}

/** What to do instead of an agent `git add` or `commit` refused for a nested repository (ADR 0063). */
export const NESTED_REPOSITORY_FIX =
  "Remove or rename the nested repository's .git, or leave its directory out of the add or" +
  ' commit (a narrower pathspec, an :(exclude) pathspec or a .gitignore entry), then try again.';

/** True when `path` is a directory with a `.git` entry (file, directory or link) in it. */
function holdsDotGit(path: string): boolean {
  try {
    if (!lstatSync(path).isDirectory()) return false;
    lstatSync(join(path, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuses an agent `git add` or `git commit` that would stage a nested repository as a submodule
 * (gitlink) entry, before Git runs: once staged, refuseSubmodules refuses every later agent Git
 * call and no agent verb can unstage it, and a committed one would reach HEAD (ADR 0063). Up to
 * two read-only listings, run with the same pinned Git:
 * - for `add` other than `-u` (which adds nothing untracked): untracked paths within the add's
 *   pathspec, honouring ignore rules (`ls-files --others --exclude-standard`). Git descends into
 *   untracked directories exactly as `add` does and stops at a nested repository, which it lists
 *   as `dir/`; it only reads that repository's `.git` and runs nothing in it. A commit never adds
 *   an untracked path, so it skips this listing;
 * - tracked paths changed in the worktree (`ls-files --modified`) that are now a directory holding
 *   a `.git`, which `add`, `commit -a` and `commit <pathspec>` would stage as a gitlink in place of
 *   the file. This listing is not limited to the pathspec (`add b/` stages tracked file `b` as a
 *   gitlink, but `ls-files -- b/` does not match it), so such a directory refuses any add, and any
 *   commit that takes `-a` or a pathspec.
 * A plain `add` without a pathspec adds nothing, and a plain `commit` commits only the index
 * (where refuseSubmodules already refuses a gitlink); neither is checked. A listing that fails
 * (for example a pathspec outside the repository, which the call would reject too) is returned as
 * the call's result, so the add or commit never runs unchecked.
 */
function refuseNestedRepositories(
  root: string,
  git: Git,
  subcommand: 'add' | 'commit',
  argv: string[],
): GitResult | undefined {
  let update = false;
  let all = false;
  const pathspecs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      pathspecs.push(...argv.slice(i + 1));
      break;
    }
    // Only commit's `-m`/`--message` take a value (gitArgv keeps `--message=x` as one argument).
    if (arg === '-m' || arg === '--message') i++;
    else if (subcommand === 'add' && (arg === '-u' || arg === '--update')) update = true;
    else if (arg === '-A' || arg === '-a' || arg === '--all') all = true;
    else if (!arg.startsWith('-')) pathspecs.push(arg);
  }
  if (!update && !all && pathspecs.length === 0) return undefined;
  const refuse = (path: string): never => {
    throw new ProtectionError(
      'TUIG_E_WORKSPACE',
      'Git ' +
        subcommand +
        ' would stage the nested repository ' +
        JSON.stringify(path) +
        ' as a submodule entry, after which agent Git is refused; nothing was staged. ' +
        NESTED_REPOSITORY_FIX,
      NESTED_REPOSITORY_FIX,
    );
  };
  if (subcommand === 'add' && (!update || all)) {
    const others = git([
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      ...(pathspecs.length ? ['--', ...pathspecs] : []),
    ]);
    if (others.error || others.status !== 0) return others;
    const nested = others.stdout.split('\0').find((path) => path.endsWith('/'));
    if (nested !== undefined) refuse(nested.slice(0, -1));
  }
  const modified = git(['ls-files', '--modified', '-z']);
  if (modified.error || modified.status !== 0) return modified;
  for (const path of modified.stdout.split('\0'))
    if (path !== '' && holdsDotGit(join(root, path))) refuse(path);
  return undefined;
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
    const git: Git = pinnedGit(root, pinned, env, AGENT_CONFIG);
    refuseSubmodules(git);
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
    const git: Git = pinnedGit(root, pinned, env, AGENT_CONFIG);
    refuseSubmodules(git);
    const failed =
      subcommand === 'add' || subcommand === 'commit'
        ? refuseNestedRepositories(root, git, subcommand, argv)
        : undefined;
    const result =
      failed ?? git([subcommand, ...FORCED[subcommand], ...excludeSkills(git, subcommand, argv)]);
    const timeout = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    const output =
      result.stdout +
      result.stderr +
      (result.error ? '\nProcess failed: ' + result.error.message : '');
    return { output, status: timeout ? 'timeout' : result.status === 0 ? 'ok' : 'nonzero_exit' };
  });
}
