import fs from 'node:fs';
import net from 'node:net';
import readline from 'node:readline';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { ConfirmHandler } from '../firewall/firewall.js';
import { ORBIS_VERSION } from '../version.js';
import { ClientMessage, DaemonMessage, DaemonState, newEndpoint, removeState, writeState } from './state.js';

// The session daemon: one long-lived MCP server (same tools, firewall and output as `orbis mcp`)
// behind a local socket, so short CLI commands share one browser page, its cookies and its refs.
// Every message must carry the session token from the 0600 state file. Calls run one at a time; a
// firewall "confirm" is sent back to the client whose call is running, which asks the person at its
// terminal (a non-interactive client answers "no", so the action fails closed).

interface McpLike {
  receive(line: string): Promise<void>;
  close(): Promise<void>;
}

export interface DaemonHostOptions {
  session: string;
  args: string[];
  // Exit after this many seconds without a call (0: never). Default 1800.
  idleTimeoutSec?: number;
  // Seconds a client gets to answer a confirmation. Default 120.
  confirmTimeoutSec?: number;
}

export class DaemonHost {
  private mcp!: McpLike;
  private server: net.Server | null = null;
  private readonly token = randomBytes(24).toString('hex');
  private readonly endpoint: string;
  private readonly startedAt = new Date().toISOString();
  private nextId = 1;
  private readonly rpcWaiters = new Map<string, (msg: any) => void>();
  private readonly confirmWaiters = new Map<string, (approved: boolean) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private active: net.Socket | null = null;
  private calls = 0;
  private lastActivity = Date.now();
  private idleTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(private readonly options: DaemonHostOptions) {
    this.endpoint = newEndpoint(options.session);
  }

  // Handlers to pass to the MCP server: its JSON-RPC output, and the confirmation channel
  public readonly io: { write: (line: string) => void; confirm: ConfirmHandler } = {
    write: (line) => this.onRpc(line),
    confirm: (req) => this.askActiveClient(
      `Orbis firewall: the AI agent wants to ${req.summary}.\nCapability "${req.capability}" needs your approval (${req.reason}). Approve only if you asked for this.`,
    ),
  };

