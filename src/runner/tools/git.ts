import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGit } from '../../engine/git.js';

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
/** Log flags that print names or summaries only; any other log flag gets the exclude too. */
const LOG_NO_CONTENT = new Set(['--oneline', '--stat', '--name-only', '--name-status', '-n']);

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
    argv.push(arg);
  }
  return argv;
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

/**
 * Keeps `.agents` content out of a content-emitting Git call. Revision arguments that name a
 * blob without a path (an object id or a tag) are refused, since no pathspec filters a blob.
 * The exclude pathspec is appended after the agent's own pathspecs; Git accepts magic pathspecs
 * without `--`, so arguments the agent left to Git's revision/path guessing keep their meaning.
 * A two-blob `diff` (both `rev:path`, already checked) takes no pathspec and gets none.
 */
function excludeSkills(
  root: string,
  subcommand: GitSubcommand,
  argv: string[],
  env: NodeJS.ProcessEnv,
): string[] {
  if (!emitsContent(subcommand, argv)) return argv;
  const end = argv.indexOf('--');
  const before = end === -1 ? argv : argv.slice(0, end);
  const positional = before.filter(
    (arg, i) => !arg.startsWith('-') && !(subcommand === 'log' && before[i - 1] === '-n'),
  );
  const blobs = positional.filter((arg) => {
    // `^{}` peels a tag; after `rev:path` it would become part of the path, so it is left off.
    const name = arg.includes(':') ? arg : arg + '^{}';
    const type = runGit(['cat-file', '-t', name], root, { env, timeoutMs: 10000 });
    return type.status === 0 && type.stdout.trim() === 'blob';
  });
  const bare = blobs.find((arg) => !arg.includes(':'));
  if (bare !== undefined)
    throw new Error(
      'Git argument ' + JSON.stringify(bare) + ' names a blob without a path; use <rev>:<path>.',
    );
  if (subcommand === 'diff' && end === -1 && positional.length === 2 && blobs.length === 2)
    return argv;
  return [...argv, SKILLS_EXCLUDE];
}

/** Run an allow-listed Git subcommand inside the worktree with a minimal environment. */
export function gitTool(root: string, subcommand: GitSubcommand, args: string[]): GitToolResult {
  const argv = gitArgv(subcommand, args);
  // A throwaway HOME keeps user aliases, credential helpers and global hooks out.
  const home = mkdtempSync(join(tmpdir(), 'tuig-git-home-'));
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LANG: process.env.LANG ?? 'C.UTF-8',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
      PAGER: 'cat',
      GIT_AUTHOR_NAME: 'tuig agent',
      GIT_AUTHOR_EMAIL: 'agent@tuig.invalid',
      GIT_COMMITTER_NAME: 'tuig agent',
      GIT_COMMITTER_EMAIL: 'agent@tuig.invalid',
    };
    const result = runGit(
      [
        '-c',
        'commit.gpgSign=false',
        '-c',
        'log.showSignature=false',
        subcommand,
        ...FORCED[subcommand],
        ...excludeSkills(root, subcommand, argv, env),
      ],
      root,
      { env, timeoutMs: 10000 },
    );
    const timeout = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
    const output =
      result.stdout +
      result.stderr +
      (result.error ? '\nProcess failed: ' + result.error.message : '');
    return { output, status: timeout ? 'timeout' : result.status === 0 ? 'ok' : 'nonzero_exit' };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
