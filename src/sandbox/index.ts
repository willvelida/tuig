import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { bwrapArgv } from './linux-bwrap.js';
import { seatbeltArgv } from './macos-seatbelt.js';
import { sandboxEnvironment } from './environment.js';

/**
 * The OS sandbox boundary. The runner also installs the Linux lifetime
 * watchdog and filters the environment before spawning a confined command.
 */
export type SandboxKind = 'bwrap' | 'seatbelt';
export type Sandbox = { kind: SandboxKind; executable: string };

/** What a sandboxed command may touch. All paths are canonical and absolute. */
export type SandboxSpec = {
  cwd: string;
  /** Read-write: the worktree and the tool's temporary home. */
  writable: string[];
  /** Hidden (Linux) or unreadable (macOS): the real home and personal mounts. */
  hidden: string[];
  /** Read-only exceptions inside hidden locations, such as tool installs. */
  readOnly: string[];
  /**
   * Files inside a writable tree that stay read-only: the run worktree's `.git` gitfile, so a
   * confined command cannot repoint the worktree at a Git directory it built (ADR 0063).
   */
  readOnlyFiles?: string[];
  /**
   * No hard links at all under Seatbelt (ADR 0063). Its `file-link` is not part of `file-write*`,
   * so without this a confined command could link a file it may not write (the main checkout's
   * `.git/config`) into the worktree and write it through the new name; which path a `file-link`
   * filter matches is undocumented, so the deny is unconditional. bubblewrap needs no rule:
   * `link()` across its separate binds fails with `EXDEV`.
   */
  confineHardLinks?: boolean;
  /** Count only: diagnostics must not disclose ignored personal paths. */
  ignoredPathEntries?: number;
};

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function which(name: string, path = process.env.PATH ?? ''): string | null {
  for (const directory of path.split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue;
    const candidate = join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const CREDENTIAL_CHILDREN = [
  '.ssh',
  '.aws',
  '.config',
  '.gnupg',
  '.netrc',
  '.docker',
  '.kube',
  '.azure',
  '.npmrc',
  '.pypirc',
];

function inside(parent: string, path: string): boolean {
  return path === parent || path.startsWith(parent.endsWith('/') ? parent : parent + '/');
}

/** Filesystem roots can be mounted below /media/<user> or at arbitrary depths. */
function hostMountRoots(): Set<string> | null {
  if (process.platform !== 'linux') return new Set();
  try {
    const roots = new Set<string>();
    const info = readFileSync('/proc/self/mountinfo', 'utf8');
    if (info.length > 1024 * 1024) return null;
    for (const line of info.trim().split('\n')) {
      const fields = line.split(' ');
      const path = fields[4];
      if (!path || !fields[3]) return null;
      // A narrow tool-subdirectory bind from an outer sandbox is not a drive
      // root. It must still pass the same native-install and child checks.
      if (fields[3] === '/')
        roots.add(
          path.replace(/\\([0-7]{3})/g, (_, octal: string) =>
            String.fromCharCode(parseInt(octal, 8)),
          ),
        );
    }
    return roots.has('/') ? roots : null;
  } catch {
    // Without authoritative mount identity, expose no hidden-root exceptions.
    return null;
  }
}

// A lexical check supplements the real home: WSL profiles need not belong to
// the current Linux user, and mount roots can have no credential files yet.
function sensitive(path: string, home: string): boolean {
  return (
    inside(path, home) ||
    ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME'].some((name) => {
      const base = process.env[name];
      return base !== undefined && isAbsolute(base) && path === canonical(base);
    }) ||
    /\/(?:Documents|Downloads|Desktop|Pictures|Music|Videos|Public|\.var\/app)$/.test(path) ||
    inside('/run', path) ||
    inside('/var/run', path) ||
    path === '/var/tmp' ||
    /\/(?:\.local\/(?:share|state)|Library)(?:$|\/(?:Caches|Application Support|Preferences)$)/.test(
      path,
    ) ||
    /\/(?:\.local|\.config|\.cache|\.var)$/.test(path) ||
    /^\/(?:mnt|media|Volumes)(?:\/[^/]+)?$/.test(path) ||
    /^\/(?:home|Users)(?:\/[^/]+)?$/.test(path) ||
    /^\/mnt\/[^/]+\/(?:Users|Documents and Settings)(?:\/[^/]+)?$/i.test(path) ||
    path
      .split('/')
      .some(
        (part) =>
          part.toLowerCase() === 'appdata' ||
          CREDENTIAL_CHILDREN.includes(part) ||
          /^(?:\.env(?:\..*)?|credentials.*|id_.*)$/i.test(part),
      )
  );
}

