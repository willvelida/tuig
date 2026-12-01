# Human receipts for acceptance, answers and gates

- Status: Accepted
- Date: 2026-12-02

## Context

Only a human may set a requirement to `accepted` (locked decision 5, ADR 0046 to 0049). A
`status: accepted` value in a repository file cannot show who wrote it: an agent in a run
worktree can write any contract file. Step 4.3 makes the rule enforceable. The owner decided
on 2026-12-02 (D3) to store receipts like repository trust (ADR 0018, ADR 0019), with a new,
separate non-interactive opt-in, and answered how the 4.2 gate adopts the rule.

## Decision

### Verbs

Four human-only verbs write receipts: `tuig contract accept <REQ-id>`, `tuig contract reject
<REQ-id>`, `tuig contract answer <OQ-id> <answer>` and `tuig gate approve <G1|G2|G3|G4>`. They are
CLI verbs only. They are never agent tools, and Step 4.4 must not expose them as tools. Each
needs a trusted repository and a valid contract: a malformed contract, an unknown ID, an invalid
answer (1 to 4000 characters with a non-space) or an unusable receipt store fails closed before
anything is written.

A verb is authorised in one of two ways:

- Interactive: stdin and stderr are terminals. The verb prints the repository identity
  (canonical path and root commits), the action, the exact content the receipt binds, other
  context and the content hash. It then asks for `y`. Strings are printed as JSON string literals,
  with C1 controls and bidirectional formatting characters escaped as well, so contract text
  cannot hide or reorder what the human sees. Nothing is summarised, by a model or otherwise.
  Any answer other than `y` (case-insensitive, surrounding space ignored) writes nothing
  (`TUIG_E_HUMAN_DECLINED`).
- Non-interactive: the environment variable `TUIG_HUMAN_CI` is exactly `1`. No other value
  counts, and `TUIG_TRUST_CI` does not count. This mirrors `tuig trust`: with the opt-in set the
  verb does not prompt.

Otherwise the verb refuses with `TUIG_E_HUMAN_REQUIRED` and a `next_action`, and reads nothing.
Each receipt records `via: "interactive"` or `via: "TUIG_HUMAN_CI"`.

### Writes

After confirmation the verb re-reads the repository identity and every contract file except
`progress.log`. If anything changed since the display it fails with `TUIG_E_CONTRACT_CHANGED` and
writes nothing. Otherwise it writes, in this order:

1. The receipt, appended to the user-level store.
2. The contract edit, if one is needed. `accept` and `reject` set `status` in
   `requirements.yaml`. `answer` sets `status: answered` and `answer` in `open-questions.yaml`.
   Gate approval edits nothing. The edit goes through the YAML document model, so comments, key
   order, scalar styles and other items are kept, and the line endings become LF. The edited
   text must parse to exactly the intended contract, or the verb fails closed. The file is
   replaced atomically. Provenance fields (`source`, `as_of`, `author`, `confidence`) are kept
   as they are: they describe where the text came from. The human who decided is recorded in the
   receipt and in the event.
3. The event, appended to `progress.log`.

A failure after step 1 leaves a receipt without a status change. That never lets anything pass.
Repeating an accept on an already accepted requirement writes a fresh receipt and event without
editing the file, which is how a human re-accepts edited text. No verb ever sets `passes`
(ADR 0048).

### Storage and binding

Receipts live in `$XDG_CONFIG_HOME/tuig/receipts.json` (default `~/.config/tuig/receipts.json`),
beside `trusted.json`, and use the same discipline: the directory is created with mode 0700, the
file is written to a fresh temporary file with mode 0600 and renamed over the old one, all
existing entries are kept, and a symlinked, oversized (over 16 MiB) or malformed store is
refused. Format: `{ "schema_version": 1, "receipts": [ ... ] }`, in the order written. Each
receipt has exactly these fields: `receipt` (a random UUID), `kind` (`requirement`, `question` or
`gate`), `id`, `decision` (`accepted` or `rejected`, `answered`, `approved`), `sha256`,
`repository` (`path` and `rootCommits`, as `repositoryIdentity` returns them), `author`
(`human:<local account name>`), `via` and `at` (an ISO timestamp).

A receipt matches an item only when its repository path and its full set of root commits equal
the repository's identity, and its hash equals the hash of the item's current content. Only the
latest receipt for an item in this repository counts. A later `reject` therefore cancels an
earlier `accept`.

### Hashes

Each hash is the sha256 of canonical JSON (object keys sorted at every level, no whitespace,
UTF-8), with a version tag in the hashed value:

- Requirement: `{receipt: "tuig-requirement-v1", content}`, where `content` is every field of
  the parsed requirement except `status`, `source`, `as_of`, `author` and `confidence`. That is
  `id`, `title`, `statement`, and `size`, `rationale`, `supersedes` and `decisions` when present.
  Values are exact: whitespace, list order and an absent versus explicit `size` all count. Any
  field added to the schema later is covered automatically. Provenance is left out because it
  records where the text came from, not what was agreed. Status is left out because it is what
  the verb sets.
