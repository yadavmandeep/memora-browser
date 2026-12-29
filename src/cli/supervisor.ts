import { spawn, type ChildProcess } from 'node:child_process';

// `orbis --supervise`: the server runs in a child process that is started again when it crashes or hangs. Pages and
// sessions of the crashed process are gone; clients get errors for them and start new ones.

const BEAT_MS = 1000;
// Page code is stopped after 5 s, so a server that is silent for longer is stuck in the engine itself
const HANG_MS = 60_000;
const STABLE_MS = 60_000;
const MAX_WAIT_MS = 30_000;
// The server's own shutdown closes pages and connections; after this it is ended
const STOP_MS = 10_000;

export const RESTARTS_ENV = 'ORBIS_SUPERVISED_RESTARTS';
export const isSupervised = (): boolean => process.env[RESTARTS_ENV] !== undefined && typeof process.send === 'function';

const say = (text: string) => process.stderr.write(`[Orbis] ${text}\n`);

export interface SuperviseOptions {
  // Heap limit of the server, so that one page cannot take the memory of the whole machine first
  maxHeapMb?: number;
  hangMs?: number;
}

export function supervise(options: SuperviseOptions = {}): void {
  const hangMs = options.hangMs ?? HANG_MS;
  let child: ChildProcess;
  let restarts = 0;
  let quick = 0;
  let stopping = false;
  let everReady = false;

  const start = () => {
    const startedAt = Date.now();
    let missed = 0;
    let hung = false;
    let ready = false;
    const flags = options.maxHeapMb ? [`--max-old-space-size=${options.maxHeapMb}`] : [];
    const own = child = spawn(process.execPath, [...process.execArgv, ...flags, ...process.argv.slice(1)], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: { ...process.env, [RESTARTS_ENV]: String(restarts) }, windowsHide: true,
    });
    own.on('message', (m: any) => {
      missed = 0;
      if (m === 'ready') ready = everReady = true;
    });
    // Counts ticks, not time: after the machine slept, both processes just go on
    const tick = Math.min(BEAT_MS, hangMs / 2);
    const watch = setInterval(() => {
      if (!ready || ++missed * tick < hangMs) return;
      hung = true;
      say(`The server has not answered for ${Math.round(hangMs / 1000)} s: ending it`);
      own.kill('SIGKILL');
    }, tick);
    let ended = false;
    const end = (what: string, code: number) => {
      if (ended) return;
      ended = true;
      clearInterval(watch);
      if (stopping) process.exit(0);
      // A clean exit is meant, and a server that never came up (wrong option, port in use) would fail again
      if (code === 0 && !hung) process.exit(0);
      if (!everReady) process.exit(code || 1);
      quick = Date.now() - startedAt < STABLE_MS ? quick + 1 : 0;
      const wait = quick ? Math.min(MAX_WAIT_MS, 500 * 2 ** (quick - 1)) : 0;
      restarts++;
      say(`The server ended (${what}). Starting it again${wait ? ` in ${wait / 1000} s` : ''} (restart ${restarts})`);
      setTimeout(() => { if (stopping) process.exit(0); else start(); }, wait);
    };
    own.on('exit', (code, signal) => end(signal ?? `exit code ${code}`, code ?? 1));
    own.on('error', err => end(err.message, 1));
  };

  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (child.exitCode !== null || child.signalCode !== null) process.exit(0);
    if (child.connected) child.send('stop', () => {});
    setTimeout(() => { child.kill('SIGKILL'); }, STOP_MS).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  start();
}

// In the server: runs `shutdown` once when it is asked to stop, and tells a supervisor that it is alive
export function serveUntilStopped(shutdown: () => Promise<void>): void {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    shutdown().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (!isSupervised()) return;
  process.on('message', m => { if (m === 'stop') stop(); });
  // The supervisor is gone: nobody could stop this process any more
  process.on('disconnect', stop);
  process.send!('ready');
  setInterval(() => { if (process.connected) process.send!('beat', () => {}); }, BEAT_MS).unref();
}
