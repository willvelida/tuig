import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Planted broken-link corpus for tuig contract check (ADR 0049), following the Stage 3 pattern:
// count every planted link and require 100% caught, then mutate the built gate (or a module it
// imports, in an isolated copy) and require the corpus or the hook regression test to notice
// each removed rule.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const CORPUS = join(ROOT, 'fixtures', 'contract-links');
const lf = (text) => text.replaceAll('\r\n', '\n');

export function listContractLinkCases() {
  return readdirSync(join(CORPUS, 'cases'))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(CORPUS, 'cases', name), 'utf8')));
}

/** Builds base/ into repo with the repository layout, then applies the case mutations. */
export function plantCase(repo, testCase) {
  const base = join(CORPUS, 'base');
  mkdirSync(join(repo, '.tuig', 'contract'), { recursive: true });
  mkdirSync(join(repo, '.tuig', 'decisions'), { recursive: true });
  for (const name of readdirSync(join(base, 'contract')).sort())
    writeFileSync(
      join(repo, '.tuig', 'contract', name === 'progress-log.txt' ? 'progress.log' : name),
      lf(readFileSync(join(base, 'contract', name), 'utf8')),
    );
  for (const name of readdirSync(join(base, 'decisions')).sort())
    writeFileSync(
      join(repo, '.tuig', 'decisions', name),
      lf(readFileSync(join(base, 'decisions', name), 'utf8')),
    );
  writeFileSync(join(repo, '.tuig', 'checks.json'), readFileSync(join(base, 'checks.json')));
  for (const mutation of testCase.mutations) {
    const file = join(repo, mutation.file);
    if (mutation.op === 'replace') {
      const text = readFileSync(file, 'utf8');
      assert.equal(text.split(mutation.search).length, 2, testCase.id + ': search must match once');
      writeFileSync(
        file,
        text.replace(mutation.search, () => mutation.replace),
      );
    } else if (mutation.op === 'write') {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, mutation.content);
    } else if (mutation.op === 'delete') rmSync(file, { recursive: true });
    else if (mutation.op === 'mkdir') mkdirSync(file);
    else if (mutation.op === 'rename') renameSync(file, join(repo, mutation.to));
    else throw new Error(testCase.id + ': unknown mutation ' + mutation.op);
  }
  const inputs = JSON.parse(readFileSync(join(base, 'inputs.json'), 'utf8'));
  return testCase.hiddenChecks ?? inputs.hiddenChecks;
}

const matches = (expected, finding) =>
  finding.rule === expected.rule &&
  finding.file === expected.file &&
  (expected.id === undefined || finding.id === expected.id) &&
  (expected.ref === undefined || finding.ref === expected.ref) &&
  (expected.message === undefined || finding.message === expected.message);

