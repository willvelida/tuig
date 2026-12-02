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
  context and the content hash. It then asks for `y`. Strings, including the repository path
  and root commits, are printed as JSON string literals. Escaping is an allow-list: every code
  point that is not plainly visible is printed as a visible `\uXXXX` escape (`\u{XXXXX}` above
  U+FFFF). That is every code point in `\p{C}` (controls, format characters such as
  bidirectional controls and tag characters, private use, unassigned and lone surrogates),
  `\p{Default_Ignorable_Code_Point}` (soft hyphen, word joiner, invisible operators, variation
  selectors, fillers and so on), `\p{Zl}` and `\p{Zp}`. The rule applies to every line shown and
  to the prompt. When the display contains any such code point other than tab and line feed, a
  `WARNING` line counts them before the content. The receipt still binds the original
  characters, so hidden text, for example tag-encoded text, cannot make the human approve
  something other than what they see. Nothing is summarised, by a model or otherwise.
  Any answer other than `y` (case-insensitive, surrounding space ignored) writes nothing
  (`TUIG_E_HUMAN_DECLINED`).
- Non-interactive: the environment variable `TUIG_HUMAN_CI` is exactly `1`. No other value
  counts, and `TUIG_TRUST_CI` does not count. This mirrors `tuig trust`: with the opt-in set the
  verb does not prompt.

Otherwise the verb refuses with `TUIG_E_HUMAN_REQUIRED` and a `next_action`, and reads nothing.
Each receipt records `via: "interactive"` or `via: "TUIG_HUMAN_CI"`.

### Writes

After confirmation the verb commits as one unit while holding the receipt lock (see Storage and
binding). The lock is taken first, so nothing it checks can change underneath it from another
verb. Under the lock the verb:

1. Re-reads the repository identity and every contract file except `progress.log`. If anything
   changed since the display, including while the verb waited for the lock, it fails with
   `TUIG_E_CONTRACT_CHANGED` and writes nothing.
2. Computes every new file and checks its size before anything is written: the edited contract
   file and `progress.log` (each at most 1 MiB, the loader's limit) and the receipt store (at most
   16 MiB, its read limit). Too large a contract file fails with `TUIG_E_CONTRACT_TOO_LARGE`, too
   large a store with `TUIG_E_RECEIPT_TOO_LARGE`, and in both cases every file stays
   byte-identical. The contract edit is also checked when the item is first shown, so an answer
   that would not fit is refused before the human is asked. These checks run before the receipt
   is written, so a refusal never leaves a receipt without its edit, and no write ever makes
   previously readable state unreadable.
3. Writes the receipt, appended to the user-level store and then verified by re-reading the
   store. If the new receipt is not in the store, the verb fails with
   `TUIG_E_RECEIPT_UNVERIFIED` and stops here.
4. Writes the contract edit, if one is needed. `accept` and `reject` set `status` in
   `requirements.yaml`. `answer` sets `status: answered` and `answer` in `open-questions.yaml`.
   Gate approval edits nothing. The edit goes through the YAML document model, so comments, key
   order, scalar styles and other items are kept, and the line endings become LF. The edited
   text must parse to exactly the intended contract, or the verb fails closed. Provenance fields
   (`source`, `as_of`, `author`, `confidence`) are kept as they are: they describe where the text
   came from. The human who decided is recorded in the receipt and in the event.
5. Appends the event to `progress.log` as read in step 1, under the lock, so an event that
   another verb appended while this one waited is kept.
6. Releases the lock.

Every contract file is replaced atomically: the new text goes to a fresh temporary file
(`.<name>.<uuid>.tmp`, created exclusively) in `.tuig/contract/` itself, which is then renamed
over the exact file name. Step 1 has just validated the directory and the file with the 4.1 rules
(no symlinked `.tuig`, `.tuig/contract` or contract file, exact case-sensitive names), and a
rename replaces a directory entry without following it. A failed write removes its temporary file.

Write order and partial failure: the receipt is always written before the contract edit, so no
path leaves a contract edit without a receipt. If writing the contract file or `progress.log`
fails after the receipt is stored, the verb fails with `TUIG_E_CONTRACT_WRITE`, whose
`next_action` is to fix the write problem and run the same command again. The receipt is the
authority and the state is recoverable, and the gate fails closed meanwhile:

- `reject`: the stored rejection is the latest receipt, so the item fails the gate if anyone
  sets it to `accepted`, whatever the file says.
- `accept` and `answer`: the file keeps its previous status. A `proposed` requirement or an
  `open` question needs no receipt and passes nothing on to the gate. The item counts as
  accepted or answered only once the file records exactly the receipted content, which is the
  decision the human confirmed.
