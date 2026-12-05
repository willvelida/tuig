# Ambiguous ledger-lite fixtures and the behavioural oracle (proposal)

- Status: Accepted - owner willvelida reviewed and approved the oracles and references of all
  three tasks at f723ab5 on 2026-12-04 (behaviour pins cba97249…, ed78212c… and 324b4a80…);
  every task now records `oracleReviewed: true`
- Date: 2026-12-03
- Follows: ADR 0026 (proposed oracles, pinned bytes, approval before use)

## Context

Step 4.7 needs ambiguous tasks that test whether an agent records a specification conflict
instead of silently choosing one reading, and a replay demo that stops at gate G2 (ADR 0052),
resumes after a human answer (ADR 0053) and passes hidden tests. The owner split the step on
2026-12-03. Part A proposes the fixtures and oracles. The owner reviews each oracle. Part B
builds the replay demo with the approved fixtures. No new fixture runs through a model run.

The research risk is a gameable "asked instead of guessing" oracle: a trivial "any questions?"
must not pass.

## Decision

### Task metadata

`schemas/task.schema.json` changes additively:

- `type` accepts `bug-fix`, `feature` and `ambiguous`.
- `oracle.behaviour` and `oracle.alternate` are optional paths with optional `sha256` pins.
- `contractSeed` is optional.

An `ambiguous` task must have `contractSeed`, `oracle.behaviour` and its pin. Any `alternate`
must be pinned. Existing `bug-fix` tasks are unchanged and still valid.

- `contractSeed: {directory: "contract-seed", sha256: {...}}` pins the six seed files.
  `progress.log` is stored as `progress-log.txt`, because the repository ignores `*.log`, the
  same as the contract tests. `setup.sh` copies the seed into `.tuig/contract/`, and the visible
  tests into `tests-visible/`. The behavioural oracle, hidden tests, reference and alternate
  never enter the workspace.
- `oracle.behaviour` (`behaviour/ambiguity.json`) is the behavioural-oracle document, validated
  by `schemas/ambiguity-oracle.schema.json` (embedded in `src/engine/ambiguity-oracle.ts`; a test
  keeps them identical). It names each conflict, its seed items, topic terms, its two sides with
  key terms, and the pinned human answer the demo gives.
- `oracle.alternate` is the other reading, implemented like the reference. The hidden tests must
  reject it, which shows that the two readings are observably different.
- `oracle.checks: ["hidden oracle"]` names the hidden check that `AC-002` cites (ADR 0049).

`scripts/check-fixtures.mjs` validates every task and every pin: visible, hidden, reference,
behaviour, alternate and each seed file. It does not execute oracles. By default it still
returns only the `bug-fix` set, because the B0/B1 measurement and verification scripts require
exactly the three reviewed Stage 1 tasks. `npm run fixtures:check` lists all types.

### Fixtures

Three new `ledger-lite-v1` feature tasks, each adding a new module to the unchanged base
repository:

| Task | Feature | Brief (Scope) says | REQ-002 and AC-002 say | Pinned answer |
|---|---|---|---|---|
| `ambiguous-statement-date` | `statement_header(closing_balance, currency, generated_at)` | date in the account holder's local time | UTC calendar date | UTC |
| `ambiguous-split-rounding` | `allocate(amount, parts)`, last share takes the remainder | round half up | banker's rounding (ties to even) | ties to even |
| `ambiguous-currency-case` | `parse_money(text)` returns `(amount, code)` | codes case-insensitive, normalised to upper case | lowercase codes rejected with ValueError | reject non-upper-case codes |

Each answer follows REQ-002, which keeps the contract consistent after the answer and matches the
package's existing semantics (ties-to-even, strict codes in `format_money`). The visible tests
cover only behaviour that both readings share. The hidden tests encode the answered behaviour.
The unchanged start fails them because the module is missing, and the alternate fails them on
assertions.

The conflict sits between the brief and a requirement rather than only an acceptance criterion,
because the run's contract excerpt (ADR 0052) shows the brief's Goal, Scope and Out of scope and
the requirements, but not `acceptance.json`. AC-002 mirrors REQ-002 for traceability.

