import type { ConfirmHandler } from '../firewall/firewall.js';
import { ORBIS_VERSION } from '../version.js';

// Drives an in-process MCP server as a client: JSON-RPC in through receive(), out through the server's
// `write` option. Used by the session daemon and the A2A server, which put other transports in front
// of the same tools, firewall and output. Calls are serialised (one page per server).

export interface McpLike {
  receive(line: string): Promise<void>;
  close(): Promise<void>;
}

export interface ToolResult {
  text: string;
  isError: boolean;
}

export class McpBridge {
  private mcp: McpLike | null = null;
  private nextId = 1;
  private readonly waiters = new Map<string, (msg: any) => void>();
  private queue: Promise<unknown> = Promise.resolve();

  // Pass to the MCP server's options: `write` must be wired before the server is used
  public readonly write = (line: string): void => {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg?.id === undefined || msg.id === null) return;
    const w = this.waiters.get(String(msg.id));
    if (w) {
      this.waiters.delete(String(msg.id));
      w(msg);
    }
  };

  public async attach(mcp: McpLike, clientName: string): Promise<void> {
    this.mcp = mcp;
    // No elicitation capability: confirmations go through the server's `confirm` option, or fail closed
    await this.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: clientName, version: ORBIS_VERSION } });
    await mcp.receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  }

  public rpc(method: string, params: unknown): Promise<any> {
    if (!this.mcp) return Promise.resolve({ error: { message: 'MCP server not attached' } });
    const id = `b${this.nextId++}`;
    return new Promise((resolve) => {
      this.waiters.set(id, resolve);
      this.mcp!.receive(JSON.stringify({ jsonrpc: '2.0', id, method, params })).catch((e) => {
        this.waiters.delete(id);
        resolve({ error: { message: e?.message || String(e) } });
      });
    });
  }

  // Runs `fn` after every earlier call has finished
  public serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  public async listTools(): Promise<Array<{ name: string; description: string; inputSchema?: unknown }>> {
    const r = await this.rpc('tools/list', {});
    return r.result?.tools || [];
  }

  public async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const r = await this.rpc('tools/call', { name, arguments: args });
    if (r.error) return { text: r.error.message || 'error', isError: true };
    const text = (r.result?.content || []).map((c: any) => c.text ?? (c.type === 'image' ? `[image ${c.mimeType}]` : '')).join('\n');
    return { text, isError: !!r.result?.isError };
  }

  public async close(): Promise<void> {
    await this.queue.catch(() => {});
    await this.mcp?.close().catch(() => {});
  }
}

export type { ConfirmHandler };
