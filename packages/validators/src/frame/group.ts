import { type SpawnSyncOptions, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { FrameError } from './tape';
import { rngOf } from './twins';

/**
 * Run C starts nothing that outlives it (review of PR 969: a detached process of run C wrote into the tree after the
 * invocation ended, after the last look). Run C is started by a small launcher. The launcher starts it in a session of
 * its own (so a process group holds what it starts), waits for it, and then kills the whole group and every process
 * that carries the run's tag in its environment, until none is left. The tag is a name and a value drawn from the seed
 * and the tag of the frame, set in the environment of run C only and inherited by what it starts: a grandchild that
 * calls setsid and re-parents to init still carries it. Where Linux gives an unprivileged user a PID namespace
 * (`unshare --user --pid --fork --kill-child`), run C is also started as the first process of one: when it ends the
 * kernel kills every process in the namespace, whatever its session or environment. What neither stops: on a system
 * with no namespaces, a grandchild that leaves the session, clears its environment and outlives the frame
 * (docs/validators.md section 12.9).
 */

/**
 * The last step of the sudo route, run as the user again after setpriv: it reads the run's environment from the file
 * the launcher wrote, deletes it, and starts the command with exactly that environment. sudo resets the environment
 * whatever `-E` asks (sudo-rs, the sudo of Ubuntu 26.04, ignores `-E`; the classic sudo of 24.04 keeps most of it
 * but sets USER, LOGNAME, SHELL, PATH and SUDO_*), so run C would otherwise get root's HOME and lose the run's tag.
 * The values cross in a file of mode 600 in a folder of mode 700, never in arguments, which other users can read.
 */
const RESTORE = String.raw`
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const [file, ...command] = process.argv.slice(1);
const env = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.rmSync(path.dirname(file), { recursive: true, force: true });
const child = spawn(command[0], command.slice(1), { env, stdio: 'inherit' });
child.on('error', () => process.exit(127));
child.on('exit', (code) => process.exit(code === null ? 1 : code));
`;

const LAUNCHER = String.raw`
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const [name, value, prefix, ...asked] = process.argv.slice(1);
const words = JSON.parse(prefix);
const env = { ...process.env, [name]: value };
let carried;
let command = [...words, ...asked];
if (words[0] === 'sudo') {
  carried = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-env-'));
  const file = path.join(carried, 'env.json');
  fs.writeFileSync(file, JSON.stringify(env), { mode: 0o600, flag: 'wx' });
  command = [...words, process.execPath, '-e', ${JSON.stringify(RESTORE)}, file, ...asked];
}
const mark = name + '=' + value;
function tagged() {
  const found = [];
  if (fs.existsSync('/proc/self/environ')) {
    for (const entry of fs.readdirSync('/proc')) {
      if (!/^[0-9]+$/.test(entry) || Number(entry) === process.pid) continue;
      try { if (fs.readFileSync('/proc/' + entry + '/environ').toString().split('\0').includes(mark)) found.push(Number(entry)); } catch {}
    }
    return found;
  }
  try {
    const text = execFileSync('ps', ['eww', '-A', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 28 });
    for (const line of text.split('\n')) {
      const at = line.trim().indexOf(' ');
      if (at > 0 && line.trim().split(/\s+/).includes(mark)) {
        const pid = Number(line.trim().slice(0, at));
        if (pid !== process.pid) found.push(pid);
      }
    }
  } catch {}
  return found;
}
const child = spawn(command[0], command.slice(1), {
  env,
  stdio: ['ignore', 'inherit', 'inherit'],
  detached: true,
});
function sweep() {
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  for (const pid of tagged()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
}
function finish(code) {
  if (carried) fs.rmSync(carried, { recursive: true, force: true });
  let tries = 0;
  (function again() {
    sweep();
    if (tagged().length === 0 || ++tries > 100) process.exit(code);
    else setTimeout(again, 20);
  })();
}
process.on('SIGTERM', () => finish(143));
child.on('error', () => finish(127));
child.on('exit', (code, signal) => finish(code === null ? (signal ? 1 : 0) : code));
`;

let namespaces: string[] | undefined;
let warned = false;

/** A new invocation must print its own accepted residual if it runs without a PID namespace. */
export function resetNamespaceWarning(): void {
  warned = false;
}

function withoutNamespace(reason: string): string[] {
  if (!warned) {
    console.error(
      `Frame warning: run C has no PID namespace (${reason}); a process that leaves the session and clears its environment can outlive the frame and write after the invocation ends.`,
    );
    warned = true;
  }
  return [];
}

/**
 * The words that start a command as the first process of a PID namespace, or none. Two ways, tried in this order: an
 * unprivileged user namespace (`unshare --user --map-user=uid --pid --fork --kill-child`), and where the system forbids
 * that but gives the user passwordless sudo (GitHub's Linux runners), a namespace made by root whose process drops
 * back to the same uid and gid (`sudo -n -E unshare --pid --fork --kill-child -- setpriv --reuid --regid`). The run
 * keeps the user's uid, gid, environment and working folder either way. DRIFTBENCH_FRAME_NO_NAMESPACE=1 turns it off
 * explicitly, accepting the printed residual. Linux otherwise refuses to run if both routes fail.
 */
export function namespacePrefix(): string[] {
  if (process.env.DRIFTBENCH_FRAME_NO_NAMESPACE === '1')
    return withoutNamespace('DRIFTBENCH_FRAME_NO_NAMESPACE=1');
  if (process.platform !== 'linux') return withoutNamespace(process.platform);
  if (namespaces !== undefined) return namespaces;
  if (process.getuid === undefined || process.getgid === undefined)
    throw new FrameError('run C cannot start a PID namespace: this Linux runtime has no getuid/getgid');
  const uid = process.getuid();
  const gid = process.getgid();
  const ways = [
    ['unshare', '--user', `--map-user=${uid}`, `--map-group=${gid}`, '--pid', '--fork', '--kill-child', '--'],
    [
      'sudo',
      '-n',
      '-E',
      'unshare',
      '--pid',
      '--fork',
      '--kill-child',
      '--',
      'setpriv',
      `--reuid=${uid}`,
      `--regid=${gid}`,
      '--clear-groups',
      '--',
    ],
  ];
  const failures: string[] = [];
  for (const way of ways) {
    const probe = spawnSync(way[0] as string, [...way.slice(1), 'true'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (probe.status === 0) {
      namespaces = way;
      return namespaces;
    }
    const cause = probe.error?.message ?? probe.stderr?.trim() ?? '';
    failures.push(
      `${way.join(' ')}: ${cause || (probe.signal ? `signal ${probe.signal}` : `exit ${probe.status}`)}`,
    );
  }
  throw new FrameError(
    `run C cannot start a PID namespace on Linux: ${failures.join('; ')}. Enable unprivileged user namespaces or passwordless sudo with unshare and setpriv. DRIFTBENCH_FRAME_NO_NAMESPACE=1 explicitly accepts the residual risk of processes that outlive the frame.`,
  );
}

/** Whether run C starts in a PID namespace here. */
export const namespaceAvailable = (): boolean => namespacePrefix().length > 0;

/** The drawn tag of one run C, scoped to the frame's unique working directory. */
export function runTag(seed: number, tag: string, instance: string): { name: string; value: string } {
  const rng = rngOf(seed, `group:${tag}`);
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const word = (length: number) =>
    Array.from({ length }, () => letters[Math.floor(rng() * letters.length)]).join('');
  return {
    name: `${word(5).toUpperCase()}_${word(6).toUpperCase()}`,
    value: `${word(10)}${Math.floor(rng() * 1e9)}-${createHash('sha256').update(instance).digest('hex')}`,
  };
}

/**
 * `spawnSync` for run C: the command runs in a session of its own, and when it ends nothing it started is left alive.
 * The result is the one of the command (its status, its output).
 */
export function spawnGrouped(
  command: string,
  args: readonly string[],
  tag: { name: string; value: string },
  options: SpawnSyncOptions & { encoding: 'utf8' },
): SpawnSyncReturns<string> {
  return spawnSync(
    process.execPath,
    ['-e', LAUNCHER, tag.name, tag.value, JSON.stringify(namespacePrefix()), command, ...args],
    options,
  );
}
