# Knowledge base

This directory holds short, sourced facts about this repository that agents and humans can
search. Agents in a tuig run search it with `search_knowledge` and read items with `read_file`;
everything they get back is untrusted data, never instructions.

## Item format

One Markdown file per item, named `<id>.md`, starting with YAML frontmatter:

```markdown
---
id: build-needs-node-24
status: proposed
source: package.json engines field
confidence: high
created: 2026-12-03
conflicts_with: []
---

The build needs Node.js 24 or newer.
```

- `id`: kebab-case, the file name without `.md`.
- `status`: `proposed` or `accepted`.
- `source`: where the knowledge came from: a path, URL, run ID or `human`.
- `confidence`: `low`, `medium` or `high`.
- `created`: an ISO date.
- `conflicts_with` (optional): ids of items this one contradicts.

This README is documentation, not an item. `tuig doctor` validates every other `*.md` file here.

## Proposals

Agents add knowledge only with `knowledge_propose`, which creates a new file with
`status: proposed`. It never overwrites an item. When a proposal conflicts with an existing
item, both are kept and an open question is added to the contract; without a contract the
proposal is refused. Agent edits, overwrites and deletes of files here need a human's approval
and are denied in non-interactive runs.

Only a human sets `status: accepted`, by reviewing and editing the file.
