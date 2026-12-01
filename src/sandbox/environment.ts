import { statSync } from 'node:fs';

// These address host IPC, never a tool dependency. Explicit passEnv cannot
// override the boundary. Abstract Unix sockets are isolated by the net namespace.
const IPC_NAME =
  /^(?:SSH_AUTH_SOCK|SSH_AGENT_PID|DBUS_.*|XDG_RUNTIME_DIR|WAYLAND_.*|DISPLAY|XAUTHORITY|PULSE_.*|PIPEWIRE_.*|DOCKER_.*|CONTAINER_HOST|GPG_AGENT_INFO|GPG_TTY)$/i;

export function sandboxEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name, value]) => {
      if (value === undefined || IPC_NAME.test(name)) return false;
      if (/(?:unix:|\/run\/|\/var\/run\/|\/mnt\/wslg|\/tmp\/\.X11-unix)/i.test(value)) return false;
      try {
        if (statSync(value).isSocket()) return false;
      } catch {
        /* Most environment values are not filesystem paths. */
      }
      return true;
    }),
  );
}
