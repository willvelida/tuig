import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { SandboxSpec } from './index.js';

/**
 * Bubblewrap invocation: the system read-only, the user's home and other
 * personal mounts hidden, only the worktree and the tool's temporary home
 * writable, and every namespace (network, PID, IPC, UTS) unshared.
 */
export function bwrapArgv(bwrap: string, spec: SandboxSpec, argv: string[]): string[] {
  const args = [
    bwrap,
    '--die-with-parent',
    '--new-session',
    '--unshare-all',
    // The command itself is namespace init. Killing it tears down every
    // descendant, including sessions created with setsid, without a surviving
    // intermediate bwrap reaper keeping the namespace alive.
    '--as-pid-1',
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  ];
  // A read-only socket still permits connections. Remove host runtime/IPC
  // trees, including /var/run (normally a symlink to /run), and shared temp.
  // Hide personal data: the real home and mounted drives (WSL exposes Windows under /mnt).
  for (const hidden of new Set(
    [...spec.hidden, '/run', '/var/run', '/var/tmp']
      .filter(existsSync)
      .map((path) => realpathSync(path)),
  ))
    args.push('--tmpfs', hidden);
  // Re-expose what tools need, after hiding, so these mounts sit on top.
  for (const path of spec.readOnly) if (existsSync(path)) args.push('--ro-bind', path, path);
  for (const path of spec.writable) args.push('--bind', path, path);
  // After the writable binds, so these sit on top: written, renamed or unlinked, they fail.
  for (const path of spec.readOnlyFiles ?? []) args.push('--ro-bind', path, path);
  // Read-only host sockets still accept connections. Cover bound filesystem
  // endpoints outside the default IPC trees, including administrator installs.
  const table = process.platform === 'linux' ? readFileSync('/proc/net/unix', 'utf8') : '';
  if (table.length > 4 * 1024 * 1024) throw new Error('Host socket table exceeds limit.');
  const inside = (root: string, path: string): boolean =>
    path === root || path.startsWith(root.endsWith('/') ? root : root + '/');
  const masks = [...spec.hidden, '/run', '/var/run', '/var/tmp', '/tmp', '/dev', '/proc'];
  const sockets = new Set<string>();
  for (const line of table.split('\n').slice(1)) {
    const path = line.match(/^(?:\S+\s+){7}(\/.*)$/)?.[1];
    if (!path || !existsSync(path)) continue;
    const socket = realpathSync(path);
    if (!statSync(socket).isSocket()) continue;
    if (
      masks.some((root) => inside(root, socket)) &&
      ![...spec.readOnly, ...spec.writable].some((root) => inside(root, socket))
    )
      continue;
    sockets.add(socket);
  }
  for (const socket of sockets) args.push('--ro-bind', '/dev/null', socket);
  args.push('--chdir', spec.cwd, '--', ...argv);
  return args;
}
