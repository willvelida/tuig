# Error codes

Generated from src/cli/errors.ts. Run npm run docs:errors to regenerate.

| Code | Message | Fix |
|---|---|---|
| TUIG_E_SELFHOST_UNPINNED | Self-hosting requires a verified pinned executable from a clean tagged commit. | Follow docs/self-hosting.md: install the pin outside the repository, set selfHost.pinnedVersion/pinnedSha256, ensure the tag exists locally, and launch runs with that executable. |
| TUIG_E_BINARY_UNDER_TEST | The binary under test is missing, invalid or cannot be executed. | Build the changed code with npm run build:binary, then pass its executable path to tuig checks --binary-under-test <path>. |
| TUIG_E_CONTRACT | Contract files under .tuig/contract/ are missing or malformed. | Repair each file named in the error so it matches docs/reference/contract.md and schemas/contract-*.schema.json, then retry. |
| TUIG_E_CONTRACT_MISSING | Repository has no .tuig/contract/ directory. | Create .tuig/contract/ with the files listed in docs/reference/contract.md, review them, then retry. |
| TUIG_E_CONTRACT_CHECK | Contract traceability check failed. | Fix each finding in data.findings (data.contractCheck.findings for a run) as described in docs/reference/contract.md, then run tuig contract check again. An unreceipted_acceptance or unreceipted_answer finding needs a human to review the item and run tuig contract accept or tuig contract answer at a terminal. |
| TUIG_E_CONTRACT_ITEM | The contract has no item with that ID. | Check the REQ-NNN or OQ-NNN ID in .tuig/contract/requirements.yaml or open-questions.yaml, then retry. |
| TUIG_E_CONTRACT_CHANGED | The contract changed while waiting for confirmation or for the receipt lock; nothing was written. | Review the current contract and run the command again. |
| TUIG_E_CONTRACT_TOO_LARGE | The change would make a contract file exceed 1 MiB; nothing was written. | Reduce the file named in the message below 1 MiB with a reviewed edit (for progress.log, move older entries to an archive outside .tuig/contract/), keep it valid as described in docs/reference/contract.md, then run the command again. |
| TUIG_E_CONTRACT_WRITE | The receipt was recorded, but a contract file could not be replaced; the receipt is the authority. | Make sure .tuig/contract/ and the file named in the message are writable, then run the same command again to complete the contract edit and progress.log event. tuig contract check and tuig gate status show what is recorded. |
| TUIG_E_CONTRACT_RESTORE | An agent contract tool write failed and the previous run worktree contract could not be restored and verified; the run stopped with ERROR. | Do not resume this run. Inspect the failing contract tool result in tuig runs show <id>, restore the .tuig/contract/ files it names in the run worktree from the run's last checkpoint commit, run tuig contract check there, then start a new run. |
| TUIG_E_HUMAN_REQUIRED | This command records a human decision and needs a person at a terminal. | Run it in an interactive terminal and confirm, or, for reviewed non-interactive use only, set TUIG_HUMAN_CI=1 (exactly). Agents must ask the human instead. |
| TUIG_E_HUMAN_DECLINED | The human did not confirm; nothing was written. | Review the item shown, then run the command again and answer y to confirm. |
| TUIG_E_RECEIPT | User receipt state is unreadable, invalid or cannot be written. | Inspect XDG_CONFIG_HOME/tuig/receipts.json (default ~/.config/tuig/receipts.json); it must be a regular file in the format in docs/reference/contract.md, and receipts.json.lock beside it, if present, must be a regular file. Then retry. |
| TUIG_E_RECEIPT_LOCKED | User receipt state is locked by another process; nothing was written. | Wait for the other tuig command to finish, then retry. If none is running, check that the process named in the message has exited, delete the lock file it names (and receipts.json.lock.break, if present), then retry. |
| TUIG_E_RECEIPT_UNVERIFIED | The receipt was written but is missing from user receipt state when re-read; the contract was not changed. | Make sure nothing else writes XDG_CONFIG_HOME/tuig/receipts.json (default ~/.config/tuig/receipts.json), then run the command again. tuig gate status and tuig contract check show what is recorded. |
| TUIG_E_RECEIPT_TOO_LARGE | Recording the receipt would make user receipt state exceed 16 MiB; nothing was written. | Copy XDG_CONFIG_HOME/tuig/receipts.json (default ~/.config/tuig/receipts.json) to an archive, then remove receipts for repository paths you no longer use, keeping the format in docs/reference/contract.md, and run the command again. Receipts for other repository paths never count for this one. |
| TUIG_E_DIRTY | Run base has uncommitted changes. | Review and commit or otherwise preserve your changes before starting a run. |
| TUIG_E_RESUME | Run cannot be resumed. | Resume only cancelled or interrupted runs that have a checkpoint and were not resumed already, or a run awaiting a human at gate G2 once a human has answered its questions with tuig contract answer --run <id>; inspect with tuig runs show <id>. |
| TUIG_E_SANDBOX | A working OS sandbox is required for this mode but none is available. | Install bubblewrap (Linux) or use sandbox-exec (macOS), confirm with tuig doctor, or use mode ask. |
| TUIG_E_WORKSPACE | Run workspace could not be created or used safely. | Ensure .tuig/temp/ is gitignored and committed (tuig init adds it), that no tuig/run-<id> branch or worktree already exists, then retry. |
| TUIG_E_ORACLE_REVIEW | Task oracle has not been reviewed. | Have the human review the oracle and record oracleReviewed: true before using this task. |
| TUIG_E_EGRESS_DENIED | Model endpoint is not allow-listed. | Review and add the exact base URL to models.allowedEndpoints, or use a local endpoint. |
| TUIG_E_MODEL_FORMAT | Invalid model response format. | Check the model server supports chat completions, tool calls and token usage. |
| TUIG_E_MODEL_HTTP | Model HTTP request failed. | Check model endpoint availability and credentials; retry only after review. |
| TUIG_E_REPLAY | Replay response is missing or invalid. | Select a complete recorded run with matching step indices. |
| TUIG_E_CONFIG | Configuration or trust state is invalid. | Repair configuration or user trust state, then run tuig doctor. |
| TUIG_E_PREREQUISITE | Required tooling is unavailable. | Install or enable the tools listed in doctor checks. |
| TUIG_E_DOC_TOPIC | Unknown documentation topic. | Run tuig docs get commands. |
| TUIG_E_USAGE | Invalid command arguments. | Run tuig --help. |
| TUIG_E_OUTPUT | Invalid TUIG_OUTPUT value. | Set TUIG_OUTPUT to json or text, or unset it. |
| TUIG_E_UNCONFIGURED | Repository is not configured. | Run tuig init. |
| TUIG_E_UNTRUSTED | Repository is not trusted. | Review the repository, then run tuig trust. |
| TUIG_E_POLICY_DENIED | Action denied by policy. | Review the requested action and repository policy. |
