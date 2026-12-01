/**
 * JSON Schemas (draft-07) for the `.tuig/contract/` structured files. The published copies in
 * `schemas/contract-*.schema.json` must stay byte-for-byte equivalent; a test enforces this.
 */
const DRAFT = 'http://json-schema.org/draft-07/schema#';
const id = (prefix: string) => ({ type: 'string', pattern: '^' + prefix + '-[0-9]{3,}$' });
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' });
const ids = (prefix: string) => ({ type: 'array', uniqueItems: true, items: id(prefix) });
const provenance = {
  source: {
    ...text(1000),
    description: 'Where the item came from, for example a person, document or agent discovery.',
  },
  as_of: {
    type: 'string',
    pattern: '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$',
    description: 'Date (YYYY-MM-DD) the item was last known to be true.',
  },
  author: {
    type: 'string',
    maxLength: 200,
    pattern: '^(human|agent):\\S(.*\\S)?$',
    description: 'human:<name> or agent:<name>.',
  },
  confidence: { enum: ['high', 'medium', 'low'] },
} as const;
const reviewStatus = {
  enum: ['proposed', 'accepted', 'rejected'],
  description:
    'Only a human may set accepted. Agent-produced items are always proposed with source and confidence.',
};
const file = (name: string, title: string, key: string, item: Record<string, unknown>) => ({
  $schema: DRAFT,
  $id: 'https://tuig.dev/schemas/' + name + '.schema.json',
  title,
  type: 'object',
  additionalProperties: false,
  required: ['schema_version', key],
  properties: { schema_version: { const: 1 }, [key]: { type: 'array', items: item } },
});

export const REQUIREMENTS_SCHEMA = file(
  'contract-requirements',
  'tuig contract requirements (requirements.yaml), version 1',
  'requirements',
  {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'title', 'statement', 'status', 'source', 'as_of', 'author', 'confidence'],
    properties: {
      id: id('REQ'),
      title: text(200),
      statement: text(4000),
      status: reviewStatus,
      ...provenance,
      rationale: text(4000),
      supersedes: ids('REQ'),
      decisions: {
        type: 'array',
        uniqueItems: true,
        items: {
          type: 'string',
          pattern: '^\\.tuig/decisions/[0-9]{4}-[a-z0-9]+(-[a-z0-9]+)*\\.md$',
        },
        description: 'MADR records under .tuig/decisions/ that this requirement relies on.',
      },
      size: {
        enum: ['feature', 'small'],
        default: 'small',
        description:
          'Work size. Absent means small. Accepted feature-sized requirements must use EARS wording (ADR 0009, ADR 0049).',
      },
    },
  },
);

export const ACCEPTANCE_SCHEMA = file(
  'contract-acceptance',
  'tuig contract acceptance criteria (acceptance.json), version 1',
  'criteria',
  {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'requirements', 'description', 'checks', 'passes'],
    properties: {
      id: id('AC'),
      requirements: { ...ids('REQ'), minItems: 1 },
      description: text(4000),
      checks: {
        type: 'array',
        minItems: 1,
        uniqueItems: true,
        items: text(256),
        description: 'Names of visible checks in .tuig/checks.json that verify this criterion.',
      },
      passes: {
        type: 'boolean',
        readOnly: true,
        default: false,
        description:
          'Harness-only. The harness sets this from check results; agents cannot write it. Agent claims go in agent_claims.',
        $comment: 'ADR 0048: harness-owned field.',
      },
      agent_claims: {
        type: 'array',
        description: 'Agent claims about this criterion. Inferential only; never sets passes.',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['passes', 'note', 'as_of', 'author', 'inferential'],
          properties: {
            passes: { type: 'boolean' },
            note: text(4000),
            as_of: provenance.as_of,
            author: { ...provenance.author, pattern: '^agent:\\S(.*\\S)?$' },
            inferential: { const: true },
          },
        },
      },
    },
  },
);

export const ASSUMPTIONS_SCHEMA = file(
  'contract-assumptions',
  'tuig contract assumptions (assumptions.yaml), version 1',
  'assumptions',
  {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'statement', 'status', 'source', 'as_of', 'author', 'confidence'],
    properties: {
      id: id('ASM'),
      statement: text(4000),
      status: reviewStatus,
      ...provenance,
      supersedes: ids('ASM'),
    },
  },
);

export const OPEN_QUESTIONS_SCHEMA = file(
  'contract-open-questions',
  'tuig contract open questions (open-questions.yaml), version 1',
  'questions',
  {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'question', 'status', 'source', 'as_of', 'author'],
    properties: {
      id: id('OQ'),
      question: text(4000),
      status: { enum: ['open', 'answered', 'withdrawn'] },
      answer: text(4000),
      related: {
        type: 'array',
        uniqueItems: true,
        items: { type: 'string', pattern: '^(REQ|AC|ASM|OQ)-[0-9]{3,}$' },
        description: 'Items this question concerns, for example two conflicting assumptions.',
      },
      ...provenance,
      supersedes: ids('OQ'),
    },
    if: { required: ['status'], properties: { status: { const: 'answered' } } },
    then: { required: ['answer'], properties: { answer: true } },
    else: { properties: { answer: false } },
  },
);
