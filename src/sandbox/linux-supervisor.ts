// Fixed program only: executable paths and tool arguments stay positional argv.
// /bin/sh also works in a Bun binary without an unpacked JavaScript helper.
const SUPERVISOR = `
parent=$1
shift
child=
watcher=
cleanup() {
  trap '' TERM INT HUP
  [ -z "$child" ] || kill -KILL "$child" 2>/dev/null
  [ -z "$child" ] || wait "$child" 2>/dev/null
  child=
  [ -z "$watcher" ] || kill -KILL "$watcher" 2>/dev/null
  [ -z "$watcher" ] || wait "$watcher" 2>/dev/null
  watcher=
}
trap cleanup EXIT
trap 'cleanup; exit 143' TERM INT HUP
"$@" &
child=$!
owner=$$
(
  trap - EXIT TERM INT HUP
  while kill -0 "$parent" 2>/dev/null && kill -0 "$owner" 2>/dev/null; do
    /bin/sleep 0.1
  done
  kill -KILL "$child" 2>/dev/null
) &
watcher=$!
wait "$child"
status=$?
child=
exit "$status"
`;

/** Keep a host supervisor in the harness's group and kill bwrap by direct PID. */
export function supervisedBwrapArgv(argv: string[]): string[] {
  return ['/bin/sh', '-c', SUPERVISOR, 'tuig-sandbox-supervisor', String(process.pid), ...argv];
}
