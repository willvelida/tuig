import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';

// Fixed program only: executable paths and tool arguments stay positional argv.
// /bin/sh also works in a Bun binary without an unpacked JavaScript helper.
const SUPERVISOR = `
[ -x /bin/sleep ] || { echo 'Sandbox supervisor requires executable /bin/sleep.' >&2; exit 125; }
mode=$1
parent=$2
shift 2
child=
watcher=
birth=
alive() {
  [ -n "$child" ] || return 1
  [ -z "$birth" ] && { kill -0 "$child" 2>/dev/null; return $?; }
  read -r record < /proc/"$child"/stat 2>/dev/null || return 1
  record=\${record##*) }
  set -f
  set -- $record
  [ "$#" -ge 20 ] || return 1
  # A namespace init may not reap this orphan promptly. Zombies are exited,
  # even while their PID and start time still appear in procfs.
  [ "$1" != Z ] && [ "$1" != X ] || return 1
  shift 19
  [ "$1" = "$birth" ]
}
cleanup() {
  trap '' TERM INT HUP
  ! alive || kill -KILL "$child" 2>/dev/null
  [ -z "$child" ] || wait "$child" 2>/dev/null
  child=
  [ -z "$watcher" ] || kill -KILL "$watcher" 2>/dev/null
  [ -z "$watcher" ] || wait "$watcher" 2>/dev/null
  watcher=
}
trap cleanup EXIT
trap 'cleanup; exit 143' TERM INT HUP
if [ "$mode" = exec ]; then
  "$@" &
  child=$!
else
  child=$1
  birth=$2
fi
owner=$$
(
  trap - EXIT TERM INT HUP
  while :; do
    actual=
    while read -r key value rest; do
      [ "$key" != 'PPid:' ] || actual=$value
    done < /proc/"$owner"/status 2>/dev/null
    [ "$actual" = "$parent" ] || break
    /bin/sleep 0.1 || break
  done
  ! alive || kill -KILL "$child" 2>/dev/null
) &
watcher=$!
if [ "$mode" = exec ]; then
  wait "$child"
  status=$?
else
  while alive; do /bin/sleep 0.1 || break; done
  cleanup
  status=0
fi
child=
exit "$status"
`;

/** Test-only exec-mode helper. Production uses startSandboxSupervisor's sibling watchdog. */
export function supervisedBwrapArgv(argv: string[]): string[] {
  return [
    '/usr/bin/env',
    '-i',
    'PATH=/usr/bin:/bin',
    '/bin/sh',
    '-c',
    SUPERVISOR,
    'tuig-sandbox-supervisor',
    'exec',
    String(process.pid),
    ...argv,
  ];
}

/** A sibling watchdog keeps tool environment values out of the host shell
 * and out of argv/files. The runner signals it alongside the tool's group. */
export function startSandboxSupervisor(pid: number): ChildProcess {
  accessSync('/bin/sleep', constants.X_OK);
  const record = readFileSync('/proc/' + pid + '/stat', 'utf8');
  const birth = record.slice(record.lastIndexOf(') ') + 2).split(' ')[19];
  if (!birth || !/^\d+$/.test(birth)) throw new Error('Cannot identify sandbox process lifetime.');
  const watcher = spawn(
    '/bin/sh',
    ['-c', SUPERVISOR, 'tuig-sandbox-supervisor', 'watch', String(process.pid), String(pid), birth],
    {
      env: { PATH: '/usr/bin:/bin' },
      // Survive even a SIGKILL of the harness's entire process group; the
      // runner signals this watchdog explicitly during normal cancellation.
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  watcher.on('error', () => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  });
  return watcher;
}
