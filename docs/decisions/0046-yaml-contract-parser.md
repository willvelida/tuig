# YAML parser for contract files

- Status: Accepted
- Date: 2026-12-01

## Context

Step 4.1 defines human-edited contract files under `.tuig/contract/`. Owner decision D1:
requirements, assumptions and open questions use YAML if a maintained, permissively licensed
library passes the dependency rule (§0 rule 5). Otherwise they use JSON. Node has no built-in
YAML parser.

## Decision

Add `yaml` 2.9.1 (eemeli/yaml) as an exact-pinned runtime dependency. npm registry metadata
was checked on 2026-12-01:

- Licence: ISC.
- Maintenance: 2.9.1 was published on 2026-09-11 (within 12 months, and older than two
  weeks). 2.8.x and 2.9.0 were released during 2025–2026, and a 3.0 pre-release line is active.
- Dependencies: none, so there are no transitive packages. It is pure JavaScript and needs
  Node >= 14.6, so it bundles into the Bun binary without native addons.

`js-yaml` 5.5.0 (MIT) was also considered. It was rejected because it has a runtime
dependency (`argparse`).

`requirements.yaml`, `assumptions.yaml` and `open-questions.yaml` are parsed with
`parseDocument` using the YAML 1.2 core schema, no custom tags, `merge: false`,
`uniqueKeys: true` and `strict: true`. These are rejected:

- any parser error or warning, including duplicate keys, multiple documents and unresolved
  tags such as `!!js/function`;
- every alias (`maxAliasCount: 0`).

The core schema keeps dates as strings and never executes code. `acceptance.json` stays JSON
because the harness writes it (ADR 0048). After parsing, validation uses the existing Ajv
8.20.0 dependency.

## Consequences

The CLI gains one dependency-free runtime package. Upgrades follow the same checks, and the
exact pin plus the lockfile integrity hash fix the bytes.
