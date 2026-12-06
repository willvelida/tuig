import { realpathSync } from 'node:fs';
import type { Workspace } from './workspace.js';
import { ProtectionError } from './protection-error.js';
import { harnessGit, pinnedOutput, type PinnedGit } from './worktree-git.js';

export type WorkspaceIdentity = { gitDir: string; commonDir: string };
function identity(git: PinnedGit): WorkspaceIdentity {
  return {
    gitDir: realpathSync(pinnedOutput(git, ['rev-parse', '--absolute-git-dir'])),
    commonDir: realpathSync(
      pinnedOutput(git, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ),
  };
}
/**
 * The Git and common directories of the worktree, read with Git pinned to the directory
 * recorded for it (ADR 0063), so the worktree's `.git` must still name that directory.
 */
export function workspaceIdentity(workspace: Workspace): WorkspaceIdentity {
  return identity(harnessGit(workspace.path, workspace.gitDir));
}
export function verifyWorkspace(workspace: Workspace, expected: WorkspaceIdentity): void {
  try {
    // Pinned to the recorded directory: a `.git` naming any other (or hard-linked) is refused.
    const git = harnessGit(workspace.path, expected.gitDir);
    const actual = identity(git);
    if (
      actual.gitDir !== expected.gitDir ||
      actual.commonDir !== expected.commonDir ||
      pinnedOutput(git, ['symbolic-ref', '--quiet', 'HEAD']) !== 'refs/heads/' + workspace.branch
    )
      throw new Error('identity');
  } catch {
    throw new ProtectionError(
      'TUIG_E_WORKSPACE',
      'Run workspace Git identity or branch changed.',
      'Restore the original run worktree Git metadata and branch, then retry with a new run.',
    );
  }
}
