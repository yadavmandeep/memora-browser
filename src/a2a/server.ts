import type http from 'node:http';
import { createServer } from '../network/http-server.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { McpBridge, McpLike } from '../mcp/bridge.js';
import { ORBIS_VERSION } from '../version.js';

// A2A (Agent2Agent) 1.0 server for Orbis: other agents find Orbis through its Agent Card and use its
// browser tools over JSON-RPC (SendMessage). Shapes follow the normative spec/a2a.proto (proto3 JSON):
// Agent Card at /.well-known/agent-card.json, SendMessageResponse as {"message": {...}}, roles
// ROLE_USER / ROLE_AGENT, parts {"text"} / {"data"}.
//
// Orbis has no language model, so a request names the tool: a data part {"tool": "browse",
// "args": {"url": "..."}} (a text part holding the same JSON also works). Each A2A contextId is its own
// browser session; a message without one starts a new session and the reply carries its contextId.
// Firewall "confirm" actions are refused: there is no person on an A2A connection to approve them.

export const A2A_PROTOCOL_VERSION = '1.0';

export interface A2AServerOptions {
  port: number;
  host: string;
  // Bearer token every JSON-RPC request must carry (the Agent Card itself is public)
  token: string;
  // Builds one MCP server per session; `write` must be passed to the server's options
  createMcp: (write: (line: string) => void) => Promise<McpLike>;
  // Concurrent sessions (contexts); the least recently used is closed beyond this (default 8)
  maxSessions?: number;
  // Close a session after this many idle seconds (default 900)
  sessionIdleSec?: number;
  // Public URL of the JSON-RPC endpoint in the card (default http://host:port/a2a)
  publicUrl?: string;
}

interface Session { bridge: McpBridge; lastUsed: number; ready: Promise<void> }

const MAX_BODY = 1024 * 1024;

const ERR = {
  parse: -32700, invalidRequest: -32600, methodNotFound: -32601, invalidParams: -32602, internal: -32603,
  taskNotFound: -32001, unsupported: -32004, contentType: -32005,
};

export class A2AServer {
  private server: http.Server | null = null;
  private readonly sessions = new Map<string, Session>();
  private skills: Array<Record<string, unknown>> = [];
  private sweeper: NodeJS.Timeout | null = null;

  constructor(private readonly options: A2AServerOptions) {}

  public get url(): string {
    const addr = this.server?.address();
    const port = addr && typeof addr === 'object' ? addr.port : this.options.port;
    const host = this.options.host.includes(':') ? `[${this.options.host}]` : this.options.host;
    return `http://${host}:${port}`;
  }

