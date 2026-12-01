# Planted broken-link corpus

Step 4.2 corpus for `tuig contract check` (ADR 0049). `base/` is a valid contract with every link
type the gate checks. Each `cases/<id>.json` applies mutations to a copy of `base/` and lists the
exact findings the gate must report. `scripts/contract-link-mutations.mjs` runs the corpus and
reports planted against caught counts, then mutates the built gate to prove the corpus detects a
removed rule.

Layout of `base/` in the temporary repository it is copied into:

- `base/contract/*` becomes `.tuig/contract/*` (`progress-log.txt` becomes `progress.log`,
  because the repository ignores `*.log`).
- `base/decisions/*` becomes `.tuig/decisions/*`.
- `base/checks.json` becomes `.tuig/checks.json`.
- `base/inputs.json` holds the hidden-oracle check names the applicable task declares.

Case fields:

- `mutations`: applied in order. `replace` needs `search` to occur exactly once in the file
  (after CRLF is normalised to LF). `delete` removes a file or directory. `rename` moves `file`
  to   `to`. `write` replaces the whole file with `content`. Several cases (for example
  `contract-file-name-case` or `checks-config-name-case`) rename a path to a name that differs
  only in letter case; the gate must report them identically on case-sensitive and
  case-insensitive file systems.
- `hiddenChecks`: optional; replaces the declared hidden-oracle names from `inputs.json`.
- `receipts`: optional; the test-only human receipt store for the case (ADR 0051). The corpus
  never reads the user's receipt state: it uses the fake identity `/corpus/repository`. Absent
  means receipts for every accepted requirement and answered question after all mutations, so
  link cases are unaffected. `after: n` builds them after only the first `n` mutations (`0` is
  the unmodified base), so later mutations happen after the human's receipt. `identity: "other"`
  binds them to another repository. `append` adds later receipts (`kind`, `id`, `decision`) for
  the item's content at that point. `problem: true` simulates an unreadable store.
- `expect`: one entry per planted broken link. Each entry matches a finding on `rule`, `file` and,
  when given, `id`, `ref` and `message`. A case passes only if every entry is caught and no other
  finding is reported.

Paths in `mutations` use the repository layout, for example `.tuig/contract/requirements.yaml`.
