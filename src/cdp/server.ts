import { closeScreenshotRenderer } from '../engine/screenshot-renderer.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import { createServer } from '../network/http-server.js';
import { createRequire } from 'node:module';
import type { WebSocketServer, WebSocket } from 'ws';
import { MemoraBrowser } from '../engine/browser.js';
import { CDPDispatcher, BROWSER_SESSION, newConnection } from './dispatcher.js';
import { CDPRequest, CDPResponse, CDPEvent } from '../types/index.js';
import { ChallengeDetectedError } from '../challenge/errors.js';
import { ChallengeCooldownError } from '../challenge/cooldown.js';
import { FirewallBlockedError } from '../firewall/errors.js';
import { BodyTooLargeError, MAX_BODY_BYTES, bindAddress, isForeignHost, readBody, sameSecret, urlHost, isCrossSiteBrowserRequest, resolveSessionPath, SessionPathError } from '../network/server-guard.js';
import { ORBIS_VERSION } from '../version.js';
import { MemoryLimitError, health, renderMetrics, startMetrics } from '../engine/metrics.js';
import type { OrbisPage } from '../engine/page.js';
import type { OrbisContext } from '../engine/context.js';

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const body = await readBody(req);
  if (!body.trim()) return {};
  try {
    return JSON.parse(body);
  } catch (err: any) {
    throw new Error(`Invalid JSON body: ${err.message}`);
  }
}

// Challenge errors get their own status and a machine-readable body instead of a generic 500:
// stop mode → 409, host in cooldown → 429 with Retry-After, firewall domain rule → 403
function challengeErrorResponse(err: any): { status: number; headers: Record<string, string>; body: any } | null {
  if (err instanceof FirewallBlockedError) {
    return {
      status: 403,
      headers: {},
      body: { error: err.message, code: err.code, rule: err.rule, url: err.details.url },
    };
  }
  if (err instanceof ChallengeDetectedError) {
    return {
      status: 409,
      headers: {},
      body: { error: err.message, code: err.code, challenge: err.signal, cooldownSec: err.cooldownSec },
    };
  }
  if (err instanceof ChallengeCooldownError) {
    return {
      status: 429,
      headers: { 'Retry-After': String(err.remainingSec) },
      body: { error: err.message, code: err.code, host: err.host, remainingSec: err.remainingSec, challenge: err.signal },
    };
  }
  return null;
}

function methodNotAllowed(res: http.ServerResponse, allow: string): void {
  res.writeHead(405, { Allow: allow });
  res.end(JSON.stringify({ error: 'Method not allowed', code: 'ERR_METHOD_NOT_ALLOWED' }));
}

interface HttpSession { id: string; context: OrbisContext; lastUsed: number }

export class CDPServer {
  private readonly sessions = new Map<string, HttpSession>();
  private readonly maxSessions: number;
  private readonly sessionIdleMs: number;
  private reaper?: ReturnType<typeof setInterval>;
  private browser: MemoraBrowser;
  private httpServer: http.Server;
  private wss: WebSocketServer;
  private dispatcher: CDPDispatcher;
  private port: number;
  private host: string;
  public readonly apiKey?: string;
  public readonly unixSocket?: string;

