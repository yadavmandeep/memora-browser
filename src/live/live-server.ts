// Live view: a loopback-only HTTP server that streams the agent's tab to a browser (MJPEG) so a person can
// watch, and optionally take over mouse and keyboard (Chrome). Access needs a random per-session token;
// the Host check stops DNS-rebinding pages from reaching it through a hostname that resolves to 127.0.0.1.
import crypto from 'node:crypto';
import type http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from '../network/http-server.js';
import type { AddressInfo } from 'node:net';
import type { Frame, FrameHub } from './frames.js';

export interface LiveViewOptions {
  port?: number;                 // default 0 (any free port)
  takeover?: boolean;            // accept input from the viewer (Chrome only)
  token?: string;                // default: 32 random bytes, base64url
  title?: string;
  status?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
}

const BOUNDARY = 'orbisframe';

function viewerHtml(token: string, takeover: boolean, title: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta name="referrer" content="no-referrer">
<style>
  body { margin: 0; background: #111; color: #ddd; font: 13px system-ui, sans-serif; }
  header { padding: 6px 10px; display: flex; gap: 12px; align-items: center; }
  #url { opacity: .8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
  #view { display: block; max-width: 100vw; max-height: calc(100vh - 32px); margin: 0 auto; outline: none; ${takeover ? 'cursor: crosshair;' : ''} }
</style></head><body>
<header><strong>Orbis live</strong><span id="url"></span><span>${takeover ? 'take-over on: click the view to control' : 'view only'}</span></header>
<img id="view" tabindex="0" alt="live view" src="stream?token=${encodeURIComponent(token)}">
<script>
  const token = ${JSON.stringify(token)};
  const img = document.getElementById('view');
  let size = { width: 0, height: 0 };
  async function poll() {
    try {
      const s = await (await fetch('status?token=' + encodeURIComponent(token))).json();
      document.getElementById('url').textContent = s.url || '';
      if (s.width) size = { width: s.width, height: s.height };
    } catch (e) {}
    setTimeout(poll, 1000);
  }
  poll();
  ${takeover ? `
  const send = (body) => fetch('input?token=' + encodeURIComponent(token), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const point = (e) => {
    const r = img.getBoundingClientRect();
    const w = size.width || img.naturalWidth, h = size.height || img.naturalHeight;
    return { x: (e.clientX - r.left) * w / r.width, y: (e.clientY - r.top) * h / r.height };
  };
  const btn = (b) => (b === 2 ? 'right' : b === 1 ? 'middle' : 'left');
  img.addEventListener('mousedown', (e) => { e.preventDefault(); img.focus(); send({ type: 'mousePressed', ...point(e), button: btn(e.button), clickCount: e.detail || 1 }); });
  img.addEventListener('mouseup', (e) => send({ type: 'mouseReleased', ...point(e), button: btn(e.button), clickCount: e.detail || 1 }));
  img.addEventListener('wheel', (e) => { e.preventDefault(); send({ type: 'mouseWheel', ...point(e), deltaX: e.deltaX, deltaY: e.deltaY }); }, { passive: false });
  img.addEventListener('contextmenu', (e) => e.preventDefault());
  img.addEventListener('keydown', (e) => { e.preventDefault(); send({ type: 'keyDown', key: e.key, code: e.code, text: e.key.length === 1 ? e.key : undefined }); });
  img.addEventListener('keyup', (e) => { e.preventDefault(); send({ type: 'keyUp', key: e.key, code: e.code }); });` : ''}
</script></body></html>`;
}

export interface InputEvent {
  type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel' | 'keyDown' | 'keyUp';
  x?: number; y?: number; button?: 'left' | 'middle' | 'right' | 'none'; clickCount?: number;
  deltaX?: number; deltaY?: number;
  key?: string; code?: string; text?: string;
}

// Maps viewer events to CDP Input.* parameters
export function toCdpInput(e: InputEvent): { method: string; params: Record<string, unknown> } {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  if (e.type === 'keyDown' || e.type === 'keyUp') {
    const key = typeof e.key === 'string' ? e.key.slice(0, 32) : '';
    const text = e.type === 'keyDown' && typeof e.text === 'string' && e.text.length === 1 ? e.text : undefined;
    // 'keyDown' with text inserts the character; without it only fires the key events
    return { method: 'Input.dispatchKeyEvent', params: { type: text ? 'keyDown' : e.type === 'keyDown' ? 'rawKeyDown' : 'keyUp', key, code: typeof e.code === 'string' ? e.code.slice(0, 32) : undefined, ...(text ? { text } : {}) } };
  }
  if (!['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'].includes(e.type)) throw new Error('unknown input type');
  return {
    method: 'Input.dispatchMouseEvent',
    params: {
      type: e.type, x: num(e.x), y: num(e.y),
      button: e.type === 'mouseMoved' || e.type === 'mouseWheel' ? 'none' : (['left', 'middle', 'right'].includes(String(e.button)) ? e.button : 'left'),
      clickCount: Math.max(0, Math.min(3, Math.floor(num(e.clickCount) || (e.type === 'mousePressed' || e.type === 'mouseReleased' ? 1 : 0)))),
      ...(e.type === 'mouseWheel' ? { deltaX: num(e.deltaX), deltaY: num(e.deltaY) } : {}),
    },
  };
}

export class LiveViewServer {
  readonly token: string;
  private server: http.Server | null = null;
  private clients = new Set<ServerResponse>();
  private unsubscribe: (() => Promise<void>) | null = null;
  private port = 0;
  inputEvents = 0;

  constructor(private readonly hub: FrameHub, private readonly opts: LiveViewOptions = {}) {
    this.token = opts.token ?? crypto.randomBytes(32).toString('base64url');
  }

  get url(): string { return `http://127.0.0.1:${this.port}/?token=${encodeURIComponent(this.token)}`; }
  get listening(): boolean { return !!this.server; }
  get viewers(): number { return this.clients.size; }
  get takeover(): boolean { return !!this.opts.takeover && !!this.hub.source.input; }

  async start(): Promise<string> {
    if (this.server) return this.url;
    const server = createServer((req, res) => { this.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500).end(); else res.end(); }); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.unsubscribe = await this.hub.subscribe((f) => this.broadcast(f));
    return this.url;
  }

  async stop(): Promise<void> {
    for (const c of this.clients) c.end();
    this.clients.clear();
    await this.unsubscribe?.();
    this.unsubscribe = null;
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections?.(); });
  }

  private authorized(req: IncomingMessage, url: URL): boolean {
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}` && host !== `[::1]:${this.port}`) return false;
    const auth = String(req.headers.authorization || '');
    const given = url.searchParams.get('token') ?? (auth.startsWith('Bearer ') ? auth.slice(7) : '');
    const a = Buffer.from(given), b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  private writeFrame(res: ServerResponse, f: Frame): void {
    res.write(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${f.data.length}\r\n\r\n`);
    res.write(f.data);
    res.write('\r\n');
  }

  private broadcast(f: Frame): void {
    for (const c of this.clients) this.writeFrame(c, f);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const common = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' };
    if (!this.authorized(req, url)) { res.writeHead(403, { ...common, 'Content-Type': 'text/plain' }).end('forbidden'); return; }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { ...common, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'" });
      res.end(viewerHtml(this.token, this.takeover, this.opts.title || 'Orbis live view'));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/stream') {
      res.writeHead(200, { ...common, 'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`, Connection: 'close' });
      this.clients.add(res);
      if (this.hub.latest) this.writeFrame(res, this.hub.latest);
      req.on('close', () => this.clients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/frame.jpg') {
      if (!this.hub.latest) { res.writeHead(204, common).end(); return; }
      res.writeHead(200, { ...common, 'Content-Type': 'image/jpeg' }).end(this.hub.latest.data);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/status') {
      const extra = (await this.opts.status?.()) ?? {};
      const f = this.hub.latest;
      res.writeHead(200, { ...common, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...extra, takeover: this.takeover, viewers: this.clients.size, width: f?.width, height: f?.height, lastFrameAt: f?.timestamp }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/input') {
      // JSON content type forces a CORS preflight for cross-site senders, which this server never answers
      if (!this.takeover) { res.writeHead(409, common).end('take-over is off'); return; }
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) { res.writeHead(415, common).end(); return; }
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 65536) { res.writeHead(413, common).end(); return; } }
      let cmd: { method: string; params: Record<string, unknown> };
      try { cmd = toCdpInput(JSON.parse(body)); } catch { res.writeHead(400, common).end(); return; }
      await this.hub.source.input!.send(cmd.method, cmd.params);
      this.inputEvents++;
      res.writeHead(204, common).end();
      return;
    }
    res.writeHead(404, common).end();
  }
}