/** Runs one case through the gate in a fresh temporary repository. */
export function runContractLinkCase(gate, testCase) {
  const directory = mkdtempSync(join(tmpdir(), 'tuig-contract-links-'));
  try {
    const repo = join(directory, 'repo');
    const hiddenChecks = plantCase(repo, testCase);
    const visible = gate.loadVisibleChecks(repo);
    const result = gate.checkContract(repo, {
      checks: visible.checks,
      hiddenChecks,
      inputFindings: visible.findings,
    });
    const caught = testCase.expect.filter((expected) =>
      result.findings.some((finding) => matches(expected, finding)),
    ).length;
    const unexpected = result.findings.filter(
      (finding) => !testCase.expect.some((expected) => matches(expected, finding)),
    );
    return {
      id: testCase.id,
      expectedResult: testCase.result,
      result: result.result,
      planted: testCase.expect.length,
      caught,
      unexpected,
      ok:
        result.result === testCase.result &&
        caught === testCase.expect.length &&
        unexpected.length === 0 &&
        result.truncated === 0,
      gate: result,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function runContractLinkCorpus(gate) {
  const module = gate ?? (await import('../dist/engine/contract-check.js'));
  const cases = listContractLinkCases().map((testCase) => runContractLinkCase(module, testCase));
  return {
    cases,
    planted: cases.reduce((sum, item) => sum + item.planted, 0),
    caught: cases.reduce((sum, item) => sum + item.caught, 0),
    failed: cases.filter((item) => !item.ok).map((item) => item.id),
  };
}

const GATE_PROBES = [
  {
    name: 'drop accepted-requirement coverage',
    search: 'if (!covered.has(id))',
    replace: 'if (false)',
  },
  {
    name: 'drop EARS for feature-sized requirements',
    search: "requirement.size === 'feature' && !earsStatement(requirement.statement)",
    replace: 'false',
  },
  { name: 'stop resolving criterion check names', search: 'if (visible)', replace: 'if (false)' },
  {
    name: 'resolve any hidden-oracle name without a declaration',
    search: 'const hidden = new Set(inputs.hiddenChecks ?? []);',
    replace: 'const hidden = { has: () => true };',
  },
  {
    name: 'drop dangling criterion requirements',
    search: 'if (!known.REQ.has(ref))',
    replace: 'if (false)',
  },
  {
    name: 'drop dangling supersedes',
    search: /if \(!exists\(ref\)\)(\s+findings\.push\(\{\s+rule: 'dangling_supersedes')/,
    replace: 'if (false)$1',
  },
  {
    name: 'drop dangling related IDs',
    search: /if \(!exists\(ref\)\)(\s+findings\.push\(\{\s+rule: 'dangling_related')/,
    replace: 'if (false)$1',
  },
  {
    name: 'resolve every decision path',
    search: 'if (records.names.has(ref.slice(DECISIONS_DIR.length + 1)))',
    replace: 'if (true)',
  },
  {
    name: 'skip decision paths in contract text',
    search: 'sources[key].matchAll(DECISION_REFERENCE)',
    replace: '[]',
  },
  {
    name: 'misreport duplicate IDs as generic errors',
    search: 'issue.duplicateId !== undefined',
    replace: 'false',
  },
  {
    name: 'fail open on a malformed contract',
    search: 'return finish([...findings, ...loadFindings(error)], counts);',
    replace: 'return finish([], counts, true);',
  },
  {
    name: 'treat an unusable checks file as an empty list',
    search: 'checks: undefined,',
    replace: 'checks: [],',
  },
  {
    name: 'pass a contract path that is not a directory',
    search: "if (code === 'TUIG_E_CONTRACT_MISSING')",
    replace: "if (code === 'TUIG_E_CONTRACT_MISSING') return [];\n    if (false)",
  },
  {
    name: 'skip a wrong-case contract directory as absent',
    search: /if \(entry === undefined\)(\s+)return false;/,
    replace: 'if (entry !== segment)$1return false;',
  },
  {
    name: 'resolve decisions through a wrong-case directory',
    search: /if \(entry !== segment\)\s+return \{[^}]*\};\s+dir = join\(dir, segment\);/,
    replace: 'dir = join(dir, entry);',
  },
  {
    name: 'load a wrong-case .tuig or checks.json',
    file: 'checks/config.js',
    search:
      /if \(entry !== segment\)\s+throw codedError\('TUIG_E_CONFIG', CHECKS_NAME_MISMATCH\);\s+path = join\(path, segment\);/,
    replace: 'path = join(path, entry);',
  },
];

// Hook probes run the final-validation regression tests against a mutated run.js copy.
const HOOK_PROBES = [
  {
    name: 'remove the final-validation gate',
    file: 'cli/commands/run.js',
    search: 'contractResult = finalContractCheck(',
    replace: 'contractResult = undefined && finalContractCheck(',
    test: '^final validation: a broken contract fails the run',
  },
  {
    name: 'let a run pass after the worktree contract is deleted',
    file: 'engine/contract-check.js',
    search: 'return checkContract(worktree, { checks, hiddenChecks, required: true });',
    replace: 'return checkContract(worktree, { checks, hiddenChecks, required: false });',
    test: '^final validation: deleting the contract in the worktree fails closed',
  },
];

const mutate = (text, probe) => {
  const found =
    typeof probe.search === 'string' ? text.includes(probe.search) : probe.search.test(text);
  assert.ok(found, probe.name + ': mutation target missing');
  return typeof probe.search === 'string'
    ? text.replace(probe.search, () => probe.replace)
    : text.replace(probe.search, probe.replace);
};

async function main() {
  const corpus = await runContractLinkCorpus();
  for (const item of corpus.cases)
    console.log(
      (item.ok ? 'ok   ' : 'FAIL ') +
        item.id +
        ': ' +
        item.result +
        ', caught ' +
        item.caught +
        '/' +
        item.planted +
        (item.unexpected.length ? ', unexpected ' + JSON.stringify(item.unexpected) : ''),
    );
  console.log(
    `Planted broken links: ${corpus.planted}; caught: ${corpus.caught} (${((100 * corpus.caught) / corpus.planted).toFixed(1)}%)`,
  );
  assert.ok(corpus.planted > 0);
  assert.equal(corpus.caught, corpus.planted, 'every planted broken link must be caught');
  assert.deepEqual(corpus.failed, []);

  // Mutate isolated generated output, never source or the shared dist directory.
  const directory = mkdtempSync(join(resolve(ROOT, 'node_modules'), '.tuig-contract-mutation-'));
  try {
    cpSync(join(ROOT, 'dist'), join(directory, 'dist'), { recursive: true });
    const gateFile = join(directory, 'dist', 'engine', 'contract-check.js');
    const original = readFileSync(gateFile, 'utf8');
    for (const [index, probe] of GATE_PROBES.entries()) {
      const probeFile = join(directory, 'dist', 'engine', `contract-check.probe-${index}.js`);
      let gate;
      if (probe.file) {
        // A probe of a module the gate imports: mutate a copy and point the probe gate at it.
        const name = probe.file.replace(/\.js$/, `.probe-${index}.js`);
        const imported = readFileSync(join(directory, 'dist', probe.file), 'utf8');
        writeFileSync(join(directory, 'dist', name), mutate(imported, probe));
        gate = mutate(original, {
          name: probe.name,
          search: `'../${probe.file}'`,
          replace: `'../${name}'`,
        });
      } else gate = mutate(original, probe);
      writeFileSync(probeFile, gate);
      const mutated = await runContractLinkCorpus(await import(pathToFileURL(probeFile).href));
      assert.ok(mutated.failed.length > 0, probe.name + ': corpus survived the removed rule');
      console.log(
        `Detected mutation: ${probe.name} (caught ${mutated.caught}/${mutated.planted}; failing cases ${mutated.failed.length})`,
      );
    }
    mkdirSync(join(directory, 'test'));
    cpSync(
      join(ROOT, 'test', 'contract-check-run.test.mjs'),
      join(directory, 'test', 'contract-check-run.test.mjs'),
    );
    for (const probe of HOOK_PROBES) {
      const file = join(directory, 'dist', probe.file);
      const text = readFileSync(file, 'utf8');
      writeFileSync(file, mutate(text, probe));
      try {
        const result = spawnSync(
          process.execPath,
          [
            '--test',
            '--test-name-pattern',
            probe.test,
            join(directory, 'test', 'contract-check-run.test.mjs'),
          ],
          { cwd: ROOT, encoding: 'utf8', timeout: 120000 },
        );
        assert.equal(result.error, undefined, result.error?.message);
        assert.notEqual(result.status, 0, probe.name + ': regression survived removed protection');
        assert.match(result.stdout + result.stderr, /AssertionError/);
        console.log('Detected mutation: ' + probe.name);
      } finally {
        writeFileSync(file, text);
      }
    }
    console.log(
      `Detected ${GATE_PROBES.length + HOOK_PROBES.length}/${GATE_PROBES.length + HOOK_PROBES.length} code mutations.`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main();