  constructor(browser: MemoraBrowser) {
    this.browser = browser;
    this.port = browser.options.port || 9222;
    this.host = browser.options.host || 'localhost';
    this.apiKey = browser.options.apiKey || process.env.ORBIS_API_KEY || process.env.MEMORA_API_KEY;
    this.unixSocket = browser.options.unixSocket;
    this.maxSessions = browser.options.maxSessions ?? 16;
    this.sessionIdleMs = browser.options.sessionIdleTimeoutMs ?? 300_000;
    this.dispatcher = new CDPDispatcher(browser);

    this.httpServer = createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });

    this.wss = new (createRequire(import.meta.url)('ws').WebSocketServer)({ noServer: true });
    this.setupWebSocket();
  }

  private isFromWebPage(req: http.IncomingMessage): boolean {
    return isCrossSiteBrowserRequest(req) || (!this.apiKey && !this.unixSocket && isForeignHost(req, this.host));
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    if (!this.apiKey) return true;

    // 1. Header: x-api-key
    const headerKey = req.headers['x-api-key'];
    if (typeof headerKey === 'string' && sameSecret(headerKey.trim(), this.apiKey)) return true;

    // 2. Header: Authorization: Bearer <key>
    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string') {
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (match && sameSecret(match[1].trim(), this.apiKey)) return true;
    }

    // 3. Query params: ?apiKey=<key> or ?token=<key>
    const queryKey = url.searchParams.get('apiKey') || url.searchParams.get('token');
    if (queryKey && sameSecret(queryKey.trim(), this.apiKey)) return true;

    return false;
  }

  private targetJson(page: { id: string; url: string; title(): string }) {
    return {
      description: '',
      devtoolsFrontendUrl: `/devtools/inspector.html?ws=${this.host}:${this.port}/devtools/page/${page.id}`,
      id: page.id,
      title: page.title(),
      type: 'page',
      url: page.url,
      webSocketDebuggerUrl: `ws://${urlHost(this.host)}:${this.port}/devtools/page/${page.id}`
    };
  }

  private openSession(): HttpSession {
    const context = this.browser.newContext({ session: true });
    try { this.browser.newPage({ context }); } catch (err) { context.close(); throw err; }
    const session = { id: context.id, context, lastUsed: Date.now() };
    this.sessions.set(session.id, session);
    return session;
  }

  private closeSession(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    session.context.close();
    return true;
  }

  // The page a request is about: by id, or the session's (without a session: the default) page. A session cannot reach
  // pages of others, and its pages need its id
  private pageFor(id: string | null | undefined, session?: HttpSession) {
    let page;
    if (session) page = id ? session.context.getPage(id) : session.context.listPages()[0] ?? this.browser.newPage({ context: session.context });
    else page = id ? this.browser.getPage(id) : this.browser.defaultPage;
    if (!page || (!session && page.context?.options.session)) return undefined;
    this.browser.touchPage(page.id);
    return page;
  }

  // Errors before the answer started: without this they would end the process
  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    // An answer that fails halfway is ended, not started a second time: that would throw where nobody catches it
    const writeHead = res.writeHead.bind(res) as (...args: any[]) => http.ServerResponse;
    res.writeHead = ((...args: any[]) => (res.headersSent ? res : writeHead(...args))) as any;
    try { this.route(req, res); } catch (err: any) {
      if (res.headersSent) { res.end(); return; }
      res.writeHead(err instanceof MemoryLimitError ? 503 : 500, err instanceof MemoryLimitError ? { 'Retry-After': '5' } : {});
      res.end(JSON.stringify({ error: String(err?.message ?? err), ...(err?.code ? { code: err.code } : {}) }));
    }
  }

  private route(req: http.IncomingMessage, res: http.ServerResponse): void {
    const json = (status: number, body: unknown) => { res.writeHead(status); res.end(JSON.stringify(body, null, 2)); };
    const url = new URL(req.url || '/', `http://${urlHost(this.host)}:${this.port}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    res.setHeader('Content-Type', 'application/json');

    // Web pages open in the user's own browser must not drive the daemon (no CORS, no drive-by requests)
    if (this.isFromWebPage(req)) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'Requests from web pages are not allowed', code: 'ERR_FORBIDDEN_ORIGIN' }));
      return;
    }
    if (!this.isAuthorized(req, url)) {
      // Health checks of containers and load balancers have no key: they get the state and nothing about the server
      if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
        const h = health({ pages: 0, contexts: 0, sessions: 0, memoryLimit: this.browser.memoryLimit });
        return json(h.status, { status: h.body.status });
      }
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' });
      res.end(JSON.stringify({ error: 'Missing or wrong API key (x-api-key header, Authorization: Bearer, or ?apiKey=)', code: 'ERR_UNAUTHORIZED' }));
      return;
    }

    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
      req.resume();
      const err = new BodyTooLargeError();
      return json(err.status, { error: err.message, code: err.code });
    }

    // Requests of a session see its cookies and pages only
    let session: HttpSession | undefined;
    const sessionId = req.headers['x-orbis-session'] ?? url.searchParams.get('session');
    if (typeof sessionId === 'string' && sessionId) {
      session = this.sessions.get(sessionId);
      if (!session) return json(404, { error: `No session ${sessionId}: it was closed, or unused for too long`, code: 'ERR_UNKNOWN_SESSION' });
      session.lastUsed = Date.now();
    }

    if (pathname === '/metrics' || pathname === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET');
      const state = { pages: this.browser.activePageCount, contexts: this.browser.listContexts().length, sessions: this.sessions.size, memoryLimit: this.browser.memoryLimit };
      if (pathname === '/health') { const h = health(state); return json(h.status, h.body); }
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(renderMetrics(state));
      return;
    }

    // Sessions: POST /orbis/sessions, GET /orbis/sessions, DELETE /orbis/sessions/{id}
    if (pathname === '/orbis/sessions') {
      if (req.method === 'GET') {
        return json(200, { sessions: [...this.sessions.values()].map(s => ({ id: s.id, pages: s.context.listPages().map(p => ({ id: p.id, url: p.url })), idleSec: Math.round((Date.now() - s.lastUsed) / 1000) })) });
      }
      if (req.method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      req.resume();
      if (this.sessions.size >= this.maxSessions) return json(429, { error: `Maximum number of sessions (${this.maxSessions}) reached`, code: 'ERR_SESSION_LIMIT' });
      const created = this.openSession();
      return json(201, { sessionId: created.id, pageId: created.context.listPages()[0].id });
    }
    if (pathname.startsWith('/orbis/sessions/')) {
      if (req.method !== 'DELETE') return methodNotAllowed(res, 'DELETE');
      const closed = this.closeSession(pathname.slice('/orbis/sessions/'.length));
      return json(closed ? 200 : 404, { success: closed });
    }

    // 1. /json/version
    if (pathname === '/json/version') {
      const data = {
        Browser: 'Chrome/130.0.0.0',
        'Protocol-Version': '1.3',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
        'V8-Version': '12.8.0',
        'WebKit-Version': '537.36',
        product: `Orbis/${ORBIS_VERSION}`,
        engine: 'Memora Browser Engine (MBE)',
        website: 'https://orbis.memora.company',
        company: 'https://memora.company',
        webSocketDebuggerUrl: `ws://${urlHost(this.host)}:${this.port}/devtools/browser/memora-root`
      };
      res.writeHead(200);
      res.end(JSON.stringify(data, null, 2));
      return;
    }

    // 2. /json/list or /json
    if (pathname === '/json/list' || pathname === '/json') {
      const pages = session ? session.context.listPages() : this.browser.listPages().filter(p => !p.context?.options.session);
      const list = pages.map(p => ({
        description: '',
        devtoolsFrontendUrl: `/devtools/inspector.html?ws=${this.host}:${this.port}/devtools/page/${p.id}`,
        id: p.id,
        title: p.title(),
        type: 'page',
        url: p.url,
        webSocketDebuggerUrl: `ws://${urlHost(this.host)}:${this.port}/devtools/page/${p.id}`
      }));
      res.writeHead(200);
      res.end(JSON.stringify(list, null, 2));
      return;
    }

    // 3. /json/new
    if (pathname === '/json/new') {
      if (req.method !== 'GET' && req.method !== 'PUT') return methodNotAllowed(res, 'GET, PUT');
      // Chrome format: /json/new?https://example.com ; also ?url=<encoded>
      const rawQuery = url.search.slice(1);
      let target = url.searchParams.has('url') && /^url=/.test(rawQuery) ? url.searchParams.get('url') || '' : rawQuery;
      if (target && !/^[a-z][a-z0-9+.-]*:/i.test(target)) {
        try { target = decodeURIComponent(target); } catch { /* keep raw */ }
      }
      const page = this.browser.newPage(session && { context: session.context });
      const answer = () => {
        res.writeHead(200);
        res.end(JSON.stringify(this.targetJson(page), null, 2));
      };
      if (!target || target === 'about:blank') {
        answer();
        return;
      }
      page.goto(target).then(answer, (err: any) => {
        const ch = challengeErrorResponse(err);
        if (ch) {
          res.writeHead(ch.status, ch.headers);
          res.end(JSON.stringify(ch.body, null, 2));
          return;
        }
        // As in Chrome, the tab exists even if the load failed
        answer();
      });
      return;
    }

    // 4. /json/close/{id}
    if (pathname.startsWith('/json/close/')) {
      const targetId = pathname.replace('/json/close/', '');
      const closed = this.pageFor(targetId, session) ? this.browser.closePage(targetId) : false;
      res.writeHead(200);
      res.end(JSON.stringify({ success: closed }));
      return;
    }

    // 5. Agentic Endpoint: /orbis/snapshot & /memora/snapshot (Instant LLM distill view)
    if (pathname === '/orbis/snapshot' || pathname === '/memora/snapshot') {
      const targetId = url.searchParams.get('id');
      const page = this.pageFor(targetId, session);
      if (!page) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Page not found' }));
        return;
      }
      const focusSelector = url.searchParams.get('focus') || url.searchParams.get('focusSelector') || undefined;
      const excludeRaw = url.searchParams.get('exclude') || url.searchParams.get('excludeSelectors');
      const excludeSelectors = excludeRaw ? excludeRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
      const format = url.searchParams.get('format');

      if (format === 'markdown') {
        res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
        res.end(page.getMarkdown({ focusSelector, excludeSelectors }));
        return;
      }

      res.writeHead(200);
      res.end(JSON.stringify({ ...page.getSemanticSnapshot({ focusSelector, excludeSelectors }), challenge: page.lastChallenge }, null, 2));
      return;
    }

    // 6. Agentic Endpoint: /orbis/diff & /memora/diff (State comparison)
    if (pathname === '/orbis/diff' || pathname === '/memora/diff') {
      const targetId = url.searchParams.get('id');
      const page = this.pageFor(targetId, session);
      if (!page) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Page not found' }));
        return;
      }

      if (req.method === 'POST') {
        readJsonBody(req).then(body => {
          const diff = page.diff(body.previousSnapshot, {
            focusSelector: body.focusSelector,
            excludeSelectors: body.excludeSelectors
          });
          res.writeHead(200);
          res.end(JSON.stringify({ diff, currentSnapshot: page.lastSnapshot }, null, 2));
        }).catch(err => {
          res.writeHead(400);
          res.end(JSON.stringify({ error: err.message }));
        });
      } else {
        const focusSelector = url.searchParams.get('focus') || url.searchParams.get('focusSelector') || undefined;
        const excludeRaw = url.searchParams.get('exclude') || url.searchParams.get('excludeSelectors');
        const excludeSelectors = excludeRaw ? excludeRaw.split(',').map(s => s.trim()).filter(Boolean) : undefined;
        const diff = page.diff(undefined, { focusSelector, excludeSelectors });
        res.writeHead(200);
        res.end(JSON.stringify({ diff, currentSnapshot: page.lastSnapshot }, null, 2));
      }
      return;
    }

    // 7. Agentic Endpoint: /orbis/fill-form & /memora/fill-form (Atomic multi-field form population)
    if (pathname === '/orbis/fill-form' || pathname === '/memora/fill-form') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      readJsonBody(req).then(async body => {
        const targetId = body.id || url.searchParams.get('id');
        const page = this.pageFor(targetId, session);
        if (!page) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Page not found' }));
          return;
        }
        if (!body.fields || typeof body.fields !== 'object') {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Missing or invalid "fields" object' }));
          return;
        }
        try {
          const fillResult = await page.fillForm({
            fields: body.fields,
            submit: body.submit ?? body.submitActionId ?? false,
            steps: body.steps
          });
          res.writeHead(200);
          res.end(JSON.stringify({ ...fillResult, challenge: page.lastChallenge, snapshot: page.getSemanticSnapshot() }, null, 2));
        } catch (err: any) {
          const ch = challengeErrorResponse(err);
          if (ch) {
            res.writeHead(ch.status, ch.headers);
            res.end(JSON.stringify(ch.body, null, 2));
            return;
          }
          res.writeHead(500);
          res.end(JSON.stringify({ error: err.message || String(err) }));
        }
      }).catch(err => {
        res.writeHead(400);
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // Agentic Endpoint: /orbis/select-option (Python select_option)
    if (pathname === '/orbis/select-option' || pathname === '/memora/select-option') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      readJsonBody(req).then(body => {
        const targetId = body.id || url.searchParams.get('id');
        const page = this.pageFor(targetId, session);
        if (!page) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Page not found' }));
          return;
        }
        if (!body.target || body.value === undefined) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Expected "target" and "value"' }));
          return;
        }
        const success = page.selectDropdownOption(String(body.target), String(body.value));
        res.writeHead(success ? 200 : 404);
        res.end(JSON.stringify({ success, url: page.url, snapshot: page.peekSemanticSnapshot() }, null, 2));
      }).catch(err => {
        res.writeHead(400);
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 8. Agentic Endpoint: /orbis/act & /memora/act (Direct action by @actionId or selector)
    if (pathname === '/orbis/act' || pathname === '/memora/act') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      readJsonBody(req).then(async body => {
        const targetId = body.id || url.searchParams.get('id');
        const page = this.pageFor(targetId, session);
        if (!page) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Page not found' }));
          return;
        }
        const actionId = body.actionId || body.target;
        if (!actionId) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Missing actionId or target' }));
          return;
        }
        let success = false;
        if (body.type === 'type' && body.text !== undefined) {
          success = page.type(actionId, body.text);
        } else {
          success = await page.click(actionId);
        }
        res.writeHead(200);
        // peek: the caller's next /orbis/diff must still compare against the state before this action
        res.end(JSON.stringify({ success, url: page.url, snapshot: page.peekSemanticSnapshot() }, null, 2));
      }).catch(err => {
        res.writeHead(400);
        res.end(JSON.stringify({ error: err.message }));
      });
      return;
    }

    // 9. Agentic Endpoint: /orbis/session & /memora/session (Save / load / export session)
    if (pathname === '/orbis/session' || pathname === '/memora/session') {
      if (req.method !== 'GET' && req.method !== 'POST') return methodNotAllowed(res, 'GET, POST');
      const targetId = url.searchParams.get('id');
      const page = this.pageFor(targetId, session);
      if (!page) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Page not found' }));
        return;
      }

      if (req.method === 'GET') {
        res.writeHead(200);
        res.end(JSON.stringify(page.dumpSession(), null, 2));
      } else if (req.method === 'POST') {
        readJsonBody(req).then(body => {
          if (body.filePath) {
            page.loadSession(resolveSessionPath(body.filePath));
            res.writeHead(200);
            res.end(JSON.stringify({ success: true, url: page.url }));
          } else if (body.session) {
            page.restoreSession(body.session);
            res.writeHead(200);
            res.end(JSON.stringify({ success: true, url: page.url }));
          } else {
            res.writeHead(400);
            res.end(JSON.stringify({ error: 'Expected "filePath" or "session" in request body' }));
          }
        }).catch(err => {
          res.writeHead(err instanceof SessionPathError ? 403 : 400);
          res.end(JSON.stringify(err instanceof SessionPathError ? { error: err.message, code: err.code } : { error: err.message }));
        });
      }
      return;
    }

    if (pathname === '/orbis/session/save' || pathname === '/memora/session/save') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST');
      readJsonBody(req).then(body => {
        const targetId = body.id || url.searchParams.get('id');
        const page = this.pageFor(targetId, session);
        if (!page) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Page not found' }));
          return;
        }
        if (!body.filePath) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: 'Missing "filePath"' }));
          return;
        }
        page.saveSession(resolveSessionPath(body.filePath));
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, filePath: body.filePath }));
      }).catch(err => {
        res.writeHead(err instanceof SessionPathError ? 403 : 400);
        res.end(JSON.stringify(err instanceof SessionPathError ? { error: err.message, code: err.code } : { error: err.message }));
      });
      return;
    }

    // 10. Agentic Endpoint: /orbis/goto & /memora/goto?url=...
    if (pathname === '/orbis/goto' || pathname === '/memora/goto') {
      const targetUrl = url.searchParams.get('url');
      if (!targetUrl) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Missing url parameter' }));
        return;
      }
      const targetId = url.searchParams.get('id');
      const page = this.pageFor(targetId, session);
      if (!page) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Page not found' }));
        return;
      }
      page.goto(targetUrl).then(result => {
        res.writeHead(200);
        res.end(JSON.stringify({
          ...result,
          challenge: page.lastChallenge,
          challengeCooldownSec: page.lastChallengeCooldownSec,
          snapshot: page.getSemanticSnapshot()
        }, null, 2));
      }).catch(err => {
        const ch = challengeErrorResponse(err);
        if (ch) {
          res.writeHead(ch.status, ch.headers);
          res.end(JSON.stringify(ch.body, null, 2));
          return;
        }
        res.writeHead(500);
        res.end(JSON.stringify({ error: String(err) }));
      });
      return;
    }

    // 11. Memory & Lifecycle Endpoints: /orbis/memory & /memora/memory
    if (pathname === '/orbis/memory' || pathname === '/memora/memory') {
      res.writeHead(200);
      res.end(JSON.stringify(this.browser.getMemoryStats(), null, 2));
      return;
    }

    // 12. Garbage Collection & Recyling: /orbis/gc, /memora/gc, /orbis/recycle
    if (pathname === '/orbis/gc' || pathname === '/memora/gc' || pathname === '/orbis/recycle') {
      this.browser.recycle();
      res.writeHead(200);
      res.end(JSON.stringify({ success: true, message: 'Browser memory recycled and garbage collection triggered', memory: this.browser.getMemoryStats() }, null, 2));
      return;
    }

    // Fallback 404
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private setupWebSocket(): void {
    this.httpServer.on('upgrade', (request, socket, head) => {
      socket.on('error', () => { /* the client went away */ });
      let url: URL;
      try { url = new URL(request.url || '/', `http://${urlHost(this.host)}:${this.port}`); } catch { socket.destroy(); return; }
      if (this.isFromWebPage(request) || !this.isAuthorized(request, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        socket.destroy();
        return;
      }
      if (url.pathname.startsWith('/devtools/')) {
        this.wss.handleUpgrade(request, socket, head, (ws) => {
          this.wss.emit('connection', ws, request);
        });
      } else {
        socket.destroy();
      }
    });

    this.wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
      const url = new URL(req.url || '/', `http://${urlHost(this.host)}:${this.port}`);
      // Broken frames and lost connections; 'close' follows
      ws.on('error', () => {});
      let targetPage: OrbisPage;
      try { targetPage = this.browser.defaultPage; } catch (err: any) {
        // No room for a page
        ws.close(1013, String(err?.message ?? err).slice(0, 120));
        return;
      }

      // Check if connection is for a specific page id
      const match = url.pathname.match(/\/devtools\/page\/([a-zA-Z0-9-]+)/);
      if (match && match[1]) {
        const found = this.browser.getPage(match[1]);
        if (found) targetPage = found;
      }

      const conn = newConnection();
      ws.on('close', () => {
        for (const fn of conn.cleanups) {
          try { fn(); } catch {}
        }
      });

      const emitEvent = (event: CDPEvent) => {
        if (ws.readyState === ws.OPEN) {
          if (process.env.DEBUG_CDP) {
            console.log('[CDP EVENT]', event.method, event.sessionId || '');
          }
          ws.send(JSON.stringify(event));
        }
      };

      ws.on('message', async (data: string | Buffer) => {
        try {
          const req = JSON.parse(data.toString()) as CDPRequest;
          if (process.env.DEBUG_CDP) {
            console.log('[CDP IN]', req.id, req.method, req.sessionId || '');
          }
          let sessionPage = targetPage;
          // Sessions are page ids (auto-attach) or ids handed out by attachToTarget / attachToBrowserTarget
          const alias = req.sessionId ? conn.sessions.get(req.sessionId) : undefined;
          const browserSession = alias === BROWSER_SESSION;
          if (req.sessionId && !browserSession) {
            const found = this.browser.getPage(alias || req.sessionId);
            if (!found) {
              // Session of a closed (or never attached) target, as Chrome reports it
              if (ws.readyState === ws.OPEN) {
                ws.send(JSON.stringify({
                  id: req.id,
                  sessionId: req.sessionId,
                  error: { code: -32001, message: `Session with given id not found: ${req.sessionId}` },
                }));
              }
              return;
            }
            sessionPage = found;
          }
          if (!browserSession) this.browser.touchPage(sessionPage.id);

          const sessionEmit = (event: CDPEvent) => {
            // A browser-level session receives every event it causes, Target.* included (as in Chrome)
            if (req.sessionId && !event.sessionId && (browserSession || !event.method.startsWith('Target.'))) {
              event.sessionId = req.sessionId;
            }
            emitEvent(event);
          };

          const response = await this.dispatcher.dispatch(browserSession ? { ...req, sessionId: undefined } : req, sessionPage, sessionEmit, conn);
          if (browserSession) response.sessionId = req.sessionId;
          if (process.env.DEBUG_CDP) {
            console.log('[CDP OUT]', response.id, response.sessionId || '');
          }
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify(response));
          }
        } catch (err: any) {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({
              id: -1,
              error: { code: -32700, message: 'Parse error: ' + err.message }
            }));
          }
        }
      });
    });
  }

  public async start(): Promise<void> {
    startMetrics();
    if (this.sessionIdleMs > 0) this.reaper = setInterval(() => {
      for (const s of [...this.sessions.values()]) if (Date.now() - s.lastUsed > this.sessionIdleMs) this.closeSession(s.id);
    }, Math.max(100, Math.min(30_000, this.sessionIdleMs / 2))).unref();
    return new Promise((resolve, reject) => {
      this.httpServer.on('error', reject);
      if (this.unixSocket) {
        let sockPath = this.unixSocket;
        if (process.platform === 'win32' && !sockPath.startsWith('\\\\.\\pipe\\') && !sockPath.startsWith('\\\\?\\pipe\\')) {
          const pipeName = path.basename(sockPath).replace(/[^a-zA-Z0-9_.-]/g, '_');
          sockPath = `\\\\.\\pipe\\${pipeName}`;
          process.stderr.write(`[Orbis] Windows IPC: mapped socket "${this.unixSocket}" to Named Pipe "${sockPath}"\n`);
        } else if (process.platform !== 'win32') {
          try {
            fs.mkdirSync(path.dirname(sockPath), { recursive: true });
            if (fs.existsSync(sockPath)) {
              fs.unlinkSync(sockPath);
            }
          } catch {}
        }
        this.httpServer.listen(sockPath, () => {
          resolve();
        });
      } else {
        this.httpServer.listen(this.port, bindAddress(this.host), () => {
          resolve();
        });
      }
    });
  }

  public isListening(): boolean {
    return this.httpServer.listening;
  }

  public stop(): Promise<void> {
    void closeScreenshotRenderer();
    clearInterval(this.reaper);
    for (const id of [...this.sessions.keys()]) this.closeSession(id);
    return new Promise((resolve) => {
      this.wss.close(() => {
        this.httpServer.close(() => {
          if (this.unixSocket && process.platform !== 'win32') {
            try {
              if (fs.existsSync(this.unixSocket)) fs.unlinkSync(this.unixSocket);
            } catch {}
          }
          resolve();
        });
        this.httpServer.closeAllConnections();
      });
      // wss.close() only stops new connections and then waits for the clients to leave
      for (const client of this.wss.clients) client.terminate();
    });
  }

  public close(): Promise<void> {
    return this.stop();
  }
}