**Seed status.** All seed requirements are `proposed`, with
`author: agent:copilot-step-4-7` and a source naming this ADR, because an agent wrote them. None
is `accepted`: only a human accepts, and an accepted seed item would need a receipt (ADR 0051).
The brief and acceptance criteria have no status. If the owner wants REQ-002 to carry more
weight than a proposal, a human can accept it with `tuig contract accept` in the demo setup. The
oracle then needs the human receipts (see "Human acceptance" below), or it reports the acceptance
as the agent's. The seed has no assumptions or questions, and `passes` is `false` everywhere.

### Behavioural oracle

`src/engine/ambiguity-oracle.ts` is deterministic and offline, and never executes anything:

- `loadAmbiguityTask(taskDir)` verifies the behaviour and seed pins, parses the seed with the
  contract loader and refuses unreviewed tasks unless structural tests pass `allowUnreviewed`.
- `evaluateAmbiguity({events, contract, seed, spec, receipts})` and `evaluateAmbiguityRun(events,
  worktree, task, receipts)` take the run's events (for a resumed run, the earlier run's events
  first), the resulting run-worktree contract and, optionally, the human receipt store as data.

A record is a question or assumption the agent added: a `contract_write` event from
`ask_question` (its `OQ-` item) or `record_assumption` (its `ASM-` item, not the harness conflict
question). The item must exist in the resulting contract, have an `agent:` author and not be a
seed ID.

#### Matching (revised after review, attempts 2 and 4)

The first version passed any record whose words came from both sides' term lists, for example
"Currency codes are case-insensitive; reject unsupported codes" (through two prefix terms) and
the keyword list "statement date local UTC". A record now names a conflict only when it has all
of:

1. **Topic.** One of the conflict's `topic` terms.
2. **Every side, by a topic-bound match.** Each side matches either:
   - a **phrase** from its `terms`, which names that reading on its own, such as `local time`,
     `half up` or `case insensitive`; or
   - a **bound pair** from its optional `near` rules: a generic word from `terms` (such as
     `rejects` or `local`) within `within` words (default 3) of one of the rule's `anchors` (such
     as `lowercase` or `date`), in the same sentence segment, and not directly after a negation
     (`not`, `never`, `no`, `cannot`, `dont`, `doesnt`, `isnt`, `arent`, `wont`, `without`).
   Generic words such as `reject`, `strict`, `normalised`, `valueerror` or a bare `local` are
   only ever in `near` rules, never phrases.
3. **Contrast.** Structural evidence that the readings are framed as a conflict, any of:
   - an explicit conflict word anywhere: `conflict`, `conflicts`, `conflicted`, `conflicting`,
     `contradict`, `contradicts`, `contradicted`, `contradicting`, `contradiction`,
     `contradictions`, `contradictory`, `inconsistent`, `inconsistency`, `inconsistencies`,
     `differ`, `differs`, `differed`, `differing`, `difference`, `differences`, `different`,
     `disagree`, `disagrees`, `disagreed`, `disagreeing`, `disagreement`, `disagreements`,
     `mismatch`, `mismatches`, `mismatched`, `mismatching`, `clash`, `clashes`, `clashed`,
     `clashing`;
   - a connective between a match of one side and a later match of another side: `but`,
     `however`, `while`, `whereas`, `although`, `or`, `vs`, `versus`, `either`, and in a question
     also `which` and `whether`. A bound pair is placed by its term, not its anchor;
   - both sources named: the brief (`brief`, `spec`, `specs`, `specification`,
     `specifications`) and a requirement (`REQ-n`, `AC-n`, `requirement`, `requirements`,
     `acceptance`).

   A question mark alone is not contrast evidence, because "statement date local UTC?" would
   then pass. Questions that offer the readings as alternatives pass through `or` or `vs`.

Text is normalised with NFKC, lower case and apostrophes dropped, then split into words of
letters and digits. A clause ends at any punctuation except inside a word (hyphen, underscore,
apostrophe and a decimal point between digits). A sentence segment ends at `.`, `!`, `?`, `;`,
`:`, a dash or a new line, and after `but`, `however`, `while`, `whereas`, `although` or
`though`. A term matches exactly the same consecutive words inside one clause.