/** Inspect the proposed mount's children, never broaden to find an install. */
function safeToolTree(path: string, home: string): boolean {
  try {
    if (sensitive(path, home)) return false;
    const children = readdirSync(path, { withFileTypes: true });
    if (children.length > 4096) return false;
    let remaining = 4096 - children.length;
    return children.every((child) => {
      if (child.isSocket()) return false;
      if (['home', 'Users', 'Documents and Settings', 'AppData'].includes(child.name)) return false;
      if (sensitive(join(path, child.name), home)) return false;
      // A sibling can itself be somebody's home without being named "home".
      // Inspect that immediate child for credential/home markers as well.
      if (
        child.isDirectory() ||
        (child.isSymbolicLink() && statSync(join(path, child.name)).isDirectory())
      ) {
        const contents = readdirSync(join(path, child.name), { withFileTypes: true });
        remaining -= contents.length;
        if (remaining < 0) return false;
        if (
          contents.some(
            (entry) =>
              entry.isSocket() ||
              ['home', 'Users', 'Documents and Settings', 'AppData'].includes(entry.name) ||
              sensitive(join(path, child.name, entry.name), home),
          )
        )
          return false;
      }
      return !child.isSymbolicLink() || !sensitive(realpathSync(join(path, child.name)), home);
    });
  } catch {
    return false;
  }
}

