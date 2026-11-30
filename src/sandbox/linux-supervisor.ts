import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, readFileSync } from 'node:fs';
import type { Stream } from 'node:stream';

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
init=
initbirth=
alive() {
  [ -n "$child" ] || return 1
  [ -z "$birth" ] && { kill -0 "$child" 2>/dev/null; return $?; }
  # comm may contain newlines controlled by the tool. The final line always
  # contains the real closing parenthesis followed by the stat fields.
  record=
  while IFS= read -r line; do record=$line; done < /proc/"$child"/stat 2>/dev/null || return 1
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
  # Kill namespace init before the monitor: Linux then kills every member,
  # including setsid descendants, without relying on a PDEATHSIG chain.
  if [ -n "$init" ]; then
    saved=$child savedbirth=$birth
    child=$init birth=$initbirth
    ! alive || kill -KILL "$child" 2>/dev/null
    child=$saved birth=$savedbirth
  fi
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
  if [ "$3" = info ]; then
    while IFS= read -r line; do
      case "$line" in
        *'"child-pid": '*)
          [ -z "$init" ] || continue
          candidate=\${line#*'"child-pid": '}
          candidate=\${candidate%%,*}
          case "$candidate" in ''|*[!0-9]*) exit 125;; esac
          [ "$candidate" -gt 1 ] || exit 125
          record=
          while IFS= read -r line; do record=$line; done < /proc/"$candidate"/stat 2>/dev/null || continue
          record=\${record##*) }
          set -f
          set -- $record
          [ "$#" -ge 20 ] || exit 125
          [ "$2" = "$child" ] && alive || exit 125
          shift 19
          initbirth=$1
          init=$candidate
          ;;
      esac
    done
    # bwrap finishes its info JSON before releasing the tool. Closing early
    # can SIGPIPE the monitor while it is still writing namespace fields.
    exec 0</dev/null
  fi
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
  cleanup
) &
watcher=$!
if [ "$mode" = exec ]; then
  wait "$child"
  status=$?
  child=
else
  while alive; do /bin/sleep 0.1 || break; done
  cleanup
  status=0
fi
cleanup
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
export function startSandboxSupervisor(pid: number, info?: Stream | null): ChildProcess {
  accessSync('/bin/sleep', constants.X_OK);
  let birth = '0';
  try {
    const record = readFileSync('/proc/' + pid + '/stat', 'utf8');
    birth = record.slice(record.lastIndexOf(') ') + 2).split(' ')[19] ?? '';
  } catch (error) {
    // The monitor may already have exited. Still drain its inherited info pipe
    // and terminate namespace init; never signal an unidentified monitor PID.
    if (!info) throw error;
  }
  if (!birth || !/^\d+$/.test(birth)) throw new Error('Cannot identify sandbox process lifetime.');
  const watcher = spawn(
    '/bin/sh',
    [
      '-c',
      SUPERVISOR,
      'tuig-sandbox-supervisor',
      'watch',
      String(process.pid),
      String(pid),
      birth,
      info ? 'info' : '',
    ],
    {
      env: { PATH: '/usr/bin:/bin' },
      // Survive even a SIGKILL of the harness's entire process group; the
      // runner signals this watchdog explicitly during normal cancellation.
      detached: true,
      stdio: [info ?? 'ignore', 'ignore', 'ignore'],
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
