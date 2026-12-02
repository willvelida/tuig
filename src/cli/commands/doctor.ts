import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { envelope, type Envelope } from '../envelope.js';
import { cliError } from '../errors.js';
import { CLI_NAME } from '../name.js';
import { detectSandbox, sandboxSpec, sandboxPrerequisiteError } from '../../sandbox/index.js';
import { selfHostConfig, verifySelfHost } from '../../engine/self-host.js';
import { SKILLS_LOCK, skillStates } from '../../engine/skills.js';
import { KNOWLEDGE_DIR, knowledgeItems } from '../../engine/knowledge.js';
import {
  git,
  repositoryIdentity,
  isTrusted,
  trustFile,
  validateConfig,
} from '../../engine/repository-state.js';

export type Check = { name: string; ok: boolean; detail: string; fix?: string; code?: string };
export function probe(name: string, argv: string[], cwd: string): { ok: boolean; detail: string } {
  const r = spawnSync(name, argv, { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 65536 });
  const ok = !r.error && (r.status === 0 || (name === 'sandbox-exec' && r.status === 1));
  return {
    ok,
    detail: ok
      ? (r.stdout || r.stderr).trim().split(/\r?\n/)[0] || 'Available'
      : 'Unavailable or failed version check',
  };
}
export function doctor(
  options: {
    cwd?: string;
    platform?: NodeJS.Platform;
    nodeVersion?: string;
    trustPath?: string;
    probe?: typeof probe;
  } = {},
): Envelope {
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const checkTool = options.probe ?? probe;
  const checks: Check[] = [];
  function add(name: string, ok: boolean, detail: string, fix: string, code?: string): void {
    checks.push(ok ? { name, ok, detail } : { name, ok, detail, fix, ...(code ? { code } : {}) });
  }
  const node = options.nodeVersion ?? process.versions.node;
  add('node', Number(node.split('.')[0]) >= 24, node, 'Install Node.js 24 or newer.');
  add(
    'platform',
    platform === 'linux' || platform === 'darwin',
    platform,
    'Use macOS or Linux (including WSL2).',
  );
  for (const [name, argv, fix] of [
    ['bun', ['--version'], 'Install Bun to compile standalone executables.'],
    ['git', ['--version'], 'Install Git.'],
    ['rg', ['--version'], 'Install ripgrep.'],
    ['gitleaks', ['version'], 'Install gitleaks on PATH; it is never downloaded automatically.'],
  ] as const) {
    const r = checkTool(name, [...argv], cwd);
    add(
      name,
      r.ok,
      name === 'gitleaks' && r.ok && !/\b\d+\.\d+\.\d+\b/.test(r.detail)
        ? 'Available (version unknown)'
        : r.detail,
      fix,
    );
  }
  if (platform === 'darwin' || platform === 'linux') {
    const ignored = sandboxSpec({ cwd, writable: [] }).ignoredPathEntries ?? 0;
    const name = platform === 'darwin' ? 'sandbox-exec' : 'bwrap';
    // Without an injected probe, check that the sandbox actually confines a command, not just that it exists.
    const working = options.probe ? null : detectSandbox(platform);
    const r = options.probe
      ? checkTool(name, platform === 'darwin' ? ['-h'] : ['--version'], cwd)
      : {
          ok: working !== null,
          detail: working
            ? working.kind + ' at ' + working.executable
            : (sandboxPrerequisiteError(platform) ?? 'Unavailable or not working'),
        };
    add(
      'sandbox',
      r.ok,
      r.detail +
        (ignored > 0
          ? ' Warning: unsafe or unverifiable PATH entries under hidden roots are ignored; use a clean native PATH (WSL: appendWindowsPath=false in /etc/wsl.conf).'
          : ''),
      'Install or enable ' +
        name +
        ' before auto-edit or auto runs (they refuse to run without it).',
    );
  }
  let root: string;
  try {
    root = realpathSync(git(['rev-parse', '--show-toplevel'], cwd));
  } catch {
    return envelope('doctor', { checks }, { status: 'unconfigured', next_action: 'git init' });
  }
  const configPath = join(root, '.' + CLI_NAME, 'config.json');
  add(
    'initialized',
    existsSync(configPath),
    existsSync(configPath) ? 'Configuration file exists.' : 'Configuration is missing.',
    CLI_NAME + ' init',
  );
  if (!existsSync(configPath))
    return envelope(
      'doctor',
      { checks },
      { status: 'unconfigured', next_action: CLI_NAME + ' init' },
    );
  try {
    const trusted = isTrusted(repositoryIdentity(root), options.trustPath ?? trustFile());
    add(
      'trusted',
      trusted,
      trusted ? 'User trust matches path and root commit.' : 'Repository is not trusted.',
      CLI_NAME + ' trust',
    );
    if (!trusted) {
      const error = cliError('TUIG_E_UNTRUSTED');
      return envelope(
        'doctor',
        { checks },
        { status: 'unconfigured', error, next_action: CLI_NAME + ' trust' },
      );
    }
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const errors = validateConfig(config);
    add(
      'config',
      errors.length === 0,
      errors.length ? errors.join(' ') : 'Configuration is valid.',
      'Repair ' + configPath,
    );
    add(
      'secret gate',
      config.secretGate === 'required',
      config.secretGate === 'required'
        ? 'Required.'
        : 'Disabled (including legacy configurations).',
      'Set secretGate to required in .tuig/config.json and install gitleaks on PATH.',
    );
    if (config.selfHost !== undefined) {
      try {
        const pin = selfHostConfig(config.selfHost);
        if (!trusted || !pin || errors.length) throw new Error('Untrusted or invalid config');
        verifySelfHost(root, pin, true);
        add(
          'self host',
          true,
          'Invoking pinned hash and clean tagged build identity verified.',
          '',
        );
      } catch {
        const error = cliError('TUIG_E_SELFHOST_UNPINNED');
        add('self host', false, error.message, error.fix, error.code);
        return envelope('doctor', { checks }, { status: 'error', error, next_action: error.fix });
      }
    }
    if (errors.length) throw new Error(errors.join(' '));
  } catch (cause) {
    const error = cliError('TUIG_E_CONFIG', cause instanceof Error ? cause.message : String(cause));
    return envelope('doctor', { checks }, { status: 'error', error, next_action: error.fix });
  }
  // Hashes and frontmatter only: skills are never loaded or run by doctor (ADR 0018, ADR 0054).
  const skillsFix =
    'Review the drift with ' +
    CLI_NAME +
    ' skills diff; restore the locked SKILL.md, or have a human remove the skill directory and run ' +
    CLI_NAME +
    ' init.';
  try {
    const states = skillStates(root);
    const drift = states?.filter((state) => state.status !== 'ok') ?? [];
    add(
      'skills',
      drift.length === 0,
      states === undefined
        ? 'No skills installed; run ' + CLI_NAME + ' init.'
        : drift.length
          ? drift.map((state) => state.name + ': ' + state.status + '.').join(' ')
          : states.length + ' skill(s) match ' + SKILLS_LOCK + '.',
      skillsFix,
    );
  } catch (cause) {
    add('skills', false, cause instanceof Error ? cause.message : String(cause), skillsFix);
  }
  // Frontmatter only: knowledge items are never loaded into a prompt by doctor (ADR 0056).
  const knowledgeFix =
    'Repair the frontmatter of each listed file in ' +
    KNOWLEDGE_DIR +
    '/ (id, status, source, confidence, created; ' +
    KNOWLEDGE_DIR +
    '/README.md describes the format), or move non-item files out of it.';
  try {
    const items = knowledgeItems(root);
    const invalid = items?.filter((entry) => entry.errors.length) ?? [];
    add(
      'knowledge',
      invalid.length === 0,
      items === undefined
        ? 'No ' + KNOWLEDGE_DIR + '/ knowledge base.'
        : invalid.length
          ? invalid
              .slice(0, 5)
              .map((entry) => entry.path + ': ' + entry.errors.join(' '))
              .join(' ') + (invalid.length > 5 ? ' (' + invalid.length + ' invalid items)' : '')
          : items.length + ' knowledge item(s) valid.',
      knowledgeFix,
    );
  } catch (cause) {
    add('knowledge', false, cause instanceof Error ? cause.message : String(cause), knowledgeFix);
  }
  const failed = checks.filter((check) => !check.ok);
  if (failed.length) {
    const error = cliError('TUIG_E_PREREQUISITE');
    return envelope(
      'doctor',
      { checks },
      { status: 'degraded', error, next_action: failed[0]?.fix ?? error.fix },
    );
  }
  return envelope('doctor', { checks }, { status: 'ok' });
}
