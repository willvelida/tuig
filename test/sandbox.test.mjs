import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectSandbox, sandboxArgv, sandboxSpec } from '../dist/sandbox/index.js';
import { bwrapArgv } from '../dist/sandbox/linux-bwrap.js';
import { seatbeltProfile } from '../dist/sandbox/macos-seatbelt.js';
import { supervisedBwrapArgv } from '../dist/sandbox/linux-supervisor.js';
import { runProcess } from '../dist/runner/tools/run.js';
import { executeSetup, loadSetup } from '../dist/engine/setup.js';
import { executeCheck } from '../dist/checks/execute.js';
import { executeTool } from '../dist/runner/tools/index.js';
import { initialize } from '../dist/engine/init.js';
import { trustRepository } from '../dist/engine/trust.js';
import { createRecord, readRun } from '../dist/engine/record.js';
import { validateConfig } from '../dist/engine/repository-state.js';
import { runCommand } from '../dist/cli/commands/run.js';
import { doctor } from '../dist/cli/commands/doctor.js';

const sandbox = detectSandbox();
// CI must exercise the real sandbox; locally the acceptance tests skip when none works.
const requireSandbox = process.env.TUIG_REQUIRE_SANDBOX === '1';
const skip = !sandbox && !requireSandbox;
const usage = { input: 1, cached: 0, output: 1, reasoning: 0, cost: 0 };

test(
  'runner never signals a reaped bwrap monitor PID',
  { skip: process.platform !== 'linux', timeout: 15000 },
  async (t) => {
    const { root, worktree } = dirs(t);
    const monitor = join(root, 'monitor');
    writeFileSync(monitor, '#!/bin/sh\necho $$\n/bin/sleep 0.2\n');
    chmodSync(monitor, 0o755);
    const originalKill = process.kill;
    const reaped = [];
    process.kill = function (pid, signal) {
      if (pid > 0 && !existsSync('/proc/' + pid)) reaped.push(pid);
      return originalKill.call(process, pid, signal);
    };
    try {
      const result = await runProcess(worktree, ['/bin/true'], '.', 5000, {
        sandbox: { kind: 'bwrap', executable: monitor },
      });
      assert.equal(result.status, 'ok', result.output);
      const pid = Number(result.stdout.trim());
      assert.ok(pid > 0);
      assert.ok(!reaped.includes(pid), 'runner signalled a reaped monitor PID');
    } finally {
      process.kill = originalKill;
    }
  },
);