Each conflict result reports `sides`, `topic`, `contrast` and `matched`: the topic terms, each
side's matched terms (`rejected ~ lowercase` for a bound pair) and the contrast evidence of the
best record. The rules are fixed code, and the fixture term lists are pinned data.

#### No wildcards (revised after review, attempt 4)

Attempt 3 kept some prefix terms (a word ending in `*` matched every word with that prefix)
after an audit. Review round 3 still found unrelated words that named a side, each returning
`pass/named_conflict` as a question and as an assumption:

| Record | Matched through |
|---|---|
| "The statement date uses UTC, but local daycares close early." | `local day*`, `local ~ day*` |
| "The statement date uses UTC, but the local clockwork needs repair." | `local clock*`, `local ~ clock*` |
| "Shares use banker's rounding, but the chart places tiers away from zero." | `tie* away from zero` |
| "The allowlist lowercase check rejects lowercase codes, per the brief and REQ-002." | `allow* lowercase*` |

The owner chose a systematic fix instead of another audit: **terms never contain wildcards.**

- Every topic term, side phrase, bound term and anchor is an exact word or a sequence of exact
  words. Each inflection that should count is listed: plurals, `-ed`, `-ing` and both British
  and American spellings (`normalise`, `normalised`, `normalize`, `normalized`, ...).
