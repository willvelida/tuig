import { CLI_NAME } from './name.js';

export const ERRORS = {
  TUIG_E_SELFHOST_UNPINNED: {
    message: 'Self-hosting requires a verified pinned executable from a clean tagged commit.',
    fix: 'Follow docs/self-hosting.md: install the pin outside the repository, set selfHost.pinnedVersion/pinnedSha256, ensure the tag exists locally, and launch runs with that executable.',
  },
  TUIG_E_BINARY_UNDER_TEST: {
    message: 'The binary under test is missing, invalid or cannot be executed.',
    fix: 'Build the changed code with npm run build:binary, then pass its executable path to tuig checks --binary-under-test <path>.',
  },
  TUIG_E_CONTRACT: {
    message: 'Contract files under .tuig/contract/ are missing or malformed.',
    fix: 'Repair each file named in the error so it matches docs/reference/contract.md and schemas/contract-*.schema.json, then retry.',
  },
  TUIG_E_CONTRACT_MISSING: {
    message: 'Repository has no .tuig/contract/ directory.',
    fix: 'Create .tuig/contract/ with the files listed in docs/reference/contract.md, review them, then retry.',
  },
  TUIG_E_CONTRACT_CHECK: {
    message: 'Contract traceability check failed.',
    fix: `Fix each finding in data.findings (data.contractCheck.findings for a run) as described in docs/reference/contract.md, then run ${CLI_NAME} contract check again. An unreceipted_acceptance or unreceipted_answer finding needs a human to review the item and run ${CLI_NAME} contract accept or ${CLI_NAME} contract answer at a terminal.`,
  },
  TUIG_E_CONTRACT_ITEM: {
    message: 'The contract has no item with that ID.',
    fix: 'Check the REQ-NNN or OQ-NNN ID in .tuig/contract/requirements.yaml or open-questions.yaml, then retry.',
  },
  TUIG_E_CONTRACT_CHANGED: {
    message:
      'The contract changed while waiting for confirmation or for the receipt lock; nothing was written.',
    fix: 'Review the current contract and run the command again.',
  },
  TUIG_E_CONTRACT_TOO_LARGE: {
    message: 'The change would make a contract file exceed 1 MiB; nothing was written.',
    fix: `Reduce the file named in the message below 1 MiB with a reviewed edit (for progress.log, move older entries to an archive outside .tuig/contract/), keep it valid as described in docs/reference/contract.md, then run the command again.`,
  },
  TUIG_E_CONTRACT_WRITE: {
    message:
      'The receipt was recorded, but a contract file could not be replaced; the receipt is the authority.',
    fix: `Make sure .tuig/contract/ and the file named in the message are writable, then run the same command again to complete the contract edit and progress.log event. ${CLI_NAME} contract check and ${CLI_NAME} gate status show what is recorded.`,
  },
  TUIG_E_CONTRACT_RESTORE: {
    message:
      'An agent contract tool write failed and the previous run worktree contract could not be restored and verified; the run stopped with ERROR.',
    fix: `Do not resume this run. Inspect the failing contract tool result in ${CLI_NAME} runs show <id>, restore the .tuig/contract/ files it names in the run worktree from the run's last checkpoint commit, run ${CLI_NAME} contract check there, then start a new run.`,
  },
  TUIG_E_HUMAN_REQUIRED: {
    message: 'This command records a human decision and needs a person at a terminal.',
    fix: `Run it in an interactive terminal and confirm, or, for reviewed non-interactive use only, set TUIG_HUMAN_CI=1 (exactly). Agents must ask the human instead.`,
  },
  TUIG_E_HUMAN_DECLINED: {
    message: 'The human did not confirm; nothing was written.',
    fix: 'Review the item shown, then run the command again and answer y to confirm.',
  },
  TUIG_E_RECEIPT: {
    message: 'User receipt state is unreadable, invalid or cannot be written.',
    fix: `Inspect XDG_CONFIG_HOME/tuig/receipts.json (default ~/.config/tuig/receipts.json); it must be a regular file in the format in docs/reference/contract.md, and receipts.json.lock beside it, if present, must be a regular file. Then retry.`,
  },
  TUIG_E_RECEIPT_LOCKED: {
    message: 'User receipt state is locked by another process; nothing was written.',
    fix: `Wait for the other ${CLI_NAME} command to finish, then retry. If none is running, check that the process named in the message has exited, delete the lock file it names (and receipts.json.lock.break, if present), then retry.`,
  },
  TUIG_E_RECEIPT_UNVERIFIED: {
    message:
      'The receipt was written but is missing from user receipt state when re-read; the contract was not changed.',
    fix: `Make sure nothing else writes XDG_CONFIG_HOME/tuig/receipts.json (default ~/.config/tuig/receipts.json), then run the command again. ${CLI_NAME} gate status and ${CLI_NAME} contract check show what is recorded.`,
  },
  TUIG_E_RECEIPT_TOO_LARGE: {
    message:
      'Recording the receipt would make user receipt state exceed 16 MiB; nothing was written.',
    fix: `Copy XDG_CONFIG_HOME/tuig/receipts.json (default ~/.config/tuig/receipts.json) to an archive, then remove receipts for repository paths you no longer use, keeping the format in docs/reference/contract.md, and run the command again. Receipts for other repository paths never count for this one.`,
  },
  TUIG_E_DIRTY: {
    message: 'Run base has uncommitted changes.',
    fix: 'Review and commit or otherwise preserve your changes before starting a run.',
  },
  TUIG_E_RESUME: {
    message: 'Run cannot be resumed.',
    fix: 'Resume only cancelled or interrupted runs that have a checkpoint and were not resumed already, or a run awaiting a human at gate G2 once a human has answered its questions with tuig contract answer --run <id>; inspect with tuig runs show <id>.',
  },
  TUIG_E_SANDBOX: {
    message: 'A working OS sandbox is required for this mode but none is available.',
    fix: 'Install bubblewrap (Linux) or use sandbox-exec (macOS), confirm with tuig doctor, or use mode ask.',
  },
  TUIG_E_WORKSPACE: {
    message: 'Run workspace could not be created or used safely.',
    fix: 'Ensure .tuig/temp/ is gitignored and committed (tuig init adds it), that no tuig/run-<id> branch or worktree already exists, then retry.',
  },
  TUIG_E_ORACLE_REVIEW: {
    message: 'Task oracle has not been reviewed.',
    fix: 'Have the human review the oracle and record oracleReviewed: true before using this task.',
  },
  TUIG_E_EGRESS_DENIED: {
    message: 'Model endpoint is not allow-listed.',
    fix: 'Review and add the exact base URL to models.allowedEndpoints, or use a local endpoint.',
  },
  TUIG_E_MODEL_FORMAT: {
    message: 'Invalid model response format.',
    fix: 'Check the model server supports chat completions, tool calls and token usage.',
  },
  TUIG_E_MODEL_HTTP: {
    message: 'Model HTTP request failed.',
    fix: 'Check model endpoint availability and credentials; retry only after review.',
  },
  TUIG_E_REPLAY: {
    message: 'Replay response is missing or invalid.',
    fix: 'Select a complete recorded run with matching step indices.',
  },
  TUIG_E_CONFIG: {
    message: 'Configuration or trust state is invalid.',
    fix: 'Repair configuration or user trust state, then run ' + CLI_NAME + ' doctor.',
  },
  TUIG_E_PREREQUISITE: {
    message: 'Required tooling is unavailable.',
    fix: 'Install or enable the tools listed in doctor checks.',
  },
  TUIG_E_DOC_TOPIC: {
    message: 'Unknown documentation topic.',
    fix: 'Run ' + CLI_NAME + ' docs get commands.',
  },
  TUIG_E_USAGE: { message: 'Invalid command arguments.', fix: `Run ${CLI_NAME} --help.` },
  TUIG_E_OUTPUT: {
    message: 'Invalid TUIG_OUTPUT value.',
    fix: 'Set TUIG_OUTPUT to json or text, or unset it.',
  },
  TUIG_E_UNCONFIGURED: { message: 'Repository is not configured.', fix: `Run ${CLI_NAME} init.` },
  TUIG_E_UNTRUSTED: {
    message: 'Repository is not trusted.',
    fix: `Review the repository, then run ${CLI_NAME} trust.`,
  },
  TUIG_E_POLICY_DENIED: {
    message: 'Action denied by policy.',
    fix: 'Review the requested action and repository policy.',
  },
} as const;
export type ErrorCode = keyof typeof ERRORS;
export type CliError = { code: ErrorCode; message: string; fix: string };
export function cliError(code: ErrorCode, message?: string): CliError {
  return { code, message: message ?? ERRORS[code].message, fix: ERRORS[code].fix };
}
export function codedError(
  code: ErrorCode,
  message?: string,
): Error & { code: ErrorCode; fix: string } {
  const error = cliError(code, message);
  return Object.assign(new Error(error.message), { code, fix: error.fix });
}
