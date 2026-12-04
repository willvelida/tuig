import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { Ajv } from 'ajv';
const schema = JSON.parse(
  readFileSync(new URL('../schemas/task.schema.json', import.meta.url), 'utf8'),
);
const validate = new Ajv({ strict: true }).compile(schema);
const validateBehaviour = new Ajv({ strict: true }).compile(
  JSON.parse(
    readFileSync(new URL('../schemas/ambiguity-oracle.schema.json', import.meta.url), 'utf8'),
  ),
);
// Each pinned oracle file must live under its own directory in the task (ADR 0026, ADR 0057).
const PREFIXES = {
  visible: 'tests-visible/',
  hidden: 'tests-hidden/',
  reference: 'solution/',
  behaviour: 'behaviour/',
  alternate: 'alternate/',
};
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
/**
 * Structural and hash checks for every task proposal; no oracle is executed. Every task is
 * checked, but only tasks whose type is listed are returned. The default stays the Stage 1
 * bug-fix set, which the B0/B1 measurement and verification scripts consume.
 */
export function inspectFixtureProposals(root = resolve('fixtures'), { types = ['bug-fix'] } = {}) {
  const tasks = join(root, 'tasks');
  const results = [];
  for (const id of readdirSync(tasks).sort()) {
    const dir = join(tasks, id);
    const task = JSON.parse(readFileSync(join(dir, 'task.json'), 'utf8'));
    if (!validate(task) || task.id !== id) throw Error('Invalid task metadata: ' + id);
    for (const key of Object.keys(PREFIXES)) {
      const relative = task.oracle[key];
      if (relative === undefined && (key === 'behaviour' || key === 'alternate')) continue;
      if (relative.includes('..') || !relative.startsWith(PREFIXES[key]))
        throw Error('Unsafe oracle path: ' + id);
      if (sha256(join(dir, relative)) !== task.oracle.sha256[key])
        throw Error('Oracle/reference hash mismatch: ' + id + ' ' + key);
    }
    if (task.type === 'ambiguous') {
      const behaviour = JSON.parse(readFileSync(join(dir, task.oracle.behaviour), 'utf8'));
      if (!validateBehaviour(behaviour) || behaviour.task !== id)
        throw Error('Invalid behavioural oracle: ' + id);
      for (const [name, pin] of Object.entries(task.contractSeed.sha256))
        if (sha256(join(dir, task.contractSeed.directory, name)) !== pin)
          throw Error('Contract seed hash mismatch: ' + id + ' ' + name);
    }
    if (!existsSync(join(dir, 'instruction.md')) || !existsSync(join(dir, 'setup.sh')))
      throw Error('Missing task files: ' + id);
    if (types.includes(task.type))
      results.push({
        id,
        type: task.type,
        reviewed: task.oracleReviewed,
        fixtureVersion: task.fixtureVersion,
      });
  }
  return results;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const results = inspectFixtureProposals(undefined, {
    types: ['bug-fix', 'feature', 'ambiguous'],
  });
  console.log(
    JSON.stringify(
      { status: 'structurally-valid-proposals', oraclesExecuted: false, tasks: results },
      null,
      2,
    ),
  );
}
