/**
 * A refusal that protects the run's integrity, with the code and the fix the human sees. Lives
 * in its own module so the worktree Git helper can throw it without importing the protected-test
 * checks (which import the workspace module that uses that helper).
 */
export class ProtectionError extends Error {
  readonly next_action: string;
  constructor(
    readonly code: 'TUIG_E_CONFIG' | 'TUIG_E_WORKSPACE',
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = 'ProtectionError';
    this.next_action = fix;
  }
}