test(
  'documented var tmp seed is read-only during trusted setup and hidden from tools and checks',
  { skip: skip || process.platform !== 'linux', timeout: 30000 },
  async (t) => {
    const { worktree } = dirs(t);
    const seed = mkdtempSync('/var/tmp/tuig-offline-npm-cache-');
    t.after(() => rmSync(seed, { recursive: true, force: true }));
    writeFileSync(join(seed, 'canary'), 'public offline cache');
    const previousSeed = process.env.TUIG_NPM_CACHE_SEED;
    const previousCache = process.env.npm_config_cache;
    process.env.TUIG_NPM_CACHE_SEED = seed;
    process.env.npm_config_cache = '.tuig/temp/offline-npm-cache';
    t.after(() => {
      for (const [name, value] of [
        ['TUIG_NPM_CACHE_SEED', previousSeed],
        ['npm_config_cache', previousCache],
      ]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const store = createRecord(worktree, 'seed-regression');
    const options = { sandbox, passEnv: ['TUIG_NPM_CACHE_SEED', 'npm_config_cache'] };
    const copy = loadSetup(realpathSync(new URL('..', import.meta.url)))[0];
    assert.equal(copy.name, 'copy offline cache');
    const readonly = {
      name: 'seed read-only',
      timeoutSec: 10,
      argv: [
        process.execPath,
        '-e',
        'try { require("fs").writeFileSync(process.env.TUIG_NPM_CACHE_SEED+"/written","bad"); process.exit(9); } catch {}',
      ],
    };
    const setup = await executeSetup(worktree, [copy, readonly], store, options);
    assert.equal(setup.status, 'pass', JSON.stringify(setup));
    assert.equal(
      readFileSync(join(worktree, '.tuig/temp/offline-npm-cache/canary'), 'utf8'),
      'public offline cache',
    );
    const argv = [
      process.execPath,
      '-e',
      'try { require("fs").readFileSync(process.env.TUIG_NPM_CACHE_SEED+"/canary"); process.exit(9); } catch {}',
    ];
    const check = await executeCheck(
      worktree,
      { name: 'seed hidden', argv, kind: 'gate', parser: 'exit-code', timeoutSec: 10 },
      options,
    );
    assert.equal(check.passed, true, JSON.stringify(check));
    const tool = await executeTool(
      { id: 'seed', name: 'run', arguments: { argv, cwd: '.', timeoutMs: 10000 } },
      {
        root: worktree,
        store,
        ...options,
        allowedCommands: [[process.execPath]],
        approve: () => 'allow_once',
      },
    );
    assert.equal(tool.status, 'ok', JSON.stringify(tool));
    for (const unsafe of ['/var/tmp', '/tmp', '/dev', '/proc', homedir(), '/'])
      assert.throws(() => sandboxSpec({ cwd: worktree, writable: [worktree], setupSeed: unsafe }));
    // Without the trusted policy name, setup receives no exception either.
    assert.equal(
      (await executeSetup(worktree, [copy], store, { sandbox, passEnv: [] })).status,
      'fail',
    );
  },
);

test(
  'bound host socket remains denied after an otherwise visible writable bind',
  { skip: skip || process.platform !== 'linux', timeout: 20000 },
  async (t) => {
    const { createServer } = await import('node:net');
    const { worktree } = dirs(t);
    const socketRoot = mkdtempSync('/tmp/tuig-bound-socket-');
    t.after(() => rmSync(socketRoot, { recursive: true, force: true }));
    const socket = join(socketRoot, 'socket');
    const server = createServer((client) => client.end());
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const spec = sandboxSpec({ cwd: worktree, writable: [worktree, socketRoot] });
    const command = sandboxArgv(sandbox, spec, [
      process.execPath,
      '-e',
      'const c=require("net").connect(process.argv[1]); c.on("connect",()=>process.exit(9)); c.on("error",()=>process.exit(0));',
      socket,
    ]);
    assert.ok(
      command.some(
        (arg, i) =>
          arg === '--ro-bind' && command[i + 1] === '/dev/null' && command[i + 2] === socket,
      ),
    );
    const result = spawnSync(command[0], command.slice(1), { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
  },
);

test(
  'watchdog alone kills a monitor without PDEATHSIG while its harness is a zombie',
  { skip: skip || process.platform !== 'linux', timeout: 30000 },
  async (t) => {
    const { root } = dirs(t);
    const harness = join(root, 'watchdog-harness.mjs');
    const marker = join(root, 'ready');
    const zombie = join(root, 'zombie');
    writeFileSync(
      harness,
      `import {spawn} from 'node:child_process'; import {writeFileSync} from 'node:fs'; import {startSandboxSupervisor} from ${JSON.stringify(new URL('../dist/sandbox/linux-supervisor.js', import.meta.url).href)}; const child=spawn('/bin/sleep',['987679'],{stdio:'ignore'}); const watchdog=startSandboxSupervisor(child.pid); setTimeout(()=>writeFileSync(${JSON.stringify(marker)},JSON.stringify([child.pid,watchdog.pid])),200); setInterval(()=>{},1000);`,
    );
    const parentScript = join(root, 'watchdog-parent.py');
    writeFileSync(
      parentScript,
      'import os,sys,time,signal\npid=os.fork()\nif pid==0: os.execv(sys.argv[1],sys.argv[1:3])\ndef reap(*args):\n try: os.kill(pid,signal.SIGKILL)\n except ProcessLookupError: pass\n os.waitpid(pid,0)\n sys.exit(0)\nsignal.signal(signal.SIGTERM,reap)\nwhile not os.path.exists(sys.argv[3]): time.sleep(.02)\nos.kill(pid,signal.SIGKILL)\nwhile ") Z " not in open("/proc/%d/stat"%pid).read(): time.sleep(.02)\nopen(sys.argv[4],"w").write(str(pid))\ntime.sleep(25)\nos.waitpid(pid,0)\n',
    );
    const parent = spawn('python3', [parentScript, process.execPath, harness, marker, zombie], {
      stdio: 'ignore',
    });
    t.after(async () => {
      if (parent.exitCode === null && parent.signalCode === null) {
        const closed = new Promise((resolve) => parent.once('close', resolve));
        parent.kill('SIGTERM');
        await closed;
      }
      spawnSync('pkill', ['-f', '^/bin/sleep 987679$']);
    });
    const deadline = Date.now() + 15000;
    while (!existsSync(zombie) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(existsSync(zombie), 'harness must actually be an unreaped zombie');
    const pids = JSON.parse(readFileSync(marker, 'utf8'));
    const live = (pid) => {
      try {
        return !readFileSync('/proc/' + pid + '/stat', 'utf8').includes(') Z ');
      } catch {
        return false;
      }
    };
    for (let attempt = 0; attempt < 100 && pids.some(live); attempt++)
      await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(
      pids.every((pid) => !live(pid)),
      'watchdog alone must kill monitor and exit',
    );
    assert.ok(
      readFileSync('/proc/' + readFileSync(zombie, 'utf8') + '/stat', 'utf8').includes(') Z '),
    );
  },
);

test(
  'pnpm and fnm PATH entries never expose XDG bases or Trash',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    const entries = [
      '.local/share/pnpm',
      '.local/state/fnm_multishells/session/bin',
      'Library/tools',
    ];
    for (const path of entries) mkdirSync(join(home, path), { recursive: true });
    mkdirSync(join(home, '.local/share/Trash'), { recursive: true });
    for (const entry of entries) {
      const spec = sandboxSpec({
        cwd: worktree,
        writable: [worktree],
        realHome: home,
        path: join(home, entry),
      });
      for (const base of ['.local/share', '.local/state', 'Library'])
        assert.ok(!spec.readOnly.includes(join(home, base)), base + ' must stay hidden');
      assert.ok(
        spec.readOnly.includes(join(home, entry.endsWith('/bin') ? entry.slice(0, -4) : entry)),
      );
    }
  },
);

test(
  'a runtime outside bin exposes only its executable, never its sibling data',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    const install = join(home, 'runtime');
    mkdirSync(install, { recursive: true });
    const runtime = join(install, 'node');
    writeFileSync(runtime, 'runtime');
    writeFileSync(join(install, 'personal-notes'), 'private');
    const spec = sandboxSpec({
      cwd: worktree,
      writable: [worktree],
      realHome: home,
      runtimeExecutable: runtime,
      path: '',
    });
    assert.ok(!spec.readOnly.includes(install));
    assert.ok(spec.readOnly.includes(runtime));
    for (const base of ['.local/share', '.local/state', 'Library', '.aws']) {
      const directory = join(home, base);
      mkdirSync(directory, { recursive: true });
      const executable = join(directory, 'node');
      writeFileSync(executable, 'runtime');
      const refused = sandboxSpec({
        cwd: worktree,
        writable: [worktree],
        realHome: home,
        runtimeExecutable: executable,
        path: '',
      });
      assert.ok(!refused.readOnly.includes(directory), base);
      assert.ok(!refused.readOnly.includes(executable), base);
    }
  },
);

test(
  'real sandbox hides fake-home pnpm/fnm Trash canaries',
  { skip: skip || process.platform !== 'linux' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    for (const entry of [
      '.local/share/pnpm',
      '.local/state/fnm_multishells/session/bin',
      '.local/share/Trash',
      '.local/state/Trash',
    ])
      mkdirSync(join(home, entry), { recursive: true });
    for (const base of ['share', 'state'])
      writeFileSync(join(home, '.local', base, 'Trash/canary'), 'PRIVATE');
    const path = ['.local/share/pnpm', '.local/state/fnm_multishells/session/bin']
      .map((entry) => join(home, entry))
      .join(':');
    const spec = sandboxSpec({ cwd: worktree, writable: [worktree], realHome: home, path });
    for (const base of ['share', 'state']) {
      const argv = sandboxArgv(sandbox, spec, [
        '/bin/cat',
        join(home, '.local', base, 'Trash/canary'),
      ]);
      const result = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' });
      assert.notEqual(result.status, 0, 'host Trash canary was readable');
      assert.ok(!result.stdout.includes('PRIVATE'));
    }
  },
);

test(
  'sandbox strips explicitly permitted host IPC environment and keeps tool-only variables',
  { skip },
  async (t) => {
    const { worktree } = dirs(t);
    const names = [
      'SSH_AUTH_SOCK',
      'DBUS_SESSION_BUS_ADDRESS',
      'XDG_RUNTIME_DIR',
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'DOCKER_HOST',
      'PULSE_SERVER',
      'PIPEWIRE_REMOTE',
    ];
    const old = { ...process.env };
    for (const name of names) process.env[name] = '/run/user/123/socket';
    process.env.TUIG_TOOL_ONLY = 'allowed';
    t.after(() => {
      for (const name of [...names, 'TUIG_TOOL_ONLY']) {
        if (old[name] === undefined) delete process.env[name];
        else process.env[name] = old[name];
      }
    });
    const result = await runProcess(worktree, ['/usr/bin/env'], '.', 10000, {
      sandbox,
      passEnv: [...names, 'TUIG_TOOL_ONLY'],
    });
    assert.equal(result.status, 'ok', result.output);
    for (const name of names) assert.ok(!result.stdout.includes(name + '='), name);
    assert.ok(result.stdout.includes('TUIG_TOOL_ONLY=allowed'));
  },
);

test(
  'the host supervisor has a fixed environment before its shell starts',
  { skip: process.platform !== 'linux' },
  (t) => {
    const { root } = dirs(t);
    const monitor = join(root, 'env-monitor');
    writeFileSync(monitor, '#!/bin/sh\n/usr/bin/env\n', { mode: 0o755 });
    const argv = supervisedBwrapArgv([monitor]);
    const result = spawnSync(argv[0], argv.slice(1), {
      env: {
        ...process.env,
        TUIG_TOOL_ONLY: 'private',
        SSH_AUTH_SOCK: '/run/user/123/bus',
        PATH: '/untrusted',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes('TUIG_TOOL_ONLY='));
    assert.ok(!result.stdout.includes('SSH_AUTH_SOCK='));
    assert.ok(result.stdout.includes('PATH=/usr/bin:/bin'));
  },
);

test(
  'the runner keeps explicitly passed tool values out of its host watchdog environment',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { root, worktree } = dirs(t);
    const monitor = join(root, 'slow-monitor');
    writeFileSync(monitor, '#!/bin/sh\nexec /bin/sleep 1\n', { mode: 0o755 });
    const old = process.env.TUIG_TOOL_ONLY;
    process.env.TUIG_TOOL_ONLY = 'allowed';
    t.after(() => {
      if (old === undefined) delete process.env.TUIG_TOOL_ONLY;
      else process.env.TUIG_TOOL_ONLY = old;
    });
    const running = runProcess(worktree, ['/bin/true'], '.', 10000, {
      sandbox: { kind: 'bwrap', executable: monitor },
      passEnv: ['TUIG_TOOL_ONLY'],
    });
    let environment;
    for (let attempt = 0; attempt < 30 && environment === undefined; attempt++) {
      const children = readFileSync('/proc/self/task/' + process.pid + '/children', 'utf8')
        .trim()
        .split(/\s+/);
      for (const pid of children) {
        try {
          const command = readFileSync('/proc/' + pid + '/cmdline', 'utf8');
          if (command.includes('tuig-sandbox-supervisor'))
            environment = readFileSync('/proc/' + pid + '/environ', 'utf8');
        } catch {}
      }
      if (environment === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const result = await running;
    assert.equal(result.status, 'ok', result.output);
    assert.ok(environment !== undefined, 'host watchdog must actually run');
    assert.ok(!environment.includes('TUIG_TOOL_ONLY='));
    assert.ok(environment.includes('PATH=/usr/bin:/bin'));
  },
);

test(
  'detection fails closed without supervisor sleep rather than spinning',
  { skip: skip || process.platform !== 'linux', timeout: 30000 },
  (t) => {
    const { root } = dirs(t);
    const script = join(root, 'no-sleep.mjs');
    writeFileSync(
      script,
      `import assert from 'node:assert/strict'; import { detectSandbox } from ${JSON.stringify(new URL('../dist/sandbox/index.js', import.meta.url).href)}; assert.equal(detectSandbox(), null, 'missing sleep must disable sandbox detection');`,
    );
    const result = spawnSync(
      sandbox.executable,
      [
        '--unshare-all',
        '--ro-bind',
        '/',
        '/',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--ro-bind',
        root,
        root,
        '--ro-bind',
        realpathSync(new URL('..', import.meta.url)),
        realpathSync(new URL('..', import.meta.url)),
        '--ro-bind',
        '/dev/null',
        '/bin/sleep',
        '--',
        process.execPath,
        script,
      ],
      { encoding: 'utf8', timeout: 20000 },
    );
    assert.equal(result.status, 0, result.stderr);
  },
);

test(
  'sandbox hides runtime IPC trees and cannot connect to fake or real session sockets',
  { skip: skip || process.platform !== 'linux', timeout: 30000 },
  async (t) => {
    const { createServer } = await import('node:net');
    const { worktree } = dirs(t);
    // AF_UNIX paths must fit sun_path even in deeply nested self-host worktrees.
    const ipcRoot = mkdtempSync('/tmp/tuig-ipc-');
    t.after(() => rmSync(ipcRoot, { recursive: true, force: true }));
    const runtime = join(ipcRoot, 'run/user/123');
    mkdirSync(runtime, { recursive: true });
    const socket = join(runtime, 'bus');
    const server = createServer((client) => client.end());
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const spec = sandboxSpec({ cwd: worktree, writable: [worktree] });
    // Mount the fake runtime at its real location in the otherwise host-readable
    // filesystem, then ask bwrap's fixed IPC overlays to hide it at /run/user.
    const raw = bwrapArgv(sandbox.executable, spec, [
      process.execPath,
      '-e',
      'const c=require("net").connect(process.argv[1]); c.on("connect",()=>process.exit(9)); c.on("error",()=>process.exit(0));',
      '/run/user/123/bus',
    ]);
    raw.splice(raw.indexOf('--tmpfs'), 0, '--ro-bind', join(ipcRoot, 'run'), '/run');
    const argv = supervisedBwrapArgv(raw);
    const result = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    const real = '/run/user/' + process.getuid() + '/bus';
    if (existsSync(real)) {
      const command = sandboxArgv(sandbox, spec, [
        process.execPath,
        '-e',
        'const c=require("net").connect(process.argv[1]); c.on("connect",()=>process.exit(9)); c.on("error",()=>process.exit(0));',
        real,
      ]);
      const probe = spawnSync(command[0], command.slice(1), { encoding: 'utf8', timeout: 10000 });
      assert.equal(probe.status, 0, probe.stderr);
    }
  },
);

test(
  'zombie harness loses its sandbox and escaped descendants before being reaped',
  { skip: skip || process.platform !== 'linux', timeout: 30000 },
  async (t) => {
    const { root, worktree } = dirs(t);
    const harness = join(root, 'zombie-harness.mjs');
    const marker = join(worktree, 'ready');
    writeFileSync(
      harness,
      `import { runProcess } from ${JSON.stringify(new URL('../dist/runner/tools/run.js', import.meta.url).href)}; import { detectSandbox } from ${JSON.stringify(new URL('../dist/sandbox/index.js', import.meta.url).href)}; await runProcess(${JSON.stringify(worktree)}, ['/bin/sh','-c','setsid sleep 987677 & echo ready > ready; wait'], '.', 60000, { sandbox: detectSandbox() });`,
    );
    const parentScript = join(root, 'parent.py');
    const zombie = join(root, 'zombie');
    writeFileSync(
      parentScript,
      'import os,sys,time,signal\npid=os.fork()\nif pid==0: os.execv(sys.argv[1],sys.argv[1:3])\ndef reap(*args):\n try: os.kill(pid,signal.SIGKILL)\n except ProcessLookupError: pass\n os.waitpid(pid,0)\n sys.exit(0)\nsignal.signal(signal.SIGTERM,reap)\nwhile not os.path.exists(sys.argv[3]): time.sleep(.02)\nos.kill(pid,signal.SIGKILL)\nwhile ") Z " not in open("/proc/%d/stat"%pid).read(): time.sleep(.02)\nopen(sys.argv[4],"w").write(str(pid))\ntime.sleep(25)\nos.waitpid(pid,0)\n',
    );
    const parent = spawn('python3', [parentScript, process.execPath, harness, marker, zombie], {
      stdio: 'ignore',
    });
    t.after(async () => {
      if (parent.exitCode === null && parent.signalCode === null) {
        const closed = new Promise((resolve) => parent.once('close', resolve));
        parent.kill('SIGTERM');
        await closed;
      }
      spawnSync('pkill', ['-f', '^sleep 987677$']);
    });
    const deadline = Date.now() + 20000;
    while (!existsSync(zombie) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(existsSync(zombie), 'harness must actually become an unreaped zombie');
    let live = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      live = spawnSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter((line) => line.includes('sleep 987677') && !line.trim().startsWith('Z'));
      if (!live.length) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.deepEqual(live, [], 'sandbox survived an unreaped zombie harness');
  },
);

test(
  'visible-check PATH exceptions cannot reopen a host temporary socket',
  { skip: skip || process.platform !== 'linux', timeout: 30000 },
  async (t) => {
    const { createServer } = await import('node:net');
    const { worktree } = dirs(t);
    const prefix = mkdtempSync('/var/tmp/tuig-ipc-path-');
    const bin = join(prefix, 'bin');
    mkdirSync(bin);
    const socket = join(bin, 'bus');
    const server = createServer((client) => client.end());
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    t.after(async () => {
      await new Promise((resolve) => server.close(resolve));
      rmSync(prefix, { recursive: true, force: true });
    });
    const old = process.env.PATH;
    process.env.PATH = old + ':' + bin;
    t.after(() => {
      process.env.PATH = old;
    });
    const result = await runProcess(
      worktree,
      [
        process.execPath,
        '-e',
        'const c=require("net").connect(process.argv[1]);c.on("connect",()=>process.exit(9));c.on("error",()=>process.exit(0));',
        socket,
      ],
      '.',
      10000,
      { sandbox, checkTempIsolation: true },
    );
    assert.equal(
      result.exitCode,
      0,
      'visible check reopened a host socket through PATH: ' + result.output,
    );
  },
);

function dirs(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-sbx-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = join(root, 'worktree');
  const outside = join(root, 'outside');
  mkdirSync(worktree);
  mkdirSync(outside);
  return { root, worktree, outside };
}

test('bwrap invocation unshares every namespace, hides home and binds only the worktree read-write', () => {
  const spec = {
    cwd: '/w',
    writable: ['/w', '/tmp/tuig-home-x'],
    hidden: ['/home/u', '/mnt'],
    readOnly: ['/mnt/c/tools/node'],
  };
  const argv = bwrapArgv('/usr/bin/bwrap', { ...spec, hidden: spec.hidden.filter(() => true) }, [
    'python',
    '-m',
    'pytest',
  ]);
  const text = argv.join(' ');
  for (const flag of [
    '--die-with-parent',
    '--new-session',
    '--unshare-all',
    '--ro-bind / /',
    '--tmpfs /tmp',
    '--proc /proc',
    '--dev /dev',
    '--chdir /w',
  ])
    assert.ok(text.includes(flag), flag);
  assert.ok(!text.includes('--share-net'), 'network must stay unshared');
  // Writable binds come after every hide so they sit on top.
  const lastHide = Math.max(...argv.map((arg, i) => (arg === '--tmpfs' ? i : -1)));
  assert.ok(argv.indexOf('--bind') > lastHide);
  assert.deepEqual(argv.slice(argv.indexOf('--') + 1), ['python', '-m', 'pytest']);
});

test('seatbelt profile denies network, signals outside the sandbox, writes outside and reads of hidden paths', () => {
  const profile = seatbeltProfile({
    cwd: '/w',
    writable: ['/w', '/private/tmp/h'],
    hidden: ['/Users/u'],
    readOnly: ['/Users/u/.nvm/versions/node/v24'],
  });
  for (const rule of [
    '(deny network*)',
    '(deny signal)',
    '(allow signal (target same-sandbox))',
    '(deny file-write*)',
    '(deny file-read* (subpath "/Users/u"))',
  ])
    assert.ok(profile.includes(rule), rule);
  assert.match(profile, /\(allow file-write\* \(subpath "\/w"\) \(subpath "\/private\/tmp\/h"\)/);
  assert.match(profile, /\(allow file-read\* \(subpath "\/Users\/u\/\.nvm\/versions\/node\/v24"\)/);
  // Later rules win in SBPL: the write allow-list must follow the blanket write deny.
  assert.ok(profile.indexOf('(deny file-write*)') < profile.indexOf('(allow file-write*'));
  // Paths are quoted so a crafted directory name cannot end the string.
  assert.match(
    seatbeltProfile({ cwd: '/w"x', writable: ['/w"x'], hidden: [], readOnly: [] }),
    /\(subpath "\/w\\"x"\)/,
  );
});

test(
  'tool installs under hidden roots stay readable, but never a home-like directory',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root } = dirs(t);
    const fakeHome = join(root, 'home');
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
    mkdirSync(join(fakeHome, 'tools', 'node', 'bin'), { recursive: true });
    mkdirSync(join(fakeHome, 'bin'));
    const old = process.env.PATH;
    process.env.PATH = [join(fakeHome, 'tools', 'node', 'bin'), join(fakeHome, 'bin'), old].join(
      process.platform === 'win32' ? ';' : ':',
    );
    t.after(() => (process.env.PATH = old));
    const worktree = join(root, 'worktree');
    const spec = sandboxSpec({ cwd: worktree, writable: [worktree], realHome: fakeHome });
    assert.ok(spec.hidden.includes(realpathSync(fakeHome)));
    assert.ok(spec.readOnly.includes(realpathSync(join(fakeHome, 'tools', 'node'))));
    assert.equal(
      spec.readOnly.includes(realpathSync(fakeHome)),
      false,
      'a PATH entry of ~/bin must not re-expose ~',
    );
  },
);

test('fail closed: without a working sandbox auto-edit and auto refuse to run, and doctor degrades', async (t) => {
  for (const mode of ['auto-edit', 'auto']) {
    const f = repo(t, [], mode);
    const r = await runCommand({ cwd: f.repo, platform: 'linux', instruction: 'x', sandbox: null });
    assert.equal(r.status, 'error', mode);
    assert.equal(r.error.code, 'TUIG_E_SANDBOX', mode);
    assert.equal(existsSync(join(f.repo, '.tuig/temp/worktrees')), false, mode);
  }
  // A missing sandbox binary is reported by doctor's functional check.
  const report = doctor({
    cwd: tmpdir(),
    platform: 'linux',
    probe: (tool) => ({ ok: tool !== 'bwrap', detail: 't' }),
  });
  const check = report.data.checks.find((c) => c.name === 'sandbox');
  assert.equal(check.ok, false);
  assert.match(check.fix, /refuse to run without it/);
  assert.equal(detectSandbox('linux', '/nonexistent-path'), null);
  // The sandbox cannot be switched off for autonomous modes.
  const base = { schema_version: 1, models: { allowedEndpoints: [] } };
  assert.ok(validateConfig({ ...base, mode: 'auto', sandbox: 'off' }).length > 0);
  assert.ok(validateConfig({ ...base, mode: 'auto-edit', sandbox: 'off' }).length > 0);
  assert.equal(validateConfig({ ...base, mode: 'ask', sandbox: 'off' }).length, 0);
  assert.ok(validateConfig({ ...base, mode: 'ask', sandbox: 'disabled' }).length > 0);
});

test('a working sandbox is detected where CI requires one', { skip: !requireSandbox }, () => {
  assert.ok(sandbox, 'TUIG_REQUIRE_SANDBOX=1 but no working sandbox was detected');
  assert.equal(sandbox.kind, process.platform === 'darwin' ? 'seatbelt' : 'bwrap');
});

const run = (worktree, argv, extra = {}) =>
  runProcess(worktree, argv, '.', 10000, { sandbox, graceMs: 300, ...extra });

test(
  'under the sandbox, writing outside the worktree fails; the worktree and temporary home are writable',
  { skip, timeout: 60000 },
  async (t) => {
    const { worktree, outside } = dirs(t);
    const target = join(outside, 'escaped');
    const write = (path) => ['/bin/sh', '-c', 'echo pwned > "$0"', path];
    const blocked = await run(worktree, write(target));
    assert.notEqual(blocked.status, 'ok', blocked.output);
    assert.equal(existsSync(target), false, 'write outside the worktree succeeded');
    // Control: without the sandbox the identical write succeeds, so the sandbox is what blocked it.
    const control = join(outside, 'control');
    assert.equal((await runProcess(worktree, write(control), '.', 10000)).status, 'ok');
    assert.ok(existsSync(control));
    // /tmp is a private tmpfs inside the sandbox, so also try a real filesystem the user can write.
    const durable = realpathSync(mkdtempSync('/var/tmp/tuig-sbx-outside-'));
    t.after(() => rmSync(durable, { recursive: true, force: true }));
    const durableTarget = join(durable, 'escaped');
    assert.notEqual((await run(worktree, write(durableTarget))).status, 'ok');
    assert.equal(
      existsSync(durableTarget),
      false,
      'write to /var/tmp outside the worktree succeeded',
    );
    assert.equal((await runProcess(worktree, write(durableTarget), '.', 10000)).status, 'ok');
    const home = await run(worktree, [
      '/bin/sh',
      '-c',
      'echo x > "$HOME/h" && echo x > "$TMPDIR/t" && echo inside > in.txt',
    ]);
    assert.equal(home.status, 'ok', home.output);
    assert.equal(readFileSync(join(worktree, 'in.txt'), 'utf8').trim(), 'inside');
    // The same through a program that builds the path itself, bypassing any argv inspection.
    const sneaky = await run(worktree, [
      process.execPath,
      '-e',
      'require("fs").writeFileSync(process.env.TMPDIR.split("/tuig-home")[0] + "/../" + "sneaky", "x")',
    ]);
    assert.notEqual(sneaky.status, 'ok');
  },
);

test(
  'under the sandbox, network access fails (curl https://example.com and a raw fetch)',
  { skip, timeout: 60000 },
  async (t) => {
    const { worktree } = dirs(t);
    if (spawnSync('curl', ['--version']).status === 0) {
      const curl = await run(worktree, ['curl', '-sS', '--max-time', '5', 'https://example.com']);
      assert.notEqual(curl.status, 'ok', curl.output);
    }
    const fetchCode =
      'fetch("https://example.com").then(() => process.exit(0), () => process.exit(7))';
    const fetched = await run(worktree, [process.execPath, '-e', fetchCode]);
    // No unsandboxed control here: CI may or may not have internet, so only the denial is asserted.
    assert.equal(fetched.exitCode, 7, fetched.output);
  },
);

test(
  'under the sandbox, reading ~/.ssh fails even when the program hides the path from policy',
  { skip, timeout: 60000 },
  async (t) => {
    const { worktree } = dirs(t);
    // Never touch the real ~/.ssh: only check that it is invisible if it exists.
    const real = join(homedir(), '.ssh');
    const listing = await run(worktree, ['/bin/sh', '-c', 'ls "$0"', real]);
    if (existsSync(real))
      assert.notEqual(listing.status, 'ok', 'real ~/.ssh is visible: ' + listing.output);
    const code =
      'const p=require("path").join(' +
      JSON.stringify(homedir()) +
      ', ".s" + "sh"); try { require("fs").readdirSync(p); process.exit(0) } catch { process.exit(9) }';
    const hidden = await run(worktree, [process.execPath, '-e', code]);
    if (existsSync(real)) assert.equal(hidden.exitCode, 9, hidden.output);
    // A planted fake home credential is unreadable too.
    const fakeHome = mkdtempSync(join(homedir(), '.tuig-fake-home-test-'));
    t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
    mkdirSync(join(fakeHome, '.ssh'));
    writeFileSync(join(fakeHome, '.ssh', 'id_test'), 'PRIVATE');
    const planted = await run(worktree, ['/bin/cat', join(fakeHome, '.ssh', 'id_test')]);
    assert.notEqual(planted.status, 'ok');
    assert.equal(planted.output.includes('PRIVATE'), false);
    // Control: the same read without the sandbox succeeds.
    const control = await runProcess(
      worktree,
      ['/bin/cat', join(fakeHome, '.ssh', 'id_test')],
      '.',
      10000,
    );
    assert.match(control.output, /PRIVATE/);
  },
);

test(
  'under the sandbox, processes cannot signal the harness and escaped descendants die with it',
  { skip: skip || process.platform !== 'linux', timeout: 60000 },
  async (t) => {
    const { worktree } = dirs(t);
    const code =
      'try { process.kill(' +
      process.pid +
      ', 0); process.exit(0) } catch (e) { process.exit(e.code === "ESRCH" || e.code === "EPERM" ? 5 : 6) }';
    const signal = await run(worktree, [process.execPath, '-e', code]);
    assert.equal(signal.exitCode, 5, signal.output);
    const timedOut = await runProcess(
      worktree,
      ['/bin/sh', '-c', 'setsid sleep 987671 & wait'],
      '.',
      300,
      { sandbox, graceMs: 300 },
    );
    assert.equal(timedOut.status, 'timeout');
    await new Promise((done) => setTimeout(done, 500));
    const left = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8' })
      .stdout.split('\n')
      .filter((line) => line.startsWith('sleep 98767'));
    assert.deepEqual(left, [], 'escaped descendant survived the sandbox');
  },
);

/** A trusted repository with a replay agent, in the given mode. */
function repo(t, toolCalls, mode = 'ask') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tuig-sbx-run-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, 'state');
  t.after(() => {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = old;
  });
  const path = join(root, 'repo');
  mkdirSync(path);
  const git = (args) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: path,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
  };
  git(['init', '-q']);
  writeFileSync(join(path, 'a.txt'), 'x\n');
  initialize(path);
  const configPath = join(path, '.tuig/config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.mode = mode;
  config.models = { ...config.models, adapter: 'replay', replayFile: 'responses.jsonl' };
  writeFileSync(configPath, JSON.stringify(config));
  const responses = [
    ...(toolCalls.length ? [{ message: null, toolCalls, usage, stopReason: 'tool_calls' }] : []),
    { message: 'done', toolCalls: [], usage, stopReason: 'stop' },
  ];
  writeFileSync(
    join(path, 'responses.jsonl'),
    responses
      .map((response, step) =>
        JSON.stringify({
          schema_version: 1,
          seq: step,
          timestamp: '',
          type: 'model_response',
          data: { step, response },
        }),
      )
      .join('\n') + '\n',
  );
  writeFileSync(
    join(path, '.tuig/checks.json'),
    JSON.stringify({
      schema_version: 1,
      checks: [
        {
          name: 'ok',
          argv: [process.execPath, '-e', 'require("fs").writeFileSync("checked", "1")'],
          timeoutSec: 20,
        },
      ],
    }),
  );
  git(['add', '.']);
  git([
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@e.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-q',
    '-m',
    'f',
  ]);
  trustRepository(path);
  return { root, repo: path };
}

test(
  'auto mode runs sandboxed end to end: tools and checks are confined and the run records the sandbox',
  { skip, timeout: 120000 },
  async (t) => {
    const f = repo(
      t,
      [
        {
          id: 'w',
          name: 'run',
          arguments: {
            argv: ['/bin/sh', '-c', 'echo ok > made.txt; echo pwned > ../../escaped.txt'],
            cwd: '.',
            timeoutMs: 10000,
          },
        },
        {
          id: 'n',
          name: 'run',
          arguments: {
            argv: [
              process.execPath,
              '-e',
              'fetch("http://example.com").then(()=>process.exit(0),()=>process.exit(7))',
            ],
            cwd: '.',
            timeoutMs: 10000,
          },
        },
      ],
      'auto',
    );
    const r = await runCommand({
      cwd: f.repo,
      platform: process.platform,
      instruction: 'x',
      approver: () => 'allow_once',
    });
    assert.equal(r.status, 'ok', JSON.stringify(r));
    const events = readRun(createRecord(f.repo, r.data.id)).events;
    assert.equal(events.find((e) => e.type === 'run_start').data.sandbox, sandbox.kind);
    assert.equal(readFileSync(join(r.data.worktree, 'made.txt'), 'utf8').trim(), 'ok');
    assert.equal(existsSync(join(r.data.worktree, '..', '..', 'escaped.txt')), false);
    assert.equal(existsSync(join(f.repo, '.tuig', 'temp', 'escaped.txt')), false);
    assert.ok(
      existsSync(join(r.data.worktree, 'checked')),
      'sandboxed check did not run in the worktree',
    );
    const calls = Object.fromEntries(
      events.filter((e) => e.type === 'tool_call').map((e) => [e.data.id, e.data.status]),
    );
    assert.equal(calls.n, 'nonzero_exit');
  },
);

test(
  'owner PATH never re-exposes drive, profile or XDG bases; native Node prefix remains usable',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    const node = join(home, '.nvm', 'versions', 'node', 'v24');
    for (const directory of [join(home, '.local', 'bin'), join(node, 'bin')])
      mkdirSync(directory, { recursive: true });
    const old = process.env.PATH;
    const ownerPath = [
      '/mnt/c/Windows',
      '/mnt/c/Windows/System32',
      '/mnt/c/Program Files/Tool/bin',
      '/mnt/c/Users/owner/AppData/Roaming/npm',
      '/mnt/c/Users/owner/AppData/Local/Microsoft/WindowsApps',
      join(home, '.local', 'bin'),
      join(node, 'bin'),
    ].join(':');
    process.env.PATH = ownerPath;
    t.after(() => {
      process.env.PATH = old;
    });
    const spec = sandboxSpec({
      cwd: worktree,
      writable: [worktree],
      realHome: home,
      runtimeExecutable: join(node, 'bin', 'node'),
      path: [
        '/mnt/c/Windows',
        '/mnt/c/Windows/System32',
        '/mnt/c/Program Files/Tool/bin',
        '/mnt/c/Users/owner/AppData/Roaming/npm',
        '/mnt/c/Users/owner/AppData/Local/Microsoft/WindowsApps',
        join(home, '.local', 'bin'),
        join(node, 'bin'),
      ].join(':'),
    });
    for (const forbidden of [
      '/mnt/c',
      '/mnt/c/Users',
      '/mnt/c/Users/owner',
      '/mnt/c/Users/owner/AppData/Roaming',
      '/mnt/c/Users/owner/AppData/Local',
      home,
      join(home, '.local'),
    ])
      assert.equal(spec.readOnly.includes(forbidden), false, forbidden);
    assert.ok(spec.readOnly.includes(node), 'Node install resources must remain readable');
    assert.ok(
      spec.readOnly.includes(join(home, '.local', 'bin')),
      'only the exact safe XDG bin is needed',
    );
    if (process.platform === 'linux') assert.ok(spec.ignoredPathEntries >= 5);
  },
);

test(
  'unsafe, credential-bearing and home-bearing PATH prefixes fail closed',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    mkdirSync(home);
    const old = process.env.PATH;
    t.after(() => {
      process.env.PATH = old;
    });
    for (const child of ['.ssh', '.aws', '.npmrc', 'Users', 'home', 'AppData']) {
      const prefix = join(home, 'tools-' + child);
      mkdirSync(join(prefix, 'bin'), { recursive: true });
      mkdirSync(join(prefix, child));
      process.env.PATH = join(prefix, 'bin');
      const spec = sandboxSpec({
        cwd: worktree,
        writable: [worktree],
        realHome: home,
        path: join(prefix, 'bin'),
      });
      assert.equal(spec.readOnly.includes(prefix), false, child);
    }
  },
);

test(
  'doctor warns about ignored hidden PATH entries without disclosing their values',
  { skip: process.platform !== 'linux' },
  (t) => {
    const old = process.env.PATH;
    process.env.PATH = '/mnt/c/Users/private-owner/AppData/Local/WindowsApps:' + old;
    t.after(() => {
      process.env.PATH = old;
    });
    const report = doctor({ cwd: tmpdir(), probe: () => ({ ok: true, detail: 'available' }) });
    const warning = report.data.checks.find((check) => check.name === 'sandbox');
    assert.ok(warning, 'doctor must report ignored PATH entries');
    assert.equal(warning.ok, true, 'ignored entries are safe; the warning is advisory');
    assert.match(warning.detail, /Warning:.*PATH entries.*appendWindowsPath=false/);
    assert.equal(JSON.stringify(warning).includes('private-owner'), false);
  },
);

test(
  'real sandbox does not expose PATH sibling canaries under an XDG-like directory',
  { skip: skip || process.platform !== 'linux', timeout: 60000 },
  async (t) => {
    const { worktree } = dirs(t);
    const personal = mkdtempSync(join(homedir(), '.tuig-path-canary-'));
    t.after(() => rmSync(personal, { recursive: true, force: true }));
    const bin = join(personal, '.local', 'bin');
    mkdirSync(bin, { recursive: true });
    const canary = join(personal, '.local', 'private');
    mkdirSync(canary);
    const file = join(canary, 'canary');
    writeFileSync(file, 'PATH_SIBLING_PRIVATE');
    const old = process.env.PATH;
    process.env.PATH = bin + ':' + old;
    t.after(() => {
      process.env.PATH = old;
    });
    // Construct directly to exercise the real mount specification, independently
    // of policy's credential-path argument denial.
    const spec = sandboxSpec({ cwd: worktree, writable: [worktree] });
    const command = sandboxArgv(sandbox, spec, ['/bin/cat', file]);
    const result = spawnSync(command[0], command.slice(1), { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(result.status, 0, result.stdout);
    assert.equal(result.stdout.includes('PATH_SIBLING_PRIVATE'), false);
    assert.equal(readFileSync(file, 'utf8'), 'PATH_SIBLING_PRIVATE');
  },
);

test(
  'sandbox supervisor cleans escaped descendants after abrupt harness death',
  { skip: skip || process.platform !== 'linux', timeout: 60000 },
  async (t) => {
    const { root, worktree } = dirs(t);
    const marker = join(worktree, 'ready');
    const script = join(root, 'harness.mjs');
    writeFileSync(
      script,
      `import { runProcess } from ${JSON.stringify(new URL('../dist/runner/tools/run.js', import.meta.url).href)};
import { detectSandbox } from ${JSON.stringify(new URL('../dist/sandbox/index.js', import.meta.url).href)};
await runProcess(${JSON.stringify(worktree)}, ['/bin/sh', '-c', 'setsid sleep 987679 & echo ready > ready; wait'], '.', 60000, { sandbox: detectSandbox() });`,
    );
    const harness = spawn(process.execPath, [script], { stdio: 'ignore' });
    t.after(() => {
      try {
        harness.kill('SIGKILL');
      } catch {}
      spawnSync('pkill', ['-f', '^sleep 987679$']);
    });
    const deadline = Date.now() + 20000;
    while (!existsSync(marker) && Date.now() < deadline)
      await new Promise((done) => setTimeout(done, 50));
    assert.ok(existsSync(marker), 'sandbox did not start');
    harness.kill('SIGKILL');
    await new Promise((done) => harness.on('close', done));
    let live = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      live = spawnSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter((line) => line.includes('sleep 987679') && !line.trim().startsWith('Z'));
      if (!live.length) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.deepEqual(live, [], 'escaped descendant outlived the harness');
  },
);

test(
  'real bwrap command survives a slow info stream through EOF',
  { skip: skip || process.platform !== 'linux', timeout: 30000 },
  async (t) => {
    const { root, worktree } = dirs(t);
    const wrapper = join(root, 'bwrap-slow-info');
    const drained = join(worktree, 'info-drained');
    // Exec preserves the monitored PID and init's parent relationship. The
    // relay holds back the JSON tail after child-pid; the command waits for
    // successful forwarding, matching bwrap's own info-before-command barrier.
    writeFileSync(
      wrapper,
      `#!/usr/bin/python3
import os,sys,time
output=os.dup(3)
reader,writer=os.pipe()
if os.fork()==0:
 os.close(writer)
 os.close(3)
 with os.fdopen(reader,"rb") as source, os.fdopen(output,"wb",buffering=0) as target:
  for line in source:
   target.write(line)
   if b'"child-pid": ' in line: time.sleep(.3)
 open(${JSON.stringify(drained)},"w").write("drained")
 os._exit(0)
os.close(reader)
os.close(output)
os.dup2(writer,3)
os.close(writer)
os.execv(${JSON.stringify(sandbox.executable)},[${JSON.stringify(sandbox.executable)}]+sys.argv[1:])
`,
      { mode: 0o755 },
    );
    const result = await runProcess(
      worktree,
      [
        process.execPath,
        '-e',
        `const fs=require('fs'); const timer=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(drained)})){ clearInterval(timer); console.log('command ran'); } },20);`,
      ],
      '.',
      10000,
      { sandbox: { kind: 'bwrap', executable: wrapper }, graceMs: 300 },
    );
    assert.equal(result.status, 'ok', result.output);
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.stdout.trim(), 'command ran');
    assert.equal(readFileSync(drained, 'utf8'), 'drained');
  },
);

test(
  'namespace init cleanup survives a broken bwrap parent-death chain',
  { skip: skip || process.platform !== 'linux', timeout: 60000 },
  async (t) => {
    const { root, worktree } = dirs(t);
    const wrapper = join(root, 'bwrap-without-pdeathsig');
    // Deliberately remove the propagation on which killing only the monitor
    // depends. Keep the real namespaces and setsid escape in this regression.
    writeFileSync(
      wrapper,
      '#!/usr/bin/python3\nimport os,sys\nbwrap=' +
        JSON.stringify(sandbox.executable) +
        '\nos.execv(bwrap,[bwrap]+[a for a in sys.argv[1:] if a!="--die-with-parent"])\n',
      { mode: 0o755 },
    );
    t.after(() => spawnSync('pkill', ['-f', '^sleep 987680$']));
    const result = await runProcess(
      worktree,
      ['/bin/sh', '-c', 'setsid sleep 987680 & echo ready; wait'],
      '.',
      1000,
      { sandbox: { kind: 'bwrap', executable: wrapper }, graceMs: 300 },
    );
    assert.match(result.stdout, /ready/, 'the real namespace must start');
    assert.equal(result.status, 'timeout');
    let live = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      live = spawnSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter((line) => line.includes('sleep 987680') && !line.trim().startsWith('Z'));
      if (!live.length) break;
      await new Promise((done) => setTimeout(done, 30));
    }
    assert.deepEqual(live, [], 'namespace survived despite direct init cleanup');

    const marker = join(worktree, 'ready');
    const script = join(root, 'harness-without-pdeathsig.mjs');
    writeFileSync(
      script,
      `import { runProcess } from ${JSON.stringify(new URL('../dist/runner/tools/run.js', import.meta.url).href)};
const result = await runProcess(${JSON.stringify(worktree)}, ['/bin/sh','-c','setsid sleep 987681 & echo ready > ready; wait'], '.', 60000, { sandbox: ${JSON.stringify({ kind: 'bwrap', executable: wrapper })} }); console.error(JSON.stringify(result));`,
    );
    const harness = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe'] });
    let harnessError = '';
    harness.stderr.on('data', (data) => (harnessError += data.toString()));
    t.after(() => {
      harness.kill('SIGKILL');
      spawnSync('pkill', ['-f', '^sleep 987681$']);
    });
    const deadline = performance.now() + 20000;
    while (!existsSync(marker) && harness.exitCode === null && performance.now() < deadline)
      await new Promise((done) => setTimeout(done, 30));
    assert.ok(
      existsSync(marker),
      'fault-injection harness must start its namespace: ' + harnessError,
    );
    const closed = new Promise((done) => harness.once('close', done));
    harness.kill('SIGKILL');
    await closed;
    for (let attempt = 0; attempt < 100; attempt++) {
      live = spawnSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter((line) => line.includes('sleep 987681') && !line.trim().startsWith('Z'));
      if (!live.length) break;
      await new Promise((done) => setTimeout(done, 30));
    }
    assert.deepEqual(live, [], 'namespace survived abrupt death without PDEATHSIG');

    t.after(() => spawnSync('pkill', ['-f', '^sleep 987682$']));
    const controller = new AbortController();
    const renamedMarker = join(worktree, 'renamed-ready');
    const renaming = runProcess(
      worktree,
      [
        process.execPath,
        '-e',
        "process.title='tool\\n) Z fake'; const child=require('child_process').spawn('setsid',['sleep','987682'],{stdio:'ignore'}); child.on('exit',()=>process.exit(0)); console.log('ready'); require('fs').writeFileSync('renamed-ready','ready'); setInterval(()=>{},1000)",
      ],
      '.',
      30000,
      { sandbox: { kind: 'bwrap', executable: wrapper }, graceMs: 300, signal: controller.signal },
    );
    let renamed;
    try {
      const readyDeadline = performance.now() + 20000;
      while (!existsSync(renamedMarker) && performance.now() < readyDeadline)
        await new Promise((done) => setTimeout(done, 30));
      assert.ok(existsSync(renamedMarker), 'renamed init must start before cancellation');
    } finally {
      controller.abort();
      renamed = await renaming;
    }
    assert.match(renamed.stdout, /ready/, renamed.output);
    assert.equal(renamed.status, 'cancelled');
    for (let attempt = 0; attempt < 100; attempt++) {
      live = spawnSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter((line) => line.includes('sleep 987682') && !line.trim().startsWith('Z'));
      if (!live.length) break;
      await new Promise((done) => setTimeout(done, 30));
    }
    assert.deepEqual(live, [], 'a newline in init comm must not defeat lifetime checks');
  },
);

test(
  'supervisor directly kills a monitor that leaves the original process group',
  { skip: process.platform !== 'linux', timeout: 60000 },
  async (t) => {
    const { root, worktree } = dirs(t);
    const monitor = join(root, 'detached-monitor');
    // Fault injection: emulate the observed monitor surviving outside the
    // harness group, without relying on WSL reproducing its parent-death failure.
    writeFileSync(monitor, '#!/bin/sh\necho ready > "$0.ready"\nexec setsid sleep 987678\n', {
      mode: 0o755,
    });
    t.after(() => spawnSync('pkill', ['-f', '^sleep 987678$']));
    await runProcess(worktree, ['/bin/true'], '.', 1000, {
      sandbox: { kind: 'bwrap', executable: monitor },
      graceMs: 300,
    });
    assert.ok(existsSync(monitor + '.ready'), 'fault-injection monitor must actually start');
    let live = [];
    for (let attempt = 0; attempt < 100; attempt++) {
      live = spawnSync('ps', ['-eo', 'stat=,args='], { encoding: 'utf8' })
        .stdout.split('\n')
        .filter((line) => line.includes('sleep 987678') && !line.trim().startsWith('Z'));
      if (!live.length) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.deepEqual(live, [], 'detached monitor survived direct cleanup');
  },
);

test(
  'host sandbox supervisor never resolves its helper through untrusted PATH',
  { skip: process.platform !== 'linux', timeout: 60000 },
  async (t) => {
    const { root, worktree } = dirs(t);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'sleep'), '#!/bin/sh\necho ran > "$0.marker"\n', { mode: 0o755 });
    const monitor = join(root, 'monitor');
    writeFileSync(monitor, '#!/bin/sh\nexec /bin/sleep 0.4\n', { mode: 0o755 });
    const old = process.env.PATH;
    process.env.PATH = bin;
    t.after(() => {
      process.env.PATH = old;
    });
    const result = await runProcess(worktree, ['/bin/true'], '.', 10000, {
      sandbox: { kind: 'bwrap', executable: monitor },
      graceMs: 300,
    });
    assert.equal(result.status, 'ok', result.output);
    assert.equal(
      existsSync(join(bin, 'sleep.marker')),
      false,
      'PATH-supplied sleep ran outside the sandbox',
    );
  },
);

test(
  'a tool prefix cannot expose a sibling home with credential-bearing children',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    const prefix = join(home, 'tools');
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    mkdirSync(join(prefix, 'another-user', '.ssh'), { recursive: true });
    const old = process.env.PATH;
    process.env.PATH = join(prefix, 'bin');
    t.after(() => {
      process.env.PATH = old;
    });
    const spec = sandboxSpec({ cwd: worktree, writable: [worktree], realHome: home });
    assert.equal(spec.readOnly.includes(prefix), false, 'sibling home must stay hidden');
    assert.ok(
      spec.readOnly.includes(join(prefix, 'bin')),
      'the exact safe bin directory remains usable',
    );
  },
);

test(
  'real sandbox does not expose a fake Windows profile canary referenced through PATH',
  { skip: skip || process.platform !== 'linux', timeout: 60000 },
  (t) => {
    const { root, worktree } = dirs(t);
    const hidden = join(root, 'hidden');
    const local = join(hidden, 'Users', 'owner', 'AppData', 'Local');
    const bin = join(local, 'WindowsApps');
    mkdirSync(bin, { recursive: true });
    const canary = join(local, 'profile-canary');
    writeFileSync(canary, 'WINDOWS_PROFILE_PRIVATE');
    const old = process.env.PATH;
    process.env.PATH = bin + ':' + old;
    t.after(() => {
      process.env.PATH = old;
    });
    const spec = sandboxSpec({ cwd: worktree, writable: [worktree], realHome: hidden });
    const command = sandboxArgv(sandbox, spec, ['/bin/cat', canary]);
    const result = spawnSync(command[0], command.slice(1), { encoding: 'utf8', timeout: 10000 });
    assert.notEqual(result.status, 0, result.stdout);
    assert.equal(result.stdout.includes('WINDOWS_PROFILE_PRIVATE'), false);
    assert.equal(readFileSync(canary, 'utf8'), 'WINDOWS_PROFILE_PRIVATE');
  },
);

test(
  'a filesystem mounted below the standard drive depth is never re-exposed as a tool prefix',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    const volume = join(home, 'mounted', 'volume');
    const bin = join(volume, 'bin');
    mkdirSync(bin, { recursive: true });
    const old = process.env.PATH;
    process.env.PATH = bin;
    t.after(() => {
      process.env.PATH = old;
    });
    const spec = sandboxSpec({
      cwd: worktree,
      writable: [worktree],
      realHome: home,
      extraMountRoots: [volume],
    });
    assert.equal(spec.readOnly.includes(volume), false, 'filesystem root must remain hidden');
    assert.ok(spec.readOnly.includes(bin), 'only the exact safe directory may be exposed');
  },
);

test(
  'missing and non-directory PATH entries cannot expose their existing personal parent',
  { skip: process.platform === 'win32' },
  (t) => {
    const { root, worktree } = dirs(t);
    const home = join(root, 'home');
    const parent = join(home, 'personal');
    mkdirSync(parent, { recursive: true });
    const file = join(parent, 'file');
    writeFileSync(file, 'private data');
    const old = process.env.PATH;
    t.after(() => {
      process.env.PATH = old;
    });
    for (const entry of [join(parent, 'missing'), file]) {
      process.env.PATH = entry;
      const spec = sandboxSpec({ cwd: worktree, writable: [worktree], realHome: home });
      assert.equal(spec.readOnly.includes(parent), false, entry);
      assert.ok(spec.ignoredPathEntries > 0);
    }
  },
);
