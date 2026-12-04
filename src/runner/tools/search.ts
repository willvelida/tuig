import { spawnSync } from 'node:child_process';
import { withoutHumanOptIns } from '../../engine/human-env.js';
import type { Sandbox } from '../../sandbox/index.js';
import { workspacePath } from './paths.js';
import { runProcess, type ProcessOptions, type ProcessResult } from './run.js';

/** The environment ripgrep runs with: the parent's, minus the human opt-ins (ADR 0051). */
export function searchEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withoutHumanOptIns(env);
}

/** Limits for one search: ripgrep is stopped after 5 s or 64 MiB of output. */
export const SEARCH_LIMITS = { timeoutMs: 5000, outputBytes: 64 * 1024 * 1024 } as const;

const FAILED = 'Search failed; verify ripgrep is installed and the pattern is valid.';

/** The fixed ripgrep argv: no flags come from the agent, and the pattern follows `--`. */
export function searchArgv(pattern: string): string[] {
  const args = [
    'rg',
    '--line-number',
    '--no-heading',
    '--color',
    'never',
    '--hidden',
    '--max-count',
    '100',
  ];
  for (const glob of [
    '.git',
    '.tuig',
    '.env*',
    '.aws',
    '.ssh',
    '.azure',
    '.config',
    '.agents',
    'tests-hidden',
    'credentials*',
  ])
    args.push('--glob', '!' + glob);
  args.push('--', pattern, '.');
  return args;
}

/** Runs ripgrep directly, unconfined, with the search environment. */
export function search(root: string, path: string, pattern: string): string {
  const cwd = workspacePath(root, path);
  const argv = searchArgv(pattern);
  const result = spawnSync(argv[0]!, argv.slice(1), {
    cwd,
    env: searchEnv(),
    encoding: 'utf8',
    timeout: SEARCH_LIMITS.timeoutMs,
    maxBuffer: SEARCH_LIMITS.outputBytes,
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error(FAILED);
  return result.stdout;
}

export type SearchOptions = {
  /** OS sandbox that confines ripgrep, as for run commands; absent runs ripgrep directly. */
  sandbox?: Sandbox;
  /** Host-only oracle directories hidden from the confined ripgrep. */
  hiddenReadPaths?: string[];
  signal?: AbortSignal;
  /** The sandbox-aware runner; tests substitute a stub. */
  run?: (
    root: string,
    argv: string[],
    cwd: string,
    timeoutMs: number,
    options: ProcessOptions,
    maxOutput?: number,
  ) => Promise<ProcessResult>;
};

/**
 * The agent `search` tool. With a sandbox, ripgrep runs through the same sandbox-aware runner as
 * `run` commands and `search_knowledge` (ADR 0034, ADR 0056): writes confined to the worktree,
 * the real home, personal mounts and host-only oracle paths hidden, no network, and the runner's
 * minimal environment. Without one it runs directly, as before.
 */
export async function searchTool(
  root: string,
  path: string,
  pattern: string,
  options: SearchOptions = {},
): Promise<string> {
  if (!options.sandbox) return search(root, path, pattern);
  // Same workspace check as the direct path, before anything starts.
  workspacePath(root, path);
  let result: ProcessResult;
  try {
    result = await (options.run ?? runProcess)(
      root,
      searchArgv(pattern),
      path,
      SEARCH_LIMITS.timeoutMs,
      {
        sandbox: options.sandbox,
        ...(options.hiddenReadPaths ? { hiddenReadPaths: options.hiddenReadPaths } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      SEARCH_LIMITS.outputBytes,
    );
  } catch {
    throw new Error(FAILED);
  }
  if (result.status === 'cancelled') throw new Error('Search was cancelled.');
  if (result.overflow || result.status === 'timeout') throw new Error(FAILED);
  if (result.exitCode === 0) return result.stdout;
  // Exit 1 is "no matches" only when nothing was written to stderr: a sandbox that could not
  // start ripgrep also exits 1, with its reason on stderr.
  if (result.exitCode === 1 && result.output === result.stdout) return result.stdout;
  throw new Error(FAILED);
}
