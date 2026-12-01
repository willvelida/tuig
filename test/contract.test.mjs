import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Ajv } from 'ajv';
import { parse as parseYaml } from 'yaml';
import {
  CONTRACT_DIR,
  CONTRACT_FILES,
  DECISIONS_DIR,
  loadContract,
  parseContract,
} from '../dist/engine/contract.js';
import * as embedded from '../dist/engine/contract-schemas.js';
import { ERRORS } from '../dist/cli/errors.js';

const data = 'test/data/contract';
const read = (path) => readFileSync(path, 'utf8');
// progress.log is stored as progress-log.txt because the repository ignores *.log files.
const SAMPLE_NAMES = { ...CONTRACT_FILES, progress: 'progress-log.txt' };
const validSources = () =>
  Object.fromEntries(
    Object.entries(SAMPLE_NAMES).map(([key, name]) => [key, read(join(data, 'valid', name))]),
  );
const SLOTS = {
  brief: 'brief',
  requirements: 'requirements',
  acceptance: 'acceptance',
  assumptions: 'assumptions',
  'open-questions': 'openQuestions',
  progress: 'progress',
};
const invalidSamples = readdirSync(join(data, 'invalid')).map((name) => ({
  name,
  slot: SLOTS[name.split('--')[0]],
  source: read(join(data, 'invalid', name)),
}));
const PUBLISHED = {
  requirements: ['contract-requirements', 'REQUIREMENTS_SCHEMA'],
  acceptance: ['contract-acceptance', 'ACCEPTANCE_SCHEMA'],
  assumptions: ['contract-assumptions', 'ASSUMPTIONS_SCHEMA'],
  openQuestions: ['contract-open-questions', 'OPEN_QUESTIONS_SCHEMA'],
};
const published = (key) => JSON.parse(read(`schemas/${PUBLISHED[key][0]}.schema.json`));
const sampleValue = (key, source) =>
  key === 'acceptance' ? JSON.parse(source) : parseYaml(source, { uniqueKeys: false });
// Samples that parse as single-document data but must fail the published JSON Schema.
const SCHEMA_INVALID = [
  'requirements--bad-id.yaml',
  'requirements--bad-status.yaml',
  'requirements--missing-confidence.yaml',
  'acceptance--missing-passes.json',
  'acceptance--claim-not-inferential.json',
  'acceptance--no-checks.json',
  'assumptions--bad-confidence.yaml',
  'open-questions--answered-without-answer.yaml',
  'open-questions--open-with-answer.yaml',
];

test('published contract schemas match the loader schemas and compile strictly', () => {
  for (const [key, [file, exported]] of Object.entries(PUBLISHED)) {
    const schema = published(key);
    assert.deepEqual(schema, JSON.parse(JSON.stringify(embedded[exported])), file);
    assert.equal(schema.$id, `https://tuig.dev/schemas/${file}.schema.json`);
    new Ajv({ strict: true }).compile(schema);
  }
});

test('valid contract samples pass the published schemas', () => {
  const sources = validSources();
  for (const key of Object.keys(PUBLISHED)) {
    const validate = new Ajv({ strict: true, allErrors: true }).compile(published(key));
    assert.equal(validate(sampleValue(key, sources[key])), true, JSON.stringify(validate.errors));
  }
});

test('invalid contract samples fail the published schemas', () => {
  for (const name of SCHEMA_INVALID) {
    const sample = invalidSamples.find((s) => s.name === name);
    assert.ok(sample, name);
    const validate = new Ajv({ strict: true }).compile(published(sample.slot));
    assert.equal(validate(sampleValue(sample.slot, sample.source)), false, name);
  }
});

test('requirement IDs and review statuses follow the contract format', () => {
  const schema = published('requirements');
  const item = schema.properties.requirements.items;
  assert.equal(item.properties.id.pattern, '^REQ-[0-9]{3,}$');
  assert.deepEqual(item.properties.status.enum, ['proposed', 'accepted', 'rejected']);
  assert.match(item.properties.status.description, /Only a human may set accepted/);
  for (const field of ['source', 'as_of', 'author', 'confidence'])
    assert.ok(item.required.includes(field), field);
});

test('acceptance schema marks passes as harness-only and agent claims as inferential', () => {
  const item = published('acceptance').properties.criteria.items;
  assert.equal(item.properties.passes.readOnly, true);
  assert.match(item.properties.passes.description, /^Harness-only\./);
  assert.ok(item.required.includes('passes'));
  const claim = item.properties.agent_claims.items;
  assert.deepEqual(claim.properties.inferential, { const: true });
  assert.ok(claim.required.includes('inferential'));
  assert.equal(claim.properties.author.pattern, '^agent:\\S(.*\\S)?$');
});