  public async start(mcp: McpLike): Promise<void> {
    this.mcp = mcp;
    // Handshake once, without elicitation: confirmations go through io.confirm
    await this.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'orbis-daemon', version: ORBIS_VERSION } });
    await this.mcp.receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

    if (process.platform !== 'win32') { try { fs.unlinkSync(this.endpoint); } catch { /* none */ } }
    this.server = net.createServer((sock) => this.onConnection(sock));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.endpoint, () => resolve());
    });
    if (process.platform !== 'win32') { try { fs.chmodSync(this.endpoint, 0o600); } catch { /* best effort */ } }

    const state: DaemonState = {
      session: this.options.session, pid: process.pid, endpoint: this.endpoint, token: this.token,
      startedAt: this.startedAt, version: ORBIS_VERSION, args: this.options.args,
    };
    writeState(state);

    const idle = this.options.idleTimeoutSec ?? 1800;
    if (idle > 0) {
      this.idleTimer = setInterval(() => {
        if (!this.active && Date.now() - this.lastActivity > idle * 1000) this.shutdown('idle timeout');
      }, Math.min(30_000, idle * 500));
      this.idleTimer.unref();
    }
    process.on('SIGTERM', () => this.shutdown('SIGTERM'));
    process.on('SIGINT', () => this.shutdown('SIGINT'));
    process.stderr.write(`[Orbis daemon] session "${this.options.session}" listening (pid ${process.pid})\n`);
  }

  private onRpc(line: string): void {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && msg.id !== null) {
      const w = this.rpcWaiters.get(String(msg.id));
      if (w) {
        this.rpcWaiters.delete(String(msg.id));
        w(msg);
      }
    }
  }

  private rpc(method: string, params: unknown): Promise<any> {
    const id = `d${this.nextId++}`;
    return new Promise((resolve) => {
      this.rpcWaiters.set(id, resolve);
      this.mcp.receive(JSON.stringify({ jsonrpc: '2.0', id, method, params })).catch((e) => {
        this.rpcWaiters.delete(id);
        resolve({ error: { message: e?.message || String(e) } });
      });
    });
  }

  private authorized(msg: any): boolean {
    if (!msg || typeof msg.token !== 'string') return false;
    const a = Buffer.from(msg.token);
    const b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private onConnection(sock: net.Socket): void {
    const send = (m: DaemonMessage) => { if (!sock.destroyed) sock.write(JSON.stringify(m) + '\n'); };
    const rl = readline.createInterface({ input: sock, terminal: false });
    sock.on('error', () => { /* client went away */ });
    sock.on('close', () => {
      // A client that disconnects mid-confirmation has declined
      if (this.active === sock) for (const [cid, w] of this.confirmWaiters) { this.confirmWaiters.delete(cid); w(false); }
    });
    rl.on('line', (line) => {
      let msg: ClientMessage;
      try { msg = JSON.parse(line); } catch { send({ type: 'error', message: 'invalid JSON' }); return; }
      if (!this.authorized(msg)) {
        send({ type: 'error', message: 'invalid session token' });
        sock.end();
        return;
      }
      this.lastActivity = Date.now();
      switch (msg.method) {
        case 'confirm-answer': {
          const w = this.confirmWaiters.get(msg.cid);
          if (w) { this.confirmWaiters.delete(msg.cid); w(msg.approved === true); }
          return;
        }
        case 'status':
          send({
            type: 'status', session: this.options.session, pid: process.pid, startedAt: this.startedAt, version: ORBIS_VERSION,
            calls: this.calls, idleSec: Math.round((Date.now() - this.lastActivity) / 1000), args: this.options.args,
          });
          return;
        case 'stop':
          send({ type: 'stopping' });
          sock.end();
          this.shutdown('stop requested');
          return;
        case 'tools':
          this.enqueue(sock, async () => {
            const r = await this.rpc('tools/list', {});
            send({ type: 'tools', tools: (r.result?.tools || []).map((t: any) => ({ name: t.name, description: t.description })) });
          });
          return;
        case 'call':
          if (typeof msg.tool !== 'string' || !msg.tool) { send({ type: 'error', message: 'missing tool name' }); return; }
          this.enqueue(sock, async () => {
            this.calls++;
            const r = await this.rpc('tools/call', { name: msg.tool, arguments: msg.args ?? {} });
            if (r.error) send({ type: 'result', text: r.error.message || 'error', isError: true });
            else send({ type: 'result', text: (r.result?.content || []).map((c: any) => c.text ?? (c.type === 'image' ? `[image ${c.mimeType}]` : '')).join('\n'), isError: !!r.result?.isError });
          });
          return;
        default:
          send({ type: 'error', message: `unknown method "${(msg as any).method}"` });
      }
    });
  }

  // One call at a time: the page is shared, and a confirmation must reach the client whose call is running
  private enqueue(sock: net.Socket, fn: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (sock.destroyed) return;
      this.active = sock;
      try {
        await fn();
      } catch (e: any) {
        if (!sock.destroyed) sock.write(JSON.stringify({ type: 'error', message: e?.message || String(e) }) + '\n');
      } finally {
        this.active = null;
        this.lastActivity = Date.now();
      }
    });
  }

  private askActiveClient(message: string): Promise<boolean> {
    const sock = this.active;
    if (!sock || sock.destroyed) return Promise.resolve(false);
    const cid = randomBytes(6).toString('hex');
    const timeoutMs = (this.options.confirmTimeoutSec ?? 120) * 1000;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.confirmWaiters.delete(cid)) resolve(false);
      }, timeoutMs);
      this.confirmWaiters.set(cid, (ok) => { clearTimeout(timer); resolve(ok); });
      sock.write(JSON.stringify({ type: 'confirm', cid, message } satisfies DaemonMessage) + '\n');
    });
  }

  public async shutdown(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    process.stderr.write(`[Orbis daemon] session "${this.options.session}" stopping: ${reason}\n`);
    if (this.idleTimer) clearInterval(this.idleTimer);
    removeState(this.options.session, process.pid);
    this.server?.close();
    await this.queue.catch(() => {});
    await this.mcp?.close().catch(() => {});
    if (process.platform !== 'win32') { try { fs.unlinkSync(this.endpoint); } catch { /* gone */ } }
    process.exit(0);
  }
}