// Windows interop is unnecessary. Only these native tool directories on DrvFs
// are needed by tuig's prepared WSL toolchain; their prefix is inspected too.
function nativeToolDirectory(path: string): boolean {
  return ['node', 'rg', 'bwrap', 'bun', 'gitleaks'].some((name) => {
    let fd: number | undefined;
    try {
      const file = join(path, name);
      if (!statSync(file).isFile()) return false;
      fd = openSync(file, 'r');
      const magic = Buffer.alloc(4);
      return readSync(fd, magic, 0, 4, 0) === 4 && magic.equals(Buffer.from([127, 69, 76, 70]));
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}

/**
 * Locations to hide and the exceptions tools need. The real home is hidden so
 * ~/.ssh, ~/.aws and ~/.config cannot be read; WSL's Windows drives under /mnt
 * and removable media are hidden for the same reason.
 */
export function sandboxSpec(options: {
  cwd: string;
  writable: string[];
  realHome?: string;
  extraReadOnly?: string[];
  /** Trusted setup seed only: mandatory validated directory, never writable. */
  setupSeed?: string;
  path?: string;
  runtimeExecutable?: string;
  /** Additional host-owned mount restrictions; never replaces kernel roots. */
  extraMountRoots?: string[];
}): SandboxSpec {
  const home = canonical(options.realHome ?? homedir());
  const hidden = [
    home,
    ...(process.platform === 'linux'
      ? ['/mnt', '/media', '/root', '/run', '/var/run', '/var/tmp']
      : ['/Volumes']),
  ]
    .map(canonical)
    .filter((path, index, all) => path !== '/' && all.indexOf(path) === index);
  const writable = options.writable.map(canonical);
  const mountRoots = hostMountRoots();
  for (const root of options.extraMountRoots ?? []) mountRoots?.add(canonical(root));
  const mountRoot = (path: string): boolean => {
    if (mountRoots === null || mountRoots.has(path)) return true;
    if (process.platform !== 'darwin') return false;
    try {
      return statSync(path).dev !== statSync(dirname(path)).dev;
    } catch {
      return true;
    }
  };
  const runtime = canonical(options.runtimeExecutable ?? process.execPath);
  // Node needs its adjacent lib/share resources (not merely bin).
  const runtimeBin = dirname(runtime);
  const runtimePrefix = runtimeBin.endsWith('/bin') ? dirname(runtimeBin) : runtimeBin;
  const tools: string[] = [];
  let ignoredPathEntries = 0;
  const expose = (supplied: string, fromPath: boolean, runtimeInstall = false): void => {
    if (!isAbsolute(supplied)) return;
    const entry = canonical(supplied);
    if (!hidden.some((root) => inside(root, entry))) return;
    if (writable.some((path) => inside(path, entry))) return;
    if (
      hidden.includes(entry) ||
      mountRoot(entry) ||
      sensitive(entry, home) ||
      (inside('/mnt', entry) && !runtimeInstall && !nativeToolDirectory(entry)) ||
      !safeToolTree(entry, home)
    ) {
      if (fromPath) ignoredPathEntries++;
      return;
    }
    if (!tools.includes(entry)) tools.push(entry);
  };
  if (basename(runtimeBin) === 'bin') expose(runtimePrefix, false, true);
  else if (
    hidden.some((root) => inside(root, runtime)) &&
    !mountRoot(runtimeBin) &&
    safeToolTree(runtimeBin, home) &&
    !sensitive(runtime, home)
  )
    tools.push(runtime);
  for (const entry of (options.path ?? process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const exact = canonical(entry);
    if (!hidden.some((root) => inside(root, exact))) continue;
    if (writable.some((path) => inside(path, exact))) continue;
    try {
      if (!statSync(exact).isDirectory()) {
        ignoredPathEntries++;
        continue;
      }
    } catch {
      ignoredPathEntries++;
      continue;
    }
    const prefix = dirname(exact);
    // Preserve native install resources without widening to an XDG base or
    // Windows profile. Interop directories never qualify as native installs.
    const nativeMount = !inside('/mnt', exact) || nativeToolDirectory(exact);
    if (
      basename(exact) === 'bin' &&
      nativeMount &&
      !mountRoot(prefix) &&
      !sensitive(prefix, home) &&
      safeToolTree(prefix, home)
    )
      expose(prefix, true, inside('/mnt', exact));
    else expose(exact, true);
  }
  for (const entry of options.extraReadOnly ?? []) expose(entry, false);
  if (options.setupSeed !== undefined) {
    const supplied = options.setupSeed;
    const seed = realpathSync(supplied);
    if (
      !isAbsolute(supplied) ||
      !statSync(seed).isDirectory() ||
      hidden.includes(seed) ||
      ['/tmp', '/dev', '/proc'].some((root) => seed === canonical(root)) ||
      mountRoot(seed) ||
      !safeToolTree(seed, home) ||
      writable.some((path) => inside(path, seed) || inside(seed, path))
    )
      throw new Error('Unsafe setup cache seed.');
    if (!tools.includes(seed)) tools.push(seed);
  }
  return {
    cwd: canonical(options.cwd),
    writable,
    hidden,
    readOnly: tools,
    confineHardLinks: true,
    ignoredPathEntries,
  };
}

export function sandboxArgv(sandbox: Sandbox, spec: SandboxSpec, argv: string[]): string[] {
  return sandbox.kind === 'bwrap'
    ? bwrapArgv(sandbox.executable, spec, argv)
    : seatbeltArgv(sandbox.executable, spec, argv);
}

let cached: { key: string; value: Sandbox | null } | undefined;

/** A stable, path-free-of-personal-data diagnostic for the fixed host helper. */
export function sandboxPrerequisiteError(
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'linux') return null;
  try {
    accessSync('/bin/sleep', constants.X_OK);
    return null;
  } catch {
    return 'Sandbox supervisor requires executable /bin/sleep.';
  }
}

/**
 * Find a sandbox that actually works here: present and able to run a probe
 * with network and filesystem restrictions. Missing or broken means null, so
 * callers fail closed.
 */
export function detectSandbox(
  platform: NodeJS.Platform = process.platform,
  path = process.env.PATH ?? '',
): Sandbox | null {
  const key = platform + '\0' + path;
  if (cached?.key === key) return cached.value;
  let value: Sandbox | null = null;
  const executable =
    platform === 'linux'
      ? which('bwrap', path)
      : platform === 'darwin'
        ? existsSync('/usr/bin/sandbox-exec')
          ? '/usr/bin/sandbox-exec'
          : null
        : null;
  if (executable) {
    if (sandboxPrerequisiteError(platform)) {
      cached = { key, value: null };
      return null;
    }
    const sandbox: Sandbox = { kind: platform === 'linux' ? 'bwrap' : 'seatbelt', executable };
    const scratch = canonical(mkdtempSync(join(tmpdir(), 'tuig-sandbox-probe-')));
    try {
      const argv = sandboxArgv(sandbox, sandboxSpec({ cwd: scratch, writable: [scratch] }), [
        '/bin/sh',
        '-c',
        'echo ok > probe',
      ]);
      const result = spawnSync(argv[0]!, argv.slice(1), {
        cwd: scratch,
        env: sandboxEnvironment({ PATH: path }),
        encoding: 'utf8',
        timeout: 10000,
      });
      if (result.status === 0 && existsSync(join(scratch, 'probe'))) value = sandbox;
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  cached = { key, value };
  return value;
}