  public async start(): Promise<void> {
    // The tool list (skills) comes from a throwaway session so the card is complete before any call
    const probe = this.newSession();
    await probe.ready;
    this.skills = (await probe.bridge.listTools()).map((t) => {
      const id = t.name.replace(/^memora_/, '');
      return {
        id,
        name: id.replace(/_/g, ' '),
        description: t.description,
        tags: ['browser', 'web', id],
        examples: [JSON.stringify({ tool: id, args: {} })],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['text/plain'],
      };
    });
    await probe.bridge.close();

    this.server = createServer((req, res) => { this.handle(req, res).catch((e) => this.sendJson(res, 500, { error: String(e?.message || e) })); });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.options.port, this.options.host, () => resolve());
    });
    const idle = (this.options.sessionIdleSec ?? 900) * 1000;
    this.sweeper = setInterval(() => {
      for (const [id, s] of this.sessions) if (Date.now() - s.lastUsed > idle) this.dropSession(id);
    }, Math.min(60_000, idle));
    this.sweeper.unref();
  }

  public async stop(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    for (const id of [...this.sessions.keys()]) await this.dropSession(id);
  }

  public agentCard(): Record<string, unknown> {
    return {
      name: 'Orbis browser',
      description: 'Orbis by Memora: a headless browser for AI agents. Each skill is one browser tool (open pages, read them as an action map and Markdown, click, type, fill forms, extract data, screenshots, network, tabs). Send a data part {"tool": "<skill id>", "args": {...}}; the reply is the tool output as text. One contextId is one browser session. Actions the operator\'s firewall marks "confirm" are refused over A2A.',
      supportedInterfaces: [{ url: this.options.publicUrl || `${this.url}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: A2A_PROTOCOL_VERSION }],
      provider: { organization: 'Memora', url: 'https://memora.company' },
      version: ORBIS_VERSION,
      documentationUrl: 'https://orbis.memora.company',
      capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
      securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer', description: 'Token set by the Orbis operator (ORBIS_A2A_TOKEN)' } } },
      securityRequirements: [{ schemes: { bearer: { list: [] } } }],
      defaultInputModes: ['application/json', 'text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: this.skills,
    };
  }

  private newSession(): Session {
    const bridge = new McpBridge();
    const ready = (async () => {
      const mcp = await this.options.createMcp(bridge.write);
      await bridge.attach(mcp, 'orbis-a2a');
    })();
    return { bridge, lastUsed: Date.now(), ready };
  }

  private async session(contextId: string): Promise<Session> {
    let s = this.sessions.get(contextId);
    if (!s) {
      // Nothing is awaited between the lookup and set(): concurrent first messages of one context share
      // one session. An evicted session closes once its running call has finished (bridge.close waits).
      const max = this.options.maxSessions ?? 8;
      while (this.sessions.size >= max) {
        const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        void this.dropSession(oldest[0]);
      }
      const created = this.newSession();
      this.sessions.set(contextId, created);
      // A session that failed to start is forgotten, so the next message of this context tries again
      created.ready.catch(() => {
        if (this.sessions.get(contextId) === created) this.sessions.delete(contextId);
        created.bridge.close().catch(() => {});
      });
      s = created;
    }
    s.lastUsed = Date.now();
    await s.ready;
    return s;
  }

  private async dropSession(id: string): Promise<void> {
    const s = this.sessions.get(id);
    this.sessions.delete(id);
    await s?.bridge.close().catch(() => {});
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'A2A-Version': A2A_PROTOCOL_VERSION, ...headers });
    res.end(data);
  }

  private authorized(req: http.IncomingMessage): boolean {
    const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
    if (!m) return false;
    const a = Buffer.from(m[1].trim());
    const b = Buffer.from(this.options.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && path === '/.well-known/agent-card.json') {
      this.sendJson(res, 200, this.agentCard(), { 'cache-control': 'no-store' });
      return;
    }
    if (path !== '/a2a') { this.sendJson(res, 404, { error: 'not found' }); return; }
    if (req.method !== 'POST') { this.sendJson(res, 405, { error: 'use POST' }, { allow: 'POST' }); return; }
    if (!this.authorized(req)) {
      this.sendJson(res, 401, { error: 'missing or invalid bearer token' }, { 'www-authenticate': 'Bearer' });
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) { this.sendJson(res, 413, { error: 'request too large' }); return; }
      chunks.push(c as Buffer);
    }
    let msg: any;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e: any) {
      this.sendJson(res, 200, { jsonrpc: '2.0', id: null, error: { code: ERR.parse, message: `Parse error: ${e.message}` } });
      return;
    }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      this.sendJson(res, 200, { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: ERR.invalidRequest, message: 'Invalid JSON-RPC 2.0 request' } });
      return;
    }
    const reply = (body: { result?: unknown; error?: { code: number; message: string } }) => this.sendJson(res, 200, { jsonrpc: '2.0', id: msg.id ?? null, ...body });
    switch (msg.method) {
      case 'SendMessage':
        reply(await this.sendMessage(msg.params));
        return;
      case 'GetTask':
      case 'CancelTask':
      case 'SubscribeToTask':
        reply({ error: { code: ERR.taskNotFound, message: 'Orbis answers every message directly; it creates no tasks' } });
        return;
      case 'ListTasks':
        reply({ result: { tasks: [] } });
        return;
      case 'SendStreamingMessage':
      case 'CreateTaskPushNotificationConfig':
      case 'GetTaskPushNotificationConfig':
      case 'ListTaskPushNotificationConfigs':
      case 'DeleteTaskPushNotificationConfig':
      case 'GetExtendedAgentCard':
        reply({ error: { code: ERR.unsupported, message: `${msg.method} is not supported by Orbis (see capabilities in the Agent Card)` } });
        return;
      default:
        reply({ error: { code: ERR.methodNotFound, message: `Unknown method "${msg.method}"` } });
    }
  }

  // The tool call a message asks for: a data part {tool, args}, or a text part with that JSON
  private parseRequest(parts: any[]): { tool: string; args: Record<string, unknown> } | string {
    for (const p of parts) {
      let v: any = p?.data;
      if (v === undefined && typeof p?.text === 'string') {
        try { v = JSON.parse(p.text); } catch { continue; }
      }
      if (v && typeof v === 'object' && typeof v.tool === 'string' && v.tool) {
        if (v.args !== undefined && (typeof v.args !== 'object' || v.args === null || Array.isArray(v.args))) return '"args" must be a JSON object';
        return { tool: v.tool, args: v.args ?? {} };
      }
    }
    return 'Send a data part {"tool": "<skill id>", "args": {...}} (or a text part with that JSON). Skill ids are listed in the Agent Card.';
  }

  private async sendMessage(params: any): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
    const m = params?.message;
    if (!m || typeof m !== 'object' || !Array.isArray(m.parts) || typeof m.messageId !== 'string') {
      return { error: { code: ERR.invalidParams, message: 'params.message with messageId and parts is required' } };
    }
    if (m.taskId) return { error: { code: ERR.taskNotFound, message: 'Orbis creates no tasks' } };
    const contextId = typeof m.contextId === 'string' && m.contextId ? m.contextId : randomUUID();
    const answer = (text: string, isError: boolean) => ({
      result: {
        message: {
          messageId: randomUUID(), contextId, role: 'ROLE_AGENT', parts: [{ text, mediaType: 'text/plain' }],
          referenceTaskIds: [], metadata: { 'orbis.isError': isError, 'orbis.inReplyTo': m.messageId },
        },
      },
    });
    const call = this.parseRequest(m.parts);
    if (typeof call === 'string') return answer(call, true);
    const tool = call.tool.startsWith('memora_') ? call.tool : `memora_${call.tool}`;
    if (!this.skills.some((s) => `memora_${s.id}` === tool)) return answer(`Unknown skill "${call.tool}". Skill ids are listed in the Agent Card.`, true);
    try {
      const s = await this.session(contextId);
      const r = await s.bridge.serial(() => s.bridge.callTool(tool, call.args));
      s.lastUsed = Date.now();
      return answer(r.text, r.isError);
    } catch (e: any) {
      return { error: { code: ERR.internal, message: e?.message || String(e) } };
    }
  }
}