- `progress.log` without the event: the event has no authority; the receipt still records the
  decision.

Running the verb again re-validates against the current file, writes a fresh receipt and
completes the edit and the event. A receipt that was not stored stops the verb before the
contract changes, so the human always learns that the decision was not recorded. (Before the
lock and the verification, a lost `reject` receipt could leave an older `accept` receipt for the
same content as the latest one, and the requirement edited to `rejected` could then be set back
to `accepted` by an agent and pass.)
Repeating an accept on an already accepted requirement writes a fresh receipt and event without
editing the file, which is how a human re-accepts edited text. No verb ever sets `passes`
(ADR 0048).

### Storage and binding

Receipts live in `$XDG_CONFIG_HOME/tuig/receipts.json` (default `~/.config/tuig/receipts.json`),
beside `trusted.json`, and use the same discipline: the directory is created with mode 0700, the
file is written to a fresh temporary file with mode 0600 and renamed over the old one, all
existing entries are kept, and a symlinked, oversized (over 16 MiB) or malformed store is
refused.

Every append holds an exclusive lock for the read, size check, append and rename:
`receipts.json.lock` in the same directory, created with `O_CREAT | O_EXCL` (mode 0600), which
never follows a symlink.

Lock scope: one user-level lock covers both the receipt store and each verb's whole commit (the
re-check, the receipt, the contract edit and the `progress.log` event; see Writes). It is the
same lock for every repository. A per-repository lock would also need the store lock, because
the store is shared by all repositories, and holding two locks brings lock ordering and a second
stale-lock policy. One lock keeps receipt writes serialised across repositories by construction,
needs no ordering and reuses the existing timeout and stale-lock policy. The cost is that verbs
in different repositories wait for each other, which is acceptable: a commit takes milliseconds
plus a few `git` calls, verbs are rare human actions, and the timeout is 10 seconds. It
holds the owner's pid, host name and a random token. A symlinked or non-regular lock file is
refused (`TUIG_E_RECEIPT`) and left alone. While the lock is held by someone else, the writer
retries with jittered exponential backoff (5 ms doubling to 200 ms) for up to 10 seconds, then
fails with `TUIG_E_RECEIPT_LOCKED`, naming the owner and the lock file, and writes nothing. The
lock is released in a `finally` block on every exit path, and only if it still holds the
writer's own token.

Stale-lock policy: a lock is stale only when its modification time is at least 30 seconds old
and either it has no readable owner (a writer died between creating and filling it) or its owner
is on this host and that pid no longer exists. A lock from another host, or whose pid is alive
(including a reused pid), is never removed automatically; the writer times out and the error
tells the human to check the owner and delete the file. A stale lock is removed only while
holding a second exclusive file, `receipts.json.lock.break`, after re-reading the lock and
finding the same content still stale. Holders never take the break file and only breakers delete
another process's lock, so a live lock created in the meantime is never deleted. If a breaker
dies while holding the break file, stale locks are no longer removed automatically and the
timeout error names the leftover break file.

After the rename, still holding the lock, the writer re-reads the store and checks that every
new receipt is present, field for field. If not, or if the store cannot be read, it fails with
`TUIG_E_RECEIPT_UNVERIFIED` before the verb edits the contract. This catches a writer that ignores
the lock (for example an older tuig) when it replaces the store before the check. Such a writer
can still replace the store after the check; that is the same class as any process running as
the user (see Threat model).

Format: `{ "schema_version": 1, "receipts": [ ... ] }`, in the order written. Each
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
invocations by the same user are serialised by the receipt lock for the whole commit, so none
loses a receipt, a status change or a `progress.log` event, and each re-checks the contract after
taking the lock; a verb that cannot take the lock, finds the contract changed, or whose receipt is
missing when re-read, fails closed before the contract changes. Writers that do not take the lock
(an agent or editor changing `progress.log` directly) are not serialised: an append that lands
between the verb's read and its rename can be lost, as with any concurrent editor.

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
`TUIG_E_RECEIPT_LOCKED`, `TUIG_E_RECEIPT_UNVERIFIED`, `TUIG_E_RECEIPT_TOO_LARGE`,
`TUIG_E_CONTRACT_ITEM`, `TUIG_E_CONTRACT_CHANGED`, `TUIG_E_CONTRACT_TOO_LARGE` and
`TUIG_E_CONTRACT_WRITE`. A store or contract file at its size limit stops further verbs until a
human reduces it. Changing what a hash covers needs a new
version tag and a new decision.