- Answer: `{receipt: "tuig-answer-v1", content}`, with the same exclusions: `id`, `question`,
  `answer`, and `related` and `supersedes` when present.
- Gate: `{receipt: "tuig-gate-v1", gate, contract}`, where `contract` is the whole parsed
  contract (brief, requirements, acceptance criteria, assumptions and open questions) apart from
  the harness-owned `passes`, the inferential `agent_claims` and `progress.log`. Any change to the
  agreed contract makes an approval stale. Appending events does not. All four gates (G1 scope,
  G2 ambiguity resolved, G3 plan approved, G4 result review) bind the same contract state for
  now. A later step that adds a plan or a result review artefact needs a new version tag.

### Gate rule

`checkContract` takes an optional receipt store (the receipts and the main repository's
identity). `tuig contract check` and the final-validation hook in `tuig run` always pass one.
The hook uses the main repository's identity, never the run worktree's, because a worktree has
its own path. Two finding rules are added to ADR 0049:

- `unreceipted_acceptance`: an `accepted` requirement has no matching receipt. The message says
  why: no receipt, receipts only for a different repository, the latest receipt records a
  rejection, the content changed after the receipt, or the store could not be read.
- `unreceipted_answer`: an `answered` question has no matching receipt.

A `rejected` or `proposed` requirement and an `open` or `withdrawn` question need no receipt. An
unreadable or invalid store, or an unreadable identity, fails every such item closed. The gate
stays read-only. The `TUIG_E_CONTRACT_CHECK` fix tells the human which verb to run.

`tuig gate status` reads the contract and the store and reports each gate as `approved`,
`stale` or `missing`. The engine exposes the same as `gateStatus` and `gateApproved`. Step 4.4
wires G2 into the controller.

### Events

The verbs run outside a run, so they do not write run records, and `schemas/events.schema.json`
is unchanged. Each verb records two things:

- The authoritative record is the user-level receipt itself. The store is append-only and
  doubles as the human's audit log.
- A readable trail goes into `.tuig/contract/progress.log`, which is already the contract's event
  log and is committed with it. Format: `<at> human:<name> decision human-receipt <decision>
  <id> sha256=<hex> via=<interactive|TUIG_HUMAN_CI> receipt=<uuid>`. This line has no authority,
  because an agent could write one. The gate never reads it.

### Environment

`TUIG_HUMAN_CI` and `TUIG_TRUST_CI` stand in for a person, so agent tool processes and
sandboxed subprocesses never inherit them. `minimalEnv` drops both, compared case-insensitively,
even when a trusted `policy.passEnv` lists them. The search tool, which used to give ripgrep the
full parent environment, now removes them.

### Threat model

The adversary is an agent working in a run worktree, or a repository author, who wants an
`accepted` requirement or an answered question to pass the gate without a human decision.

- Create: the agent's tools are confined to the worktree and a temporary home. The OS sandbox
  treats `XDG_CONFIG_HOME` and `~/.config` as sensitive, and unconfined `ask` mode requires
  approval for writes outside the worktree. No agent tool writes receipts. A `tuig` command the
  agent runs has no terminal and no opt-in, so the verb refuses.
- Copy or forge: receipts are not in the repository, so committing or copying files cannot
  carry one. A receipt for another clone, another path or other root commits does not match. A
  receipt for other content does not match its hash. A `progress.log` line proves nothing.
- Replay: only the latest receipt for an item counts, so restoring old text after a rejection
  or a newer accept fails.

Out of scope: a process running as the user outside tuig's sandbox. Such a process can already
write trust state, and the same holds for receipts. `TUIG_HUMAN_CI=1` is a deliberate,
documented hole for reviewed automation. Each receipt records that it was used. Concurrent verb
invocations by the same user can lose one receipt (last rename wins), and the gate then fails
closed.

### Adoption

`recordContractReceipts(root)` is an engine function that records receipts for every currently
accepted requirement and answered question. It exists for test fixtures and for a human adopting
receipts on a contract they already reviewed. It is not a CLI verb or an agent tool. The Step 4.2
CLI and final-validation test helpers call it once, so their assertions are unchanged.
`fixtures/contract-links/` gets a test-only store with a fake identity, plus receipt cases and
code mutations.

## Consequences

Accepted requirements and answered questions in an existing contract fail `tuig contract check`
and final validation until a human runs the verbs, or adopts receipts, in each clone or path
where the check runs. CI that runs the gate needs its own receipts, made with `TUIG_HUMAN_CI=1`
by someone who reviewed the contract. Any edit to agreed text needs a fresh human decision.
New error codes: `TUIG_E_HUMAN_REQUIRED`, `TUIG_E_HUMAN_DECLINED`, `TUIG_E_RECEIPT`,
`TUIG_E_CONTRACT_ITEM` and `TUIG_E_CONTRACT_CHANGED`. Changing what a hash covers needs a new
version tag and a new decision.
