import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { codedError } from '../cli/errors.js';
import { HARNESS_IDENTITY, gitOutput, runGit } from './git.js';
import { ProtectionError } from './protection-error.js';
import {
  harnessGit,
  pinnedOutput,
  registeredGitDir,
  stageWorktree,
  type PinnedGit,
} from './worktree-git.js';

/** One isolated Git worktree for one run. The main checkout is never modified. */
export type Workspace = {
  id: string;
  /** Canonical root of the human's main checkout. */
  root: string;
  /** Worktree directory the agent works in. */
  path: string;
  branch: string;
  /** Commit the run started from. */
  base: string;
  /**
   * Git directory recorded for the worktree (ADR 0063). Every harness Git call on the worktree
   * is pinned to it after checking the worktree's `.git` still names it. Absent for a plain
   * repository used directly, whose real `.git` directory is then the only one trusted.
   */
  gitDir?: string;
};

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** Pinned Git for the harness's own calls on the worktree (refuses a changed `.git`). */
export function worktreeGit(workspace: Workspace): PinnedGit {
  return harnessGit(workspace.path, workspace.gitDir);
}

export function worktreeDirectory(root: string, id: string): string {
  return join(root, '.tuig', 'temp', 'worktrees', id);
}

export function checkpointRef(id: string, turn: number): string {
  return 'refs/tuig/checkpoints/' + id + '/' + turn;
}

