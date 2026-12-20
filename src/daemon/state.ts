import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// Session daemon bookkeeping: one state file per session under ~/.orbis/daemon (ORBIS_DAEMON_DIR to
// override). The state file holds the socket path and the access token, so it is written 0600.

export interface DaemonState {
  session: string;
  pid: number;
  endpoint: string;   // Unix socket path, or a Windows named pipe (\\.\pipe\...)
  token: string;
  startedAt: string;
  version: string;
  args: string[];     // flags the daemon was started with (for `orbis daemon list`)
}

// Messages over the socket: one JSON object per line
export type ClientMessage =
  | { token: string; method: 'call'; tool: string; args?: Record<string, unknown> }
  | { token: string; method: 'tools' }
  | { token: string; method: 'status' }
  | { token: string; method: 'stop' }
  | { token: string; method: 'confirm-answer'; cid: string; approved: boolean };

export type DaemonMessage =
  | { type: 'result'; text: string; isError: boolean }
  | { type: 'tools'; tools: Array<{ name: string; description: string }> }
  | { type: 'status'; session: string; pid: number; startedAt: string; version: string; calls: number; idleSec: number; args: string[] }
  | { type: 'stopping' }
  | { type: 'confirm'; cid: string; message: string }
  | { type: 'error'; message: string };

const SESSION_RE = /^[A-Za-z0-9_-]{1,40}$/;

export function validateSession(name: string | undefined): string {
  const s = name || process.env.ORBIS_SESSION || 'default';
  if (!SESSION_RE.test(s)) throw new Error(`Invalid session name "${s}": use 1-40 letters, digits, "-" or "_"`);
  return s;
}

export function daemonDir(): string {
  return process.env.ORBIS_DAEMON_DIR || path.join(os.homedir(), '.orbis', 'daemon');
}

export function statePath(session: string): string {
  return path.join(daemonDir(), `${session}.json`);
}

export function logPath(session: string): string {
  return path.join(daemonDir(), `${session}.log`);
}

export function newEndpoint(session: string): string {
  const id = randomBytes(6).toString('hex');
  if (process.platform === 'win32') return `\\\\.\\pipe\\orbis-${session}-${id}`;
  // Unix socket paths are limited to ~104 bytes: fall back to the temp folder for long home paths
  const p = path.join(daemonDir(), `${session}-${id}.sock`);
  return p.length < 100 ? p : path.join(os.tmpdir(), `orbis-${session}-${id}.sock`);
}

export function readState(session: string): DaemonState | null {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(session), 'utf8'));
    return s && typeof s.endpoint === 'string' && typeof s.token === 'string' ? s : null;
  } catch {
    return null;
  }
}

export function writeState(state: DaemonState): void {
  fs.mkdirSync(daemonDir(), { recursive: true, mode: 0o700 });
  const file = statePath(state.session);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function removeState(session: string, pid?: number): void {
  const s = readState(session);
  // Only the daemon that owns the file removes it (a newer daemon may have replaced it)
  if (pid !== undefined && s && s.pid !== pid) return;
  try { fs.unlinkSync(statePath(session)); } catch { /* already gone */ }
}

export function listSessions(): string[] {
  try {
    return fs.readdirSync(daemonDir()).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((s) => SESSION_RE.test(s)).sort();
  } catch {
    return [];
  }
}

// The daemon's flags as `orbis daemon status / list` show them (and as its state file keeps them):
// agents read that output, so secret values are masked. The daemon itself gets the real flags.
const SECRET_VALUE_FLAGS = new Set(['--proxy-bearer-token', '--otp-auth']);
const URL_VALUE_FLAGS = new Set(['--http-proxy', '--otp-url']);

export function redactDaemonArgs(args: string[]): string[] {
  const maskUrl = (v: string) => {
    try {
      const u = new URL(v);
      if (u.username) u.username = '***';
      if (u.password) u.password = '***';
      if (u.search) u.search = '?***';
      return u.toString();
    } catch {
      return '***';
    }
  };
  const mask = (flag: string, v: string) => {
    if (SECRET_VALUE_FLAGS.has(flag)) return '***';
    if (URL_VALUE_FLAGS.has(flag)) return maskUrl(v);
    if (flag === '--http-header') return v.includes(':') ? `${v.slice(0, v.indexOf(':'))}: ***` : '***';
    return v;
  };
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) {
      out.push(`${a.slice(0, eq)}=${mask(a.slice(0, eq), a.slice(eq + 1))}`);
      continue;
    }
    out.push(a);
    if ((SECRET_VALUE_FLAGS.has(a) || URL_VALUE_FLAGS.has(a) || a === '--http-header') && k + 1 < args.length) out.push(mask(a, args[++k]));
  }
  return out;
}
