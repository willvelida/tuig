# Anthropic prompt caching

- Status: Accepted (owner willvelida approved D7 on 2026-12-04)
- Date: 2026-12-04
- Amends: ADR 0027 (native Anthropic Messages: "no explicit cache-control request")
- Follows: ADR 0024 (stable context), ADR 0055 (skill metadata in the prefix)

## Context

B0 and B1 recorded zero cached tokens: ADR 0027 sent no `cache_control`, so every request paid
the full input price for the same stable prefix. Step 4.8 (B2) compares runs with the context
files on and off. Without caching, a larger prefix costs more on every turn, so the ablation
would mostly measure the missing cache. The owner approved prompt caching (D7) as a separate
change before the B2 runs, in both conditions.

The adapter already parsed `cache_read_input_tokens`, `cache_creation_input_tokens` and the
`cache_creation` split (`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`), priced them
with `cached`, `cacheWrite5m` and `cacheWrite1h`, and carried `cached`, `cacheWrite5m` and
`cacheWrite1h` through the controller totals into `summary.json`. Only the request side was
missing.

## Decision

- `models.promptCaching` is `true` or `false` and defaults to `false`, so every existing
  configuration sends byte-identical requests. `validateConfig` and the adapter reject other
  values. Caching on requires the `cacheWrite5m` price (fail at adapter construction rather than
  on the first write).
- Only the native `anthropic` adapter reads it. `openai-compat` and `replay` ignore it.
- With caching on, `withPromptCaching` adds `cache_control: {"type": "ephemeral"}` (the default
  5-minute lifetime) to at most four blocks, the Anthropic limit:
  1. the last tool definition (the tool schemas);
  2. the system prompt, sent as one text block instead of a string: the ADR 0024 stable prefix
     with the system prompt, tool-schema text, `AGENTS.md` and the ADR 0055 skill metadata;
  3. the first user block: the task message and the contract excerpt as built at run start;
  4. the last block of the latest user message (a tool result or text) when the conversation
     has more than one message. Native history is append-only (ADR 0027), so each request's
     prefix is the previous request plus new turns and this breakpoint caches it incrementally.
- Nothing else changes: the same model, `max_tokens`, `output_config`, message order, block
  contents and tool definitions. Assistant blocks are never marked or changed, so signed
  thinking stays byte-identical. Thinking blocks and empty text never carry a breakpoint.
  The function copies; stored provider content is never mutated.
- Run records keep the adapter-neutral request (`model_request`), so `runs replay` and the
  frozen B0 and B1 records are unaffected. The wire body is not recorded.
- Prices: cache reads at `cached`, 5-minute writes at `cacheWrite5m`, 1-hour writes at
  `cacheWrite1h` (none are requested today), uncached input at `input`. Total input stays
  uncached plus reads plus writes (ADR 0027).

Field names were checked against the existing adapter code and the usage fields it already
parses; no hosted call was made.

## Consequences

- Hosted runs with caching on record non-zero `cached` and `cacheWrite5m` totals. A write costs
  more than plain input, so very short runs can cost slightly more; longer runs read the prefix
  and history at the cached price.
- A prefix below the provider's minimum cacheable length is simply not cached; that is not an
  error.
- Caching is per prefix and lasts minutes, so a run can read a prefix cached by an earlier run
  with the same prefix. Measurements must state their run order (ADR 0060).
- Tests (`test/prompt-caching.test.mjs`) check the breakpoint positions, the limit of four, that
  bodies differ only by `cache_control`, append-only history with signed thinking, usage parsing
  and pricing of reads and writes, and that caching is off by default.