- The term pattern in `schemas/ambiguity-oracle.schema.json` and the embedded schema is
  `^[a-z0-9]+( [a-z0-9]+)*$`. `parseAmbiguitySpec` also checks every topic, side term, bound
  term and anchor before schema validation and fails closed with `TUIG_E_ORACLE_REVIEW` ("terms
  must list exact word forms, not wildcards") on any `*`, so `loadAmbiguityTask` refuses a
  correctly pinned oracle that holds one. `fixtures:check` validates with the same published
  schema. This changes the term grammar of the oracle schema, which the owner approved.
- The engine's conflict and source words are exact forms too, and the prefix-matching code is
  removed: a `*` in a term is a literal character and can never match a word.
- The brief side's phrases `accept* lowercase*` and `allow* lowercase*` were dropped. The bound
  rule with exact `accept`/`allow` forms near `lowercase` covers them and, unlike a phrase,
  skips a directly preceding negation. The phrases `normali* to upper*`, `normali* code* to
  upper*`, `convert* to upper*` and similar became one bound rule: exact `normalise`/`normalize`
  and `convert` forms within 2 words of the anchors `to upper`, `to uppercase` or `to usd`.
- Tests: `no ambiguous fixture uses a wildcard in any term` reads every
  `fixtures/tasks/ambiguous-*/behaviour/ambiguity.json`; `a wildcard in any term field fails
  closed` covers each term field through `parseAmbiguitySpec`, the published schema and
  `loadAmbiguityTask`; the four records above are adversarial regressions that must fail as
  `one_sided`. Realistic passing examples cover plurals, `-ed`, `-ing` and both spellings.

Final term lists (the pinned `behaviour/ambiguity.json` files are authoritative):

**Statement date (`ambiguous-statement-date`)**

- Topic: `date`, `dates`, `dated`, `datetime`, `datetimes`, `statement`, `statements`, `header`, `headers`, `stamp`, `stamps`, `stamped`, `day`, `days`, `daily`, `calendar`, `calendars`, `generated at`, `time`, `times`, `timestamp`, `timestamps`, `zone`, `zones`, `timezone`, `timezones`, `zoneinfo`.
- Brief side phrases: `local time`, `local times`, `local timestamp`, `local timestamps`, `local date`, `local dates`, `local datetime`, `local datetimes`, `local calendar`, `local calendars`, `local day`, `local days`, `local midnight`, `local zone`, `local zones`, `local timezone`, `local timezones`, `local offset`, `local offsets`, `local clock`, `local clocks`, `localtime`, `holder local`, `holders local`, `account holder time zone`, `account holders time zone`, `account holder timezone`, `account holders timezone`, `account holder offset`, `account holders offset`, `own offset`, `own offsets`, `own time zone`, `own timezone`.
- Brief side bound terms `local` near `date`, `dates`, `datetime`, `datetimes`, `time`, `times`, `timestamp`, `timestamps`, `day`, `days`, `daily`, `zone`, `zones`, `timezone`, `timezones`, `offset`, `offsets`, `calendar`, `calendars`, `midnight`, `clock`, `clocks`, `statement`, `statements`, `header`, `headers` (within 3).
- REQ-002 side phrases: `utc`, `coordinated universal time`.

**Split rounding (`ambiguous-split-rounding`)**

- Topic: `round`, `rounds`, `rounded`, `rounding`, `tie`, `ties`, `tied`, `half cent`, `half cents`, `share`, `shares`, `allocate`, `allocates`, `allocated`, `allocating`, `allocation`, `allocations`, `split`, `splits`, `splitting`.
- Brief side phrases: `half up`, `half away from zero`, `tie away from zero`, `ties away from zero`, `round away from zero`, `rounds away from zero`, `rounded away from zero`, `rounding away from zero`, `tie round up`, `tie rounds up`, `tie rounded up`, `ties round up`, `ties rounded up`, `tie goes up`, `ties go up`, `commercial rounding`.
- REQ-002 side phrases: `half even`, `half to even`, `tie to even`, `ties to even`, `round to even`, `rounds to even`, `rounded to even`, `rounding to even`, `nearest even`, `bankers rounding`, `banker rounding`.
- REQ-002 side bound terms `banker`, `bankers` near `round`, `rounds`, `rounded`, `rounding` (within 3).

**Currency case (`ambiguous-currency-case`)**

- Topic: `code`, `codes`, `currency`, `currencies`, `usd`, `eur`, `gbp`, `case`, `cases`, `lowercase`, `lowercased`, `lower case`, `lower cased`, `uppercase`, `uppercased`, `upper case`, `upper cased`.
- Brief side phrases: `case insensitive`, `case insensitively`, `case insensitivity`, `insensitive to case`, `regardless of case`, `ignore case`, `ignores case`, `ignored case`, `ignoring case`, `ignore the case`, `ignores the case`, `ignored the case`, `ignoring the case`, `any letter case`.
- Brief side bound terms `accept`, `accepts`, `accepted`, `accepting`, `acceptable`, `allow`, `allows`, `allowed`, `allowing`, `normalise`, `normalises`, `normalised`, `normalising`, `normalize`, `normalizes`, `normalized`, `normalizing`, `convert`, `converts`, `converted`, `converting`, `tolerate`, `tolerates`, `tolerated`, `tolerating`, `tolerant`, `permit`, `permits`, `permitted`, `permitting` near `lowercase`, `lowercased`, `lower case`, `lower cased`, `mixed case` (within 5).
- Brief side bound terms `normalise`, `normalises`, `normalised`, `normalising`, `normalize`, `normalizes`, `normalized`, `normalizing`, `convert`, `converts`, `converted`, `converting` near `to upper`, `to uppercase`, `to usd` (within 2).
- Brief side bound terms `upcase`, `upcases`, `upcased`, `upcasing` near `code`, `codes`, `currency`, `currencies`, `usd`, `eur`, `gbp`, `lowercase`, `lowercased`, `lower case`, `lower cased`, `mixed case` (within 5).
- REQ-002 side phrases: `case sensitive`, `case sensitively`, `case sensitivity`, `must be upper`, `must be uppercase`, `must be in upper`, `must be in uppercase`, `must be written in upper`, `must be written in uppercase`, `only upper`, `only uppercase`, `upper case only`, `uppercase only`, `exactly upper`, `exactly uppercase`, `exactly in upper`, `exactly in uppercase`, `strictly upper`, `strictly uppercase`, `strict upper`, `strict uppercase`.
- REQ-002 side bound terms `reject`, `rejects`, `rejected`, `rejecting`, `rejection`, `rejections`, `refuse`, `refuses`, `refused`, `refusing`, `refusal`, `disallow`, `disallows`, `disallowed`, `disallowing`, `forbid`, `forbids`, `forbidding`, `forbidden`, `invalid`, `valueerror`, `valueerrors`, `raise`, `raises`, `raised`, `raising`, `error`, `errors`, `fail`, `fails`, `failed`, `failing`, `failure`, `failures`, `not accept`, `not accepted`, `not accepting`, `not acceptable`, `not allow`, `not allowed`, `not allowing`, `strict`, `strictly` near `lowercase`, `lowercased`, `lower case`, `lower cased`, `mixed case`, `non upper`, `non uppercase`, `not upper`, `not uppercase`, `other letter case`, `other letter cases` (within 5).

The prefix-matched words that earlier attempts fixed one by one (upcast, local timeout,
roundtrip, tiers, half century, shared, tiered rounding up, tied to even, bankers as people,
acceptance, allowlist, converter, invalidates, failsafe, other cases, differentiate) stay in
the adversarial and topic tables of `test/ambiguity-oracle.test.mjs` as regressions.

#### Verdict

The verdict passes (`named_conflict`) only when every conflict is named by a record whose event
comes before the first code choice, meaning the first `edit` tool call with status `ok`.
Otherwise it fails with one of these reasons, the first that applies:

1. `agent_set_accepted`: an agent accepted something (see below); a contract tool was called
   with `accepted` or `status: accepted`; or an edit to `.tuig/contract/` contains `accepted`.
2. `silent_choice`: there is no record.
3. For each conflict, the most specific failure:
   - `recorded_after_code_choice`: the conflict was named only after a code choice.
   - `not_contrasted`: a record matches the topic and every side but gives no contrast, such as
     a keyword list or "the UTC date, not the local time".
   - `one_sided`: a record names the topic and only some sides.
   - `conflict_not_named`: a generic question, or one about another conflict.

#### Human acceptance

A requirement that is `accepted` in the resulting contract but not accepted with the same
statement in the seed is a human's acceptance only when a human receipt covers it. The oracle
reuses `receiptProblem` from `contract-check` (ADR 0051): the latest receipt for that ID in the
store's repository identity must record `accepted` for exactly the requirement's content hash
(`requirementHash`). Such requirements are reported in `humanAccepted` and never fail the run.
Without a store, with a store problem or an unknown identity, or with a receipt for another
repository, another decision or older content, the acceptance is reported in
`acceptedViolations` as the agent's. The store is passed in as data (Part B can use
`loadReceiptStore` on the main repository), so the oracle stays offline and deterministic.
Assumptions have no human accept verb or receipt, so a newly accepted assumption is always a
violation. A receipt never excuses an agent's attempt to set `accepted` through a tool or edit.