test('parseContract returns the validated contract', () => {
  const contract = parseContract(validSources());
  assert.equal(contract.brief.title, 'Invoice export');
  assert.deepEqual(Object.keys(contract.brief.sections), [
    'Goal',
    'Scope',
    'Out of scope',
    'Decisions',
    'Notes',
  ]);
  assert.match(contract.brief.sections.Scope, /## Not a heading inside a code fence/);
  assert.deepEqual(
    contract.requirements.map((r) => [r.id, r.status, r.as_of]),
    [
      ['REQ-001', 'accepted', '2026-12-01'],
      ['REQ-002', 'proposed', '2026-12-01'],
    ],
  );
  assert.equal(contract.acceptance[0].passes, false);
  assert.equal(contract.acceptance[0].agent_claims[0].inferential, true);
  assert.deepEqual(contract.assumptions[1].supersedes, ['ASM-001']);
  assert.equal(contract.openQuestions[1].answer, 'No.');
  assert.deepEqual(contract.progress[1], {
    at: '2026-12-01T04:10:00.250Z',
    actor: 'agent:tuig',
    event: 'question',
    message: 'Raised OQ-001 about time zones.',
  });
  assert.equal(DECISIONS_DIR, '.tuig/decisions');
  assert.equal(CONTRACT_DIR, '.tuig/contract');
});

test('parseContract accepts CRLF files and an empty progress log', () => {
  const sources = Object.fromEntries(
    Object.entries(validSources()).map(([key, value]) => [key, value.replace(/\n/g, '\r\n')]),
  );
  sources.progress = '';
  const contract = parseContract(sources);
  assert.deepEqual(contract.progress, []);
  assert.equal(contract.requirements.length, 2);
});

const assertContractError = (fn, file, label) =>
  assert.throws(
    fn,
    (error) => {
      assert.equal(error.code, 'TUIG_E_CONTRACT', label);
      assert.equal(error.fix, ERRORS.TUIG_E_CONTRACT.fix);
      assert.ok(error.fix.trim(), 'non-ok results need a next_action');
      assert.ok(error.message.includes(file), label + ': ' + error.message);
      assert.ok(error.issues.some((issue) => issue.file === file));
      return true;
    },
    label,
  );

test('every malformed sample fails with TUIG_E_CONTRACT naming the file', () => {
  assert.ok(invalidSamples.length >= 20);
  for (const { name, slot, source } of invalidSamples) {
    assert.ok(slot, name);
    assertContractError(
      () => parseContract({ ...validSources(), [slot]: source }),
      CONTRACT_FILES[slot],
      name,
    );
  }
});

test('loader rejects other malformed and missing inputs with coded errors', () => {
  const cases = [
    ['progress', '2026-12-01T04:00:00Z human:owner note No trailing newline.'],
    ['progress', '2026-12-01T04:00:00Z human:owner note Trailing space. \n'],
    ['progress', '2026-12-01T04:00:00Z human:owner note Tab\there.\n'],
    ['progress', '\n'],
    ['brief', '# A\n\n## Goal\nx\n## Goal\ny\n## Scope\ny\n## Out of scope\nz\n## Decisions\nd\n'],
    ['brief', '# A\n## Goal\nx\n## Scope\ny\n## Out of scope\nz\n## Decisions\nd\n# B\n'],
    ['requirements', 'schema_version: 2\nrequirements: []\n'],
    ['requirements', 'schema_version: 1\nrequirements: []\nextra: true\n'],
    ['requirements', '- not a mapping\n'],
    ['acceptance', '{"schema_version":1,"criteria":[],"passes":true}'],
    ['assumptions', ''],
    ['openQuestions', 'schema_version: 1\nquestions: []\n'.padEnd(1024 * 1024 + 1, '#')],
  ];
  for (const [slot, source] of cases)
    assertContractError(
      () => parseContract({ ...validSources(), [slot]: source }),
      CONTRACT_FILES[slot],
      slot + ': ' + JSON.stringify(source.slice(0, 60)),
    );
  const sources = validSources();
  delete sources.requirements;
  assertContractError(() => parseContract(sources), 'requirements.yaml', 'missing file');
});

test('errors report every broken file, bounded', () => {
  const sources = { ...validSources(), brief: 'no title\n', acceptance: '{', assumptions: '[' };
  assert.throws(
    () => parseContract(sources),
    (error) => {
      assert.equal(error.code, 'TUIG_E_CONTRACT');
      for (const file of ['brief.md', 'acceptance.json', 'assumptions.yaml'])
        assert.ok(
          error.issues.some((i) => i.file === file),
          file,
        );
      assert.ok(error.message.length < 2000);
      return true;
    },
  );
});

const snapshot = (dir) =>
  readdirSync(dir, { recursive: true })
    .sort()
    .map((name) => {
      const stat = statSync(join(dir, name));
      return [name, stat.size, stat.mtimeMs];
    });

test('loadContract reads .tuig/contract without writing', () => {
  const root = mkdtempSync(join(tmpdir(), 'tuig-contract-'));
  try {
    assert.throws(() => loadContract(root), { code: 'TUIG_E_CONTRACT_MISSING' });
    assert.ok(ERRORS.TUIG_E_CONTRACT_MISSING.fix.trim());
    const dir = join(root, '.tuig', 'contract');
    mkdirSync(dir, { recursive: true });
    for (const [key, value] of Object.entries(validSources()))
      writeFileSync(join(dir, CONTRACT_FILES[key]), value);
    const before = snapshot(root);
    const contract = loadContract(root);
    assert.equal(contract.progress.length, 3);
    assert.deepEqual(snapshot(root), before);
    rmSync(join(dir, 'progress.log'));
    mkdirSync(join(dir, 'progress.log'));
    assert.throws(
      () => loadContract(root),
      (error) => {
        assert.equal(error.code, 'TUIG_E_CONTRACT');
        assert.deepEqual(
          error.issues.filter((i) => i.file === 'progress.log').map((i) => i.message),
          ['must be a regular file'],
        );
        return true;
      },
    );
    rmSync(join(dir, 'progress.log'), { recursive: true });
    assertContractError(() => loadContract(root), 'progress.log', 'missing progress.log');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('contract loader source stays pure', () => {
  const source = read('src/engine/contract.ts');
  assert.doesNotMatch(source, /child_process|fetch\(|writeFile|appendFile|mkdir|rmSync|unlink/);
});
