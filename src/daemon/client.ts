import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { ClientMessage, DaemonMessage, DaemonState, daemonDir, logPath, readState, removeState } from './state.js';

// Client side of the session daemon: send one request, answer confirmations, return the reply.

export class NoDaemonError extends Error {
  constructor(public readonly session: string) {
    super(`No Orbis daemon is running for session "${session}". Start one with: orbis daemon start --session ${session}`);
  }
}

type Request = { method: 'call'; tool: string; args?: Record<string, unknown> } | { method: 'tools' } | { method: 'status' } | { method: 'stop' };

export interface RequestOptions {
  // Asked when the firewall needs a person's approval. Default: interactive terminal prompt, else "no".
  onConfirm?: (message: string) => Promise<boolean>;
  timeoutMs?: number;
}

// A person at an interactive terminal can approve; a piped / agent-driven shell cannot, so it declines.
export async function terminalConfirm(message: string): Promise<boolean> {
  process.stderr.write(`\n${message}\n`);
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    process.stderr.write('Not an interactive terminal, so nobody can approve this here: declined. Approve it by running the same command in a terminal, or allow the capability up front (--firewall-allow / a policy file) when starting the daemon.\n');
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise<string>((resolve) => rl.question('Approve? [y/N] ', resolve));
  rl.close();
  return /^\s*y(es)?\s*$/i.test(answer);
}

export function request(state: DaemonState, req: Request, opts: RequestOptions = {}): Promise<DaemonMessage> {
  const onConfirm = opts.onConfirm ?? terminalConfirm;
  return new Promise((resolve, reject) => {
    const sock = net.connect(state.endpoint);
    let done = false;
    const finish = (err: Error | null, msg?: DaemonMessage) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.end();
      if (err) reject(err); else resolve(msg!);
    };
    const timer = setTimeout(() => finish(new Error(`Orbis daemon did not answer within ${Math.round((opts.timeoutMs ?? 300_000) / 1000)} s`)), opts.timeoutMs ?? 300_000);
    sock.on('error', (e) => finish(e));
    sock.on('close', () => finish(new Error('Orbis daemon closed the connection')));
    const write = (m: ClientMessage) => sock.write(JSON.stringify(m) + '\n');
    sock.on('connect', () => write({ ...req, token: state.token } as ClientMessage));
    readline.createInterface({ input: sock, terminal: false }).on('line', async (line) => {
      let msg: DaemonMessage;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === 'confirm') {
        let approved = false;
        try { approved = await onConfirm(msg.message); } catch { approved = false; }
        write({ token: state.token, method: 'confirm-answer', cid: msg.cid, approved });
        return;
      }
      if (msg.type === 'error') finish(new Error(msg.message));
      else finish(null, msg);
    });
  });
}

// The daemon state for a session if its daemon answers; a stale state file is removed
export async function liveState(session: string): Promise<DaemonState | null> {
  const state = readState(session);
  if (!state) return null;
  try {
    const r = await request(state, { method: 'status' }, { timeoutMs: 3000 });
    if (r.type === 'status') return state;
  } catch { /* not answering */ }
  let alive = false;
  try { process.kill(state.pid, 0); alive = true; } catch { /* gone */ }
  if (!alive) removeState(session, state.pid);
  return null;
}

// Start a daemon in the background (detached), or return the running one. `args` are the flags for
// `orbis daemon run` (engine, firewall, proxy, ...). `entry` is the CLI script to run.
// Commands started at the same time (agents run shell commands in parallel) must not each spawn a
// daemon: a lock file lets one of them spawn while the others wait for that daemon.
export async function ensureDaemon(session: string, args: string[], entry: string, opts: { waitMs?: number } = {}): Promise<{ state: DaemonState; started: boolean }> {
  const waitMs = opts.waitMs ?? 30_000;
  const deadline = Date.now() + waitMs + 5_000;
  fs.mkdirSync(daemonDir(), { recursive: true, mode: 0o700 });
  const lock = path.join(daemonDir(), `${session}.lock`);
  for (;;) {
    const running = await liveState(session);
    if (running) return { state: running, started: false };
    let fd: number | null = null;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
    }
    if (fd !== null) {
      fs.closeSync(fd);
      try {
        // Another command may have finished starting it between the check above and the lock
        const now = await liveState(session);
        if (now) return { state: now, started: false };
        return { state: await spawnDaemon(session, args, entry, waitMs), started: true };
      } finally {
        try { fs.unlinkSync(lock); } catch { /* gone */ }
      }
    }
    // Someone else is starting it. A lock left by a command that was killed mid-start goes stale.
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > waitMs + 5_000) fs.unlinkSync(lock);
    } catch { /* removed meanwhile */ }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for another command to start the Orbis daemon for session "${session}" (lock ${lock})`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function spawnDaemon(session: string, args: string[], entry: string, waitMs: number): Promise<DaemonState> {
  const log = fs.openSync(logPath(session), 'a', 0o600);
  const child = spawn(process.execPath, [...process.execArgv, entry, 'daemon', 'run', '--session', session, ...args], {
    detached: true, stdio: ['ignore', log, log], windowsHide: true, env: process.env,
  });
  child.unref();
  fs.closeSync(log);
  let exited: number | null = null;
  child.once('exit', (code) => { exited = code ?? -1; });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (exited !== null) break;
    const s = readState(session);
    if (s && s.pid === child.pid) {
      const live = await liveState(session);
      if (live) return live;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  let tail = '';
  try { tail = fs.readFileSync(logPath(session), 'utf8').split('\n').slice(-15).join('\n'); } catch { /* no log */ }
  try { if (exited === null && child.pid) process.kill(child.pid); } catch { /* gone */ }
  throw new Error(`Orbis daemon for session "${session}" did not start${exited !== null ? ` (exit code ${exited})` : ''}. Log ${logPath(session)}:\n${tail}`);
}
