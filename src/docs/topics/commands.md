# Commands

Available now:

- tuig agents-start-here: agent orientation.
- tuig docs get <topic>: offline documentation. Topics: commands, envelope, safety, configuration.
- tuig doctor [--json]: read-only runtime, tools, repository, trust and configuration diagnostics. In a selfHost repository, a dev invocation still reports every diagnostic and returns TUIG_E_SELFHOST_UNPINNED with the pinning procedure.
- tuig checks [--json] [--binary-under-test <path>]: run trusted visible checks in configuration order and return normalized diagnostics; gate failures return error and repair-only failures degraded. --json forces the JSON envelope even on a terminal. The candidate executable replaces exact {binary-under-test} trusted argv entries (default bin/tuig); the invoking harness remains unchanged. Invalid candidates fail with TUIG_E_BINARY_UNDER_TEST.
- tuig init [--write-agents-md]: preserve existing files, propose an AGENTS section, and record template hashes.
- tuig trust: grant user-level repository trust; non-interactive use requires TUIG_TRUST_CI=1.
- tuig template diff: show differences from embedded templates without applying changes.
- tuig run <task-id> or tuig run --instruction <text>: run one task in its own worktree (.tuig/temp/worktrees/<id>) on branch tuig/run-<id>, using configured model/replay and trusted visible checks. The main checkout is never modified; the base must be clean.
- tuig run --resume <id>: continue a cancelled or interrupted run in its worktree. The worktree is restored to the run's last per-turn checkpoint and that turn is asked again, so tool calls that were in flight are re-proposed by the model, never silently re-run. The resumed run gets a new id linked to the original (resumedFrom / resumedAs) and keeps the original's budget counters. A run that ended AWAITING_HUMAN (reason G2, after the agent asked a blocking question) resumes once a human has answered every question it raised with tuig contract answer --run <id>; no checkpoint is restored, calls skipped by the stop get a "not run" result, and the contract excerpt shows the answers (ADR 0053). Otherwise resume fails with TUIG_E_RESUME and a next_action.
- tuig runs show <id>: inspect summary, timeline and diff.
- tuig runs replay <id> --adapter replay: rebuild recorded decisions offline without reexecuting tools/checks.
- tuig runs cleanup <id>: commit any uncommitted final state onto tuig/run-<id>, then remove the worktree. The branch stays.
- tuig contract check [--task <id>]: read-only traceability gate over .tuig/contract/ (docs/reference/contract.md). Checks that every accepted requirement has an acceptance criterion, that every criterion names a check in .tuig/checks.json (or a hidden-oracle check the --task declares in oracle.checks), and that IDs and decision paths resolve; feature-sized accepted requirements need EARS wording. Malformed input fails closed. Failures return error with TUIG_E_CONTRACT_CHECK and data.findings (untrusted data); no .tuig/contract/ returns ok with data.result not_applicable. tuig run applies the same gate in final validation when a contract exists.
- tuig contract accept <REQ-id>, tuig contract reject <REQ-id>, tuig contract answer [--run <id>] <OQ-id> <answer> and tuig gate approve <G1-G4>: human-only verbs that record a receipt in user-level state ($XDG_CONFIG_HOME/tuig/receipts.json) bound to the repository identity and a hash of the exact item, edit the contract where needed and append a progress.log event. They show the exact item and ask for y at a terminal; non-interactive use requires TUIG_HUMAN_CI=1 exactly, otherwise TUIG_E_HUMAN_REQUIRED. They are not agent tools: agents must ask the human. tuig contract check fails accepted requirements and answered questions without a matching receipt (ADR 0051). With --run <id>, answer edits that run's worktree contract instead (for a run awaiting a human at gate G2); the receipt is still bound to the main repository.
- tuig gate status: read-only; reports each gate (G1 scope, G2 ambiguity resolved, G3 plan approved, G4 result review) as approved, stale or missing.
- tuig --help and tuig --version.

Planned, not implemented yet: eval. Do not treat planned commands as available.
