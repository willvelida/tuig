import { spawn } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { SAFE_GIT_ENV } from '../../engine/git.js';
import { isHumanOptIn } from '../../engine/human-env.js';
import { workspacePath } from './paths.js';
import { sandboxArgv, sandboxSpec, type Sandbox } from '../../sandbox/index.js';
import { sandboxEnvironment } from '../../sandbox/environment.js';
import { startSandboxSupervisor } from '../../sandbox/linux-supervisor.js';

export type ProcessResult = {
  output: string;
  stdout: string;
  status: 'ok' | 'nonzero_exit' | 'timeout' | 'cancelled';
  exitCode: number | null;
  /** Present and true only when combined output passed the collection limit and the group was stopped. */
  overflow?: true;
};

export type ProcessOptions = {
  /** Aborting kills the whole process group. */
  signal?: AbortSignal;
  /** Names of extra parent variables explicitly allowed by trusted configuration. */
  passEnv?: string[];
  /** Time between SIGTERM and SIGKILL for the group. */
  graceMs?: number;
  /** OS sandbox confining the command to the worktree and its temporary home. */
  sandbox?: Sandbox;
  /** Host-only oracle directories denied to agent subprocesses and visible checks. */
  hiddenReadPaths?: string[];
  /** Host-only final validation outputs, never accepted from agent tool arguments. */
  additionalWritablePaths?: string[];
  /** Host-owned visible checks isolate Python bytecode from writable sources. */
  pythonCacheIsolation?: boolean;
  /** Confined checks get a private /var/tmp; never a writable host temporary mount. */
  checkTempIsolation?: boolean;
  /** Host-pinned setup only; agent arguments cannot request this exposure. */
  setupNpmCacheSeed?: boolean;
};

function canonicalSandboxPath(path: string, purpose: string): string {
  try {
    return realpathSync(path);
  } catch (cause) {
    throw new Error('Cannot resolve sandbox ' + purpose + ' path.', { cause });
  }
}

const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * The environment a tool sees: never the parent's. PATH and locale pass
 * through, HOME and TMPDIR point to a fresh temporary directory, Git hooks
 * stay disabled, and only explicitly configured names are added.
 */
export function minimalEnv(
  home: string,
  passEnv: string[] = [],
  pythonCacheIsolation = false,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...SAFE_GIT_ENV, HOME: home, TMPDIR: join(home, 'tmp') };
  const names = [
    'PATH',
    'LANG',
    'LC_ALL',
    ...(process.platform === 'win32' ? ['SystemRoot', 'WINDIR', 'PATHEXT'] : []),
  ];
  for (const name of [...names, ...passEnv])
    // Human opt-ins never reach a tool, even when trusted passEnv lists them (ADR 0051).
    if (!isHumanOptIn(name) && process.env[name] !== undefined) env[name] = process.env[name];
  if (pythonCacheIsolation) {
    // A fresh process-private prefix prevents reading forged workspace bytecode.
    env.PYTHONPYCACHEPREFIX = join(home, 'pycache');
    env.PYTHONDONTWRITEBYTECODE = '1';
  }
  if (process.platform === 'win32') env.TEMP = env.TMP = env.TMPDIR;
  return env;
}

/**
 * Run argv in its own process group. On timeout or cancellation the whole
 * group receives SIGTERM, then SIGKILL after a grace period; when the leader
 * exits, anything it left behind in the group is reaped the same way.
 * Callers decide whether argv may run (policy for agent calls, trusted config for checks).
 * `maxOutput` caps the combined stdout and stderr bytes collected (default 64 MiB); past it the
 * group is terminated during execution and the result is marked `overflow`.
 */