function refuseSymlinks(root: string, path: string): void {
  let current = root;
  for (const part of relative(root, path).split(/[\\/]/)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink())
        throw codedError('TUIG_E_WORKSPACE', 'Run workspace path contains a symlink.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/** Status of the main checkout, including untracked files, excluding ignored ones. */
export function mainStatus(root: string): string {
  // No optional locks: a plain status would refresh and rewrite the main index.
  return gitOutput(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], root);
}

/**
 * Create a worktree on tuig/run-<id> from the clean HEAD of the main checkout.
 * Refuses a dirty base so a run never starts from, or mixes with, unsaved work.
 */
export function createWorkspace(root: string, id: string): Workspace {
  if (!RUN_ID.test(id)) throw codedError('TUIG_E_WORKSPACE', 'Invalid run id.');
  const canonical = realpathSync(root);
  if (mainStatus(canonical)) throw codedError('TUIG_E_DIRTY');
  const base = gitOutput(['rev-parse', '--verify', 'HEAD^{commit}'], canonical);
  const branch = 'tuig/run-' + id;
  if (runGit(['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], canonical).status === 0)
    throw codedError('TUIG_E_WORKSPACE', 'Run branch already exists.');
  const path = worktreeDirectory(canonical, id);
  refuseSymlinks(canonical, path);
  // The worktree lives inside the main checkout, so it must be ignored there.
  if (runGit(['check-ignore', '--quiet', '--no-index', path], canonical).status !== 0)
    throw codedError('TUIG_E_WORKSPACE', '.tuig/temp/ is not ignored by Git.');
  mkdirSync(join(canonical, '.tuig', 'temp', 'worktrees'), { recursive: true, mode: 0o700 });
  gitOutput(['worktree', 'add', '--quiet', '-b', branch, path, base], canonical);
  if (mainStatus(canonical))
    throw codedError('TUIG_E_WORKSPACE', 'Creating the worktree changed the main checkout.');
  // Taken from the main repository's registration, before anything else touches the worktree.
  const gitDir = registeredGitDir(canonical, path);
  if (gitDir === undefined)
    throw codedError('TUIG_E_WORKSPACE', 'The new run worktree is not registered with Git.');
  return { id, root: canonical, path: realpathSync(path), branch, base, gitDir };
}

/**
 * Reattach to an existing run workspace, verifying it is still the run's worktree. `gitDir` is
 * the Git directory recorded for it at run start; without one, the directory the main repository
 * registered for the worktree is used (never the worktree's own `.git`).
 */
export function openWorkspace(root: string, id: string, base: string, gitDir?: string): Workspace {
  if (!RUN_ID.test(id)) throw codedError('TUIG_E_WORKSPACE', 'Invalid run id.');
  const canonical = realpathSync(root);
  const path = worktreeDirectory(canonical, id);
  refuseSymlinks(canonical, path);
  const branch = 'tuig/run-' + id;
  const missing = () => codedError('TUIG_E_WORKSPACE', 'Run worktree is missing.');
  if (!existsSync(path)) throw missing();
  const recorded = gitDir ?? registeredGitDir(canonical, path);
  if (recorded === undefined) throw missing();
  let current: string;
  try {
    current = pinnedOutput(harnessGit(path, recorded), ['symbolic-ref', '--quiet', 'HEAD']);
  } catch (error) {
    if (error instanceof ProtectionError) throw error;
    throw missing();
  }
  if (current !== 'refs/heads/' + branch)
    throw codedError('TUIG_E_WORKSPACE', 'Run worktree is not on its run branch.');
  return { id, root: canonical, path: realpathSync(path), branch, base, gitDir: recorded };
}

/**
 * Tree object of the worktree's current files (tracked and untracked, honouring
 * .gitignore). Uses a private index so the agent's index and branch stay untouched.
 * Submodule entries in HEAD keep their recorded commit (see stageWorktree).
 */
export function snapshotTree(
  workspace: Workspace,
  git: PinnedGit = worktreeGit(workspace),
): string {
  const directory = mkdtempSync(join(tmpdir(), 'tuig-index-'));
  try {
    const extraEnv = { GIT_INDEX_FILE: join(directory, 'index') };
    return stageWorktree((args) => pinnedOutput(git, args, { extraEnv }), 'HEAD', directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Record the worktree state before a turn on refs/tuig/checkpoints/<id>/<turn>. */
export function checkpoint(
  workspace: Workspace,
  turn: number,
): { ref: string; commit: string; tree: string } {
  if (!Number.isSafeInteger(turn) || turn < 0) throw new Error('Invalid checkpoint turn.');
  const git = worktreeGit(workspace);
  const tree = snapshotTree(workspace, git);
  const head = pinnedOutput(git, ['rev-parse', '--verify', 'HEAD^{commit}']);
  const ref = checkpointRef(workspace.id, turn);
  const existing = git(['rev-parse', '--verify', '--quiet', ref + '^{commit}']);
  if (existing.status === 0) {
    // A resumed run re-enters the turn it was restored to; the same state reuses the ref.
    const commit = existing.stdout.trim();
    if (pinnedOutput(git, ['rev-parse', commit + '^{tree}']) === tree) return { ref, commit, tree };
    throw codedError(
      'TUIG_E_WORKSPACE',
      'Checkpoint ' + ref + ' already exists with other content.',
    );
  }
  const commit = pinnedOutput(
    git,
    ['commit-tree', tree, '-p', head, '-m', 'tuig checkpoint ' + workspace.id + ' turn ' + turn],
    { extraEnv: HARNESS_IDENTITY },
  );
  // An empty old value means the ref must not already exist.
  pinnedOutput(git, ['update-ref', ref, commit, '']);
  return { ref, commit, tree };
}

/** Binary patch from the run's base to the worktree's current files. */
export function diffPatch(workspace: Workspace): string {
  const git = worktreeGit(workspace);
  const tree = snapshotTree(workspace, git);
  const result = git([
    'diff',
    '--binary',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    workspace.base,
    tree,
  ]);
  if (result.error || result.status !== 0) throw new Error('Cannot produce run diff.');
  return result.stdout;
}

/**
 * Remove the worktree but keep the branch: any uncommitted state is first
 * committed onto tuig/run-<id>, so nothing the run produced is lost.
 */
export function cleanupWorkspace(workspace: Workspace): { branch: string; commit: string } {
  const git = worktreeGit(workspace);
  const tree = snapshotTree(workspace, git);
  const head = pinnedOutput(git, ['rev-parse', '--verify', 'HEAD^{commit}']);
  let commit = head;
  if (pinnedOutput(git, ['rev-parse', head + '^{tree}']) !== tree) {
    commit = pinnedOutput(
      git,
      ['commit-tree', tree, '-p', head, '-m', 'tuig run ' + workspace.id + ' final state'],
      { extraEnv: HARNESS_IDENTITY },
    );
    pinnedOutput(git, ['update-ref', 'refs/heads/' + workspace.branch, commit, head]);
  }
  // Runs in the main checkout; --force skips the status Git would otherwise run in the worktree.
  gitOutput(['worktree', 'remove', '--force', workspace.path], workspace.root);
  return { branch: workspace.branch, commit };
}

/** One-line summary of the worktree's changes since the base, for approval prompts. */
export function diffStat(workspace: Workspace): string {
  const git = worktreeGit(workspace);
  const tree = snapshotTree(workspace, git);
  return pinnedOutput(git, [
    'diff',
    '--shortstat',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    workspace.base,
    tree,
  ]);
}

/**
 * Put the worktree back to a checkpoint: the run branch and index return to
 * the commit the checkpoint was taken on, and the files to the checkpoint's
 * tree. Files added since are removed; ignored files are left alone.
 */
export function restoreCheckpoint(
  workspace: Workspace,
  ref: string,
): { commit: string; tree: string } {
  const git = worktreeGit(workspace);
  const commit = pinnedOutput(git, ['rev-parse', '--verify', ref + '^{commit}']);
  const tree = pinnedOutput(git, ['rev-parse', commit + '^{tree}']);
  const parent = pinnedOutput(git, ['rev-parse', '--verify', commit + '^1']);
  const current = snapshotTree(workspace, git);
  const added = git([
    'diff',
    '--name-only',
    '-z',
    '--no-renames',
    '--no-ext-diff',
    '--no-textconv',
    '--diff-filter=A',
    tree,
    current,
  ]);
  if (added.error || added.status !== 0)
    throw new Error('Cannot compare worktree with checkpoint.');
  for (const path of added.stdout.split('\0').filter(Boolean))
    rmSync(join(workspace.path, path), { force: true });
  pinnedOutput(git, ['update-ref', 'refs/heads/' + workspace.branch, parent]);
  pinnedOutput(git, ['read-tree', parent]);
  const directory = mkdtempSync(join(tmpdir(), 'tuig-restore-'));
  try {
    const extraEnv = { GIT_INDEX_FILE: join(directory, 'index') };
    pinnedOutput(git, ['read-tree', tree], { extraEnv });
    pinnedOutput(git, ['checkout-index', '--all', '--force'], { extraEnv });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  if (snapshotTree(workspace, git) !== tree)
    throw codedError('TUIG_E_WORKSPACE', 'Restored worktree does not match ' + ref + '.');
  return { commit, tree };
}
