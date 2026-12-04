# Init template version 2, bundled Agent Skills and the skills lock (D5)

- Status: Accepted
- Date: 2026-12-02
- Amends: ADR 0019 (adds a template version; v1 stays immutable)

## Context

Step 4.5 ships three Agent Skills, `tuig-research`, `tuig-plan` and `tuig-validate`, that guide
an agent through the Stage 4 contract workflow. ADR 0019 makes the v1 init templates immutable,
so new scaffolding needs a new template version. Skills steer agents, so a consumer repository
must be able to see exactly which skill bytes it runs and to review updates before adopting
them. The owner decided D5 on 2026-12-02: add `templates/init/v2`, leave v1 byte-for-byte
unchanged, and pin skills by sha256 in a lock.

## Decision

**Template version 2.** `templates/init/v2/` holds unchanged copies of the three v1 files
(`config.json`, `checks.json`, `agents-section.md`), the three skills in
`skills/<name>/SKILL.md`, and `gitignore-entries.txt`: the two v1 ignore rules plus
`!.tuig/contract/progress.log`, so a consumer's `*.log` rule cannot hide the contract progress
log. `scripts/bundle-templates.mjs` bundles v2 (LF-normalised) into `src/engine/templates.ts`
with `TEMPLATE_VERSION = 2`; `templates/init/v1/` stays on disk unchanged and is no longer
bundled. Ignore rules are appended without replacing existing lines, as before.

**Template lock.** `.tuig/template.lock.json` keeps its format. Files init creates are recorded
with `templateVersion: 2`. Existing entries, including version-1 entries, are never rewritten;
a file that is deleted and created again is a new file and is recorded at version 2. Existing
locks are read as before.

**Skills.** `tuig init` installs `.agents/skills/tuig-*/SKILL.md` when they are missing and
never overwrites an existing skill: a differing file is reported as a conflict (`degraded`,
review with `tuig template diff` or `tuig skills diff`). The engine function `initialize`
installs skills only when called with `{ skills: true }`, which the CLI always passes. Fixture
and measurement scripts that call it directly (B0 and B1 measurement, safety fixtures, tests)
therefore keep the prompts they were frozen with (ADR 0044).

**Skills lock.** `.tuig/skills.lock.json` is
`{ "schema_version": 1, "skills": [{ "name", "templateVersion", "sha256" }] }`, sorted by name.
The skill file is always `.agents/skills/<name>/SKILL.md`; names must be valid skill names, so
a lock entry cannot point outside that directory. Init adds an entry only for a skill it
created, or for an unpinned existing skill whose bytes are exactly the bundled ones. It never
changes an existing entry. An invalid skills lock makes init fail before any write.

**Hash.** `sha256` is taken over the LF-normalised bytes of the single `SKILL.md` file: every
CR byte directly before an LF byte is dropped and nothing else changes. A CRLF checkout
therefore hashes the same as the committed LF file; a lone CR still changes the hash.

**Frontmatter validator.** A skill is valid when `SKILL.md` starts with YAML frontmatter
between `---` lines (parsed with `yaml`, ADR 0046, duplicate keys rejected) that is a mapping
with only the Agent Skills fields (`name`, `description`, `license`, `compatibility`,
`metadata`, `allowed-tools`); `name` is 1 to 64 characters of lowercase letters, digits and
single hyphens, not at either end, and equals the directory name; `description` is non-empty
and at most 1024 characters; `compatibility`, when present, is at most 500 characters; the
file is at most 64 KiB. Lengths count Unicode code points.

**Updates are shown, never applied.** `tuig skills diff` is read-only. It compares each
installed skill with the lock and with the skill bundled in the running binary and reports
`current`, `update_available`, `modified` (installed bytes differ from the lock), `missing`,
`not_installed` or `unlocked`, with frontmatter errors and a full-context line diff from the
installed file to the bundled one. Drift (`modified`, `missing` or invalid frontmatter) returns
`degraded`; updates alone return `ok` with a `next_action`. To adopt an update, a human removes
the skill directory and runs `tuig init`, which installs the bundled version and pins it.

**Doctor.** After trust and configuration checks, `tuig doctor` adds a `skills` check that
hashes and validates each locked skill. It never loads, activates or runs a skill (ADR 0018).
No lock passes with "No skills installed; run tuig init." A missing file, a hash mismatch,
invalid frontmatter or a malformed lock fails the check, so doctor is `degraded` with
`TUIG_E_PREREQUISITE` and a fix that points to `tuig skills diff`.

**Loading.** `src/main.ts` imports init and doctor lazily, like the other verbs, so the docs
verbs keep working from `dist/` without `node_modules` (ADR 0018) now that both use `yaml`.

## Consequences

No new dependency: `yaml@2.9.1` is already used for contracts (ADR 0046). The bundled
templates and `tuig template diff` now include the skills. A fresh init records version 2 for
every file, so the init test that checked version 1 was updated with the owner's approval.
tuig's own repository has the skills installed and pinned. Re-running the opt-in B1 measurement
script does not install skills, so its prompts are unchanged.