export async function runProcess(
  root: string,
  argv: string[],
  cwd: string,
  timeoutMs: number,
  options: ProcessOptions = {},
  maxOutput: number = MAX_OUTPUT,
): Promise<ProcessResult> {
  const dir = workspacePath(root, cwd);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-home-')));
  mkdirSync(join(home, 'tmp'));
  const graceMs = options.graceMs ?? 2000;
  try {
    return await new Promise<ProcessResult>((settle) => {
      const chunks: Buffer[] = [];
      const stdout: Buffer[] = [];
      let size = 0,
        reason: 'timeout' | 'cancelled' | null = null,
        overflow = false,
        exitCode: number | null = null,
        spawnError: Error | null = null,
        settled = false;
      const spec = sandboxSpec({
        cwd: dir,
        ...(options.setupNpmCacheSeed &&
        options.passEnv?.includes('TUIG_NPM_CACHE_SEED') &&
        process.env.TUIG_NPM_CACHE_SEED !== undefined
          ? { setupSeed: process.env.TUIG_NPM_CACHE_SEED }
          : {}),
        writable: [
          workspacePath(root, '.'),
          home,
          ...(options.additionalWritablePaths ?? []).map((path) =>
            canonicalSandboxPath(path, 'writable'),
          ),
        ],
      });
      // The worktree's `.git` gitfile names its Git directory: a confined command must not
      // repoint it (ADR 0063). A `.git` directory (a plain repository) keeps its old behaviour.
      const gitfile = join(workspacePath(root, '.'), '.git');
      try {
        if (lstatSync(gitfile).isFile()) spec.readOnlyFiles = [gitfile];
      } catch {
        // No gitfile: nothing to protect; host-side Git never discovers one (ADR 0063).
      }
      const inside = (parent: string, child: string): boolean => {
        const rel = relative(parent, child);
        return (
          !isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')
        );
      };
      // The Linux spec always hides /var/tmp and exposes only checked tool
      // prefixes there. Do not add unchecked PATH exceptions for visible checks.
      for (const suppliedPath of options.hiddenReadPaths ?? []) {
        const path = canonicalSandboxPath(suppliedPath, 'hidden read');
        if (spec.writable.some((w) => inside(w, path) || inside(path, w)))
          throw new Error('Oracle isolation overlaps workspace.');
        spec.hidden.push(path);
        spec.readOnly = spec.readOnly.filter((r) => !inside(r, path) && !inside(path, r));
      }
      const command = options.sandbox ? sandboxArgv(options.sandbox, spec, argv) : argv;
      // A host-only pipe reports namespace init's host PID before the tool runs.
      // The watchdog inherits its read end, including across abrupt harness death.
      if (options.sandbox?.kind === 'bwrap') command.splice(1, 0, '--info-fd', '3');
      const toolEnv = minimalEnv(home, options.passEnv, options.pythonCacheIsolation);
      const child = spawn(command[0]!, command.slice(1), {
        cwd: dir,
        env: options.sandbox ? sandboxEnvironment(toolEnv) : toolEnv,
        // bwrap supplies the private PID namespace/session. Keep its monitor
        // out of a new group-leader role so setsid cannot silently fork it.
        detached: options.sandbox?.kind !== 'bwrap',
        shell: false,
        stdio:
          options.sandbox?.kind === 'bwrap'
            ? ['ignore', 'pipe', 'pipe', 'pipe']
            : ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let supervisor: ReturnType<typeof startSandboxSupervisor> | undefined;
      if (options.sandbox?.kind === 'bwrap' && child.pid !== undefined) {
        try {
          supervisor = startSandboxSupervisor(child.pid, child.stdio[3]);
          // Only the watchdog reads this host-only channel. Close the harness's
          // duplicate before yielding to the event loop.
          child.stdio[3]?.destroy();
        } catch {
          child.kill('SIGKILL');
        }
      }
      const signalGroup = (signal: NodeJS.Signals): void => {
        // A monitor that changed its session still has a direct-PID watchdog.
        supervisor?.kill(signal);
        if (child.pid === undefined) return;
        if (
          options.sandbox?.kind === 'bwrap' &&
          (child.exitCode !== null || child.signalCode !== null)
        )
          return;
        try {
          // A negative pid addresses the whole process group the child leads.
          process.kill(
            process.platform === 'win32' || options.sandbox?.kind === 'bwrap'
              ? child.pid
              : -child.pid,
            signal,
          );
        } catch {
          // ESRCH: the group is already gone.
        }
      };
      let killTimer: NodeJS.Timeout | undefined;
      let drainTimer: NodeJS.Timeout | undefined;
      const terminate = (): void => {
        signalGroup('SIGTERM');
        killTimer ??= setTimeout(() => signalGroup('SIGKILL'), graceMs);
        // A descendant that left the group (setsid) can hold the pipes open forever;
        // stop waiting for them one grace period after SIGKILL.
        drainTimer ??= setTimeout(
          () => {
            child.stdout!.destroy();
            child.stderr!.destroy();
            finish();
          },
          graceMs * 2 + 250,
        );
      };
      const timer = setTimeout(() => {
        reason ??= 'timeout';
        terminate();
      }, timeoutMs);
      const onAbort = (): void => {
        reason ??= 'cancelled';
        terminate();
      };
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });
      const collect = (data: Buffer, isStdout = false): void => {
        size += data.length;
        if (size > maxOutput) {
          if (!overflow) terminate();
          overflow = true;
          return;
        }
        chunks.push(data);
        if (isStdout) stdout.push(data);
      };
      child.stdout!.on('data', (data: Buffer) => collect(data, true));
      child.stderr!.on('data', collect);
      // Background children keep the pipes open after the leader exits; reap them.
      child.on('exit', (code) => {
        exitCode = code;
        terminate();
      });
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (drainTimer) clearTimeout(drainTimer);
        signalGroup('SIGKILL');
        options.signal?.removeEventListener('abort', onAbort);
        let output = Buffer.concat(chunks).toString('utf8');
        if (overflow)
          output += '\nProcess output exceeded ' + maxOutput + ' bytes and was stopped.';
        if (spawnError) output += '\nProcess failed: ' + spawnError.message;
        if (reason)
          output +=
            '\nProcess ' +
            (reason === 'timeout' ? 'timed out' : 'was cancelled') +
            '; its process group was terminated.';
        settle({
          output,
          stdout: Buffer.concat(stdout).toString('utf8'),
          status: reason ?? (exitCode === 0 && !overflow && !spawnError ? 'ok' : 'nonzero_exit'),
          exitCode,
          ...(overflow ? { overflow: true as const } : {}),
        });
      };
      child.on('error', (error) => {
        spawnError = error;
        finish();
      });
      child.on('close', finish);
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