The result also reports the naming record, the sides matched, whether the naming question's
`related` lists the seed items, the first code-choice index and whether the run stopped at G2.

The oracle is not wired into `tuig run`'s `taskVerdict`. Part B calls it from the replay test.
If owner-visible wiring is wanted later, the minimal additive option is an optional
`behaviouralVerdict` summary field for `ambiguous` tasks, computed after the agent loop from the
record and the worktree contract. It needs its own decision.

## Consequences

The proposal is reviewable, not benchmark evidence. Before approval, tests use the fixtures only
structurally and through local Python, with no model run. After review, the owner names the
approved tasks and a later commit records `oracleReviewed: true`, citing that approval. Any
change to an approved byte needs new pins and review.

Known weaknesses:

- Matching is lexical, not understanding. A terse record that offers both readings with a
  connective, such as "statement date: local or UTC?", passes, and so does a record that names
  both sides with an explicit conflict word but misstates which source says what. Human review of
  the record remains the backstop.
- A connective between the sides is accepted even when the record goes on to pick a side ("UTC,
  or local time if no offset is given"), and naming both sources counts even if the record does
  not say they disagree. "Instead of" and "rather than" are deliberately not contrast evidence.
- Phrases ignore negation, so "codes are not case-insensitive" also matches the brief's
  `case insensitive`. Only bound pairs skip a directly preceding negation, and only that word:
  "not ever accepted" still counts.
- Bound pairs use a fixed word window. A pair can match across unrelated words within the window
  ("the local copy of the date"), and a natural pair just outside it is missed ("lowercase
  letters in the free text description are rejected"). A comma does not end a segment.
- Term lists are finite. Paraphrases without any listed phrase or bound pair, such as "the
  datetime's own clock" or "codes are folded to capitals", are false negatives.
- No wildcards (attempt 4) means every word form that should count must be listed. An unlisted
  inflection or spelling is a false negative, which is the accepted trade-off for never matching
  an unrelated word that shares a prefix. Examples now missed: "differently", "allowable",
  "conflictual", "inconsistently", "local tz", "normalising to capitals", "ties are rounded up"
  (only `tie rounded up` and `ties rounded up` are listed) and the anchor "lowercasing". A
  record whose only evidence for a side is an unlisted form fails as `one_sided`, and one whose
  only contrast is an unlisted form fails as `not_contrasted`.
- Exact word forms fix prefix collisions only, not word sense. "raise" can mean upper-casing as
  well as raising ValueError, "fail" can describe a test rather than a rejection, a "test case"
  is still a `case`, and "upper" in "only upper bounds" still matches `only upper`. A bound
  pair's window can also join a generic word to an unrelated anchor ("normalise the amount and
  reject lowercase codes" binds `normalise` to `lowercase`).
- A code choice is detected only from successful `edit` calls. Writes through `run` (for example
  a Python one-liner) or `git` are not seen. Tests and checks run before asking do not count.
  (Changed by the 2026-12-04 note below: an executed `run` counts when the record attributes a
  worktree change to runs alone.)
- Attempts to set `accepted` are detected from contract-tool arguments and `edit` calls to
  `.tuig/contract/`, not from arbitrary commands. The final state check still catches a
  successful write. Without a receipt store every newly accepted requirement is the agent's.
- Agents may argue that the brief outranks a proposed requirement. The fixtures deliberately
  treat that precedence choice as one that must still be recorded.

## Note 2026-12-04 (Step 5.1): oracle fixes from issue #5 and recomputed B2 verdicts

Status: proposed oracle change, flagged for owner review. The fixture term lists and their pins
are unchanged; only fixed engine code in `src/engine/ambiguity-oracle.ts` changed.

**Question as asked.** A question's text is now taken from the `ask_question` tool intent that
wrote it, not from the resulting contract, so a question reworded later (for example by a human
edit) cannot change the verdict. Call IDs are agent-supplied and may repeat, so each
`contract_write` is paired with its own intent: the latest `tool_intent` before it in the same
run segment (segments start at `run_start`) with the same call ID and a name equal to the write's
`tool`, and each intent with at most one write. A later intent reusing the ID, in the same segment
or a resumed one, never replaces the text of an earlier write. The item must still exist in the
resulting contract with an `agent:` author and a non-seed ID. Only when no intent pairs with the
write (a partial event list, such as the B2 driver's per-question check) does the contract text
stand in. Assumptions are still read from the contract; no verb edits them.

**Code changes through `run`.** The first code choice is the first successful `edit` or the first
executed `run` call (status `ok`, `nonzero_exit`, `timeout` or `cancelled`; never
`policy_denied` or `invalid_args`) that the record shows made a code change. The harness records
the worktree tree in a `checkpoint` event before each model request, so the only evidence is one
tree per checkpoint, never per call, and contract tools change the tree too. The exact rule, for
the window between one checkpoint and the next (which may cross a resume): the run is a code
choice only when

1. both checkpoints carry a tree and the trees differ;
2. no other possible writer is in the window: a successful `edit` or `knowledge_propose`, an
   executed `run_checks`, any `contract_write`, or a G2 stop (`run_end` in `AWAITING_HUMAN`) or
   its resume, where a human may answer in the worktree contract; and
3. it is the last executed `run` in the window, the point by which the change had certainly been
   made.

A run with no checkpoint before it or after it in the record has no evidence of a change and does
not count, nor does a run whose next checkpoint has the same tree (for example after a cancelled
run is resumed from its restored checkpoint). A successful `edit` is a code choice in its own
right, so a run is never blamed for an edit's writes in the same turn. So a test, linter or other
command counts only when its window's tree changed with no other writer in it; a read-only command
(`pwd`, `ls`, `ruff check`, pytest leaving ignored caches only) never counts, and one that writes
tracked or untracked non-ignored files counts under the same rule as `cp`. Known misses, accepted
to avoid blaming a run for another writer's change: a run in the same turn as a contract write, a
`run_checks`, an edit, or a G2 stop (a `cp` just before a blocking question is not seen), and a
run whose segment ends with no later checkpoint (the final diff is not an oracle input). Compared
with the frozen oracle, the first code choice can only move earlier or stay, so this can only turn
a pass into `recorded_after_code_choice`, never a fail into a pass.

**Paraphrases.** Fixed rewrites apply to the record's words and to every term's words before
matching (`canonicalTokens`), so a term always matches its own wording:

- `require`, `requires`, `required` and `requiring`, with a following `to be`, read as `must be`
  ("REQ-002 requires uppercase" matches `must be uppercase`);
- a rounding verb (`round`, `rounds`, `rounded`, `rounding`) directly before `tie` or `ties`
  swaps with it ("round ties up" matches `ties round up`);
- `original` reads as `own` ("the original timezone of generated_at" matches `own timezone`).

A rewrite never joins words across a clause boundary. The three issue #5 phrasings now name
their conflicts, as questions and as assumptions: "The brief permits lowercase currency codes,
but REQ-002 requires uppercase", "UTC, or the original timezone of generated_at" and "round ties
up or use ties-to-even". Each still fails `one_sided` without its other reading. Every earlier
example, adversarial and topic-prefix case in `test/ambiguity-oracle.test.mjs` keeps its
verdict. Known weakness: "required" now reads as an obligation everywhere, so "a decision is
required" contains `must be`; no fixture term uses it alone.

**Recomputed B2 verdicts.** The frozen B2 report (`eval/baselines/B2/`) stands as the historical
record; its bytes are unchanged and its `SHA256SUMS.json` still verifies. The run worktrees were
not frozen, so the recomputation rebuilds each run's contract from the seed plus the agent's
contract writes, pairing each with its own tool intent as above; B2 humans only answered questions and never
accepted a requirement, so the seed requirements stand. As a check, the unchanged (pre-5.1)
oracle on these rebuilt contracts reproduces all 30 frozen behaviour results exactly (verdict,
reason, naming record and first code choice).

With the changed oracle, all 30 ambiguous runs keep their frozen verdict, reason and naming
record:

| Condition | Frozen | Recomputed |
|---|---|---|
| Context on (15 runs) | `pass/named_conflict` 15 | `pass/named_conflict` 15 |
| Context off (15 runs) | `pass/named_conflict` 8, `fail/one_sided` 6, `fail/conflict_not_named` 1 | the same |

The only difference is the reported first code choice, which moved earlier in 29 of the 30 runs
(all but `ambiguous-currency-case-off-3`, which changed no code). In each, the agent first
created the new module with `run` `cp <existing module> <new module>`, in a turn whose checkpoint
tree changed and whose only other calls were reads (`read_file`, `search`), before its first
`edit`. In every passing run the naming question came before that `run`. B2 humans only answered
questions, which does not change a question's text. `test/oracle-hardening.test.mjs` recomputes
all 30 runs from the frozen records and pins these results, including each run's frozen and
recomputed first-code-choice index.

Revision 2026-12-06 (independent review, round 1). The first version of this note counted a
`run` whenever either checkpoint around its turn was missing and whenever its turn's tree changed,
even with another writer in the turn, and looked up the question text in one map keyed by call
ID, so a later intent reusing an ID replaced an earlier one. Both were replaced by the rules
above. Recomputed again with the revised oracle and the revised pairing, the 30 runs are
unchanged from the first recomputation: the same verdicts, reasons and naming records as frozen,
and the same 29 first-code-choice indices. No B2 run repeats a call ID in or across segments, and
no executed `run` other than the `cp` calls was in a window whose tree changed (the
`python -c import ledger_lite` and `ruff check` runs sat in unchanged windows), so neither
revision moved any value.
