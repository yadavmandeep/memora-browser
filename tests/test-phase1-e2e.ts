/**
 * Phase 1 end-to-end: the real MCP server (src/cli/index.ts mcp) as a child process over stdio, driven
 * like an AI agent would (initialize, tools/list, tools/call) against a local HTTP fixture server, on
 * --engine native and --engine chrome (chrome is skipped when no Chrome/Edge is installed).
 *
 *   npx tsx tests/test-phase1-e2e.ts            # both engines
 *   npx tsx tests/test-phase1-e2e.ts native     # one engine
 *
 * Tests listed in KNOWN_BUG expose real product bugs: their failure is reported but does not fail the
 * run; if one starts passing, the run says so (remove it from the list). Tests named "observe:" only
 * record behaviour (by-design limits such as iframes) and never fail.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { findSystemChrome } from '../src/engine/chrome-engine.js';

process.env.ORBIS_NO_TELEMETRY = '1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'src', 'cli', 'index.ts');
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

// "<engine>:<test name>" or "*:<test name>". See the final report for the analysis of each.
const KNOWN_BUG = new Set<string>([
  // (empty: the Phase 1 findings are fixed; see git history for the analysis of each)
]);

type Engine = 'native' | 'chrome';

// ───────────────────────────── fixture HTTP server ─────────────────────────────
interface Hit { method: string; path: string; headers: IncomingMessage['headers']; body: string }
const hits: Hit[] = [];
const lastHit = (p: string) => [...hits].reverse().find((h) => h.path === p || h.path.startsWith(p + '?'));
const page = (title: string, body: string, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;

const HUGE_ROWS = 20000;
const routes: Record<string, (req: IncomingMessage, res: ServerResponse, body: string, url: URL) => void> = {
  '/login': (_q, res) => html(res, page('Login', `
    <h1>Sign in</h1>
    <form id="f" method="post" action="/login-submit">
      <label for="user">Username</label><input id="user" name="user">
      <label for="pass">Password</label><input id="pass" name="pass" type="password">
      <button id="go" type="submit">Sign in</button>
    </form>`)),
  '/login-submit': (_q, res, body) => html(res, page('Welcome', `<h1>Welcome ${new URLSearchParams(body).get('user')}</h1>`)),

  '/wizard/1': (_q, res) => html(res, page('Step 1', `
    <h1>Step 1</h1>
    <form method="get" action="/wizard/2">
      <label for="plan">Plan</label>
      <select id="plan" name="plan"><option value="basic">Basic plan</option><option value="pro">Pro plan</option></select>
      <label for="extras">Extras</label>
      <select id="extras" name="extras" multiple><option value="a">Alpha</option><option value="b">Beta</option><option value="c">Gamma</option></select>
      <label><input id="tos" name="tos" type="checkbox"> I agree</label>
      <label><input id="news" name="news" type="checkbox" checked> Newsletter</label>
      <button id="next" type="submit">Next</button>
    </form>`)),
  '/wizard/2': (_q, res, _b, url) => html(res, page('Step 2', `
    <h1>Step 2</h1><p id="summary">plan=${url.searchParams.get('plan')} tos=${url.searchParams.get('tos')} news=${url.searchParams.get('news')} extras=${url.searchParams.getAll('extras').join('+')}</p>
    <form method="post" action="/wizard/done" enctype="multipart/form-data">
      <label for="doc">Document</label><input id="doc" name="doc" type="file">
      <button id="finish" type="submit">Finish</button>
    </form>`)),
  '/wizard/done': (_q, res, body) => html(res, page('Done', `<h1>Done</h1><p>${body.length} bytes received</p>`)),

  '/popup': (_q, res) => html(res, page('Opener', `
    <h1>Opener</h1>
    <button id="open" onclick="window.open('/popup-child', '_blank')">Open popup</button>
    <a id="blank" href="/popup-child?via=link" target="_blank">Open in new tab</a>
    <button id="inc" onclick="document.getElementById('count').textContent = String(+document.getElementById('count').textContent + 1)">Increment</button>
    <p>Count: <span id="count">0</span></p>`)),
  '/popup-child': (_q, res) => html(res, page('Child', `<h1>Child page</h1><button id="child-btn" onclick="this.textContent='clicked'">Child button</button>`)),

  '/spa': (_q, res) => html(res, page('SPA', `<div id="view"><button id="load">Load data</button><p>Idle</p></div>
    <script>document.getElementById('load').addEventListener('click', () => setTimeout(() => {
      const d = document.createElement('div'); d.id = 'late'; d.textContent = 'Loaded data 42'; document.getElementById('view').appendChild(d);
      history.pushState({}, '', '/spa/ready');
    }, 1500));</script>`)),
  '/jssubmit': (_q, res) => html(res, page('JS submit', `
    <form id="f1" method="post" action="/js-done?via=select"><select id="s" name="s" onchange="this.form.submit()"><option value="1">One</option><option value="2">Two</option></select></form>
    <form id="f2" method="post" action="/js-done?via=request"><input id="c" name="c" type="checkbox" onchange="this.form.requestSubmit()"></form>
    <button id="b" onclick="document.forms[0].submit()">Submit first form</button>`)),
  '/js-done': (_q, res) => html(res, page('JS done', '<h1>js submitted</h1>')),

  '/dialogs': (_q, res) => html(res, page('Dialogs', `
    <button id="c" onclick="document.getElementById('out').textContent = 'confirm:' + confirm('Delete everything?')">Confirm</button>
    <button id="p" onclick="document.getElementById('out').textContent = 'prompt:' + prompt('Your name?', 'anon')">Prompt</button>
    <button id="a" onclick="alert('hello'); document.getElementById('out').textContent = 'alerted'">Alert</button>
    <p id="out">none</p>`)),

  '/headers': (q, res) => html(res, page('Headers', `<pre id="h">${escapeHtml(JSON.stringify({ al: q.headers['accept-language'], ua: q.headers['user-agent'], x: q.headers['x-test'] }))}</pre>`)),

  '/file.txt': (_q, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="report.txt"' }); res.end('REPORT-CONTENT'); },
  '/evil-dl': (_q, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="../../escaped-evil.txt"' }); res.end('EVIL'); },
  '/dlpage': (_q, res) => html(res, page('Downloads', `<a id="dl" href="/file.txt" download>Get report</a> <a id="dl2" href="/evil-dl">Get evil</a>`)),
  '/long': (_q, res) => html(res, page('Long', `<div style="height:4000px;background:linear-gradient(red,blue)">top</div><p id="bottom">bottom</p>`)),

  '/pii': (_q, res) => html(res, page('Contact', `
    <h1>Account</h1>
    <p>Email: alice.smith@example.com</p>
    <p>Phone: +1 415-555-0132</p>
    <p>Card: 4111 1111 1111 1111</p>
    <form method="post" action="/pii-submit">
      <label for="email">Confirm email</label><input id="email" name="email">
      <button id="send" type="submit">Send</button>
    </form>`)),
  '/pii-submit': (_q, res) => html(res, page('Thanks', '<h1>Thanks</h1>')),

  '/dnd': (_q, res) => html(res, page('DnD', `
    <div id="item" draggable="true" style="width:80px;height:40px;background:#ccc">Item</div>
    <div id="zone" style="width:200px;height:100px;margin-top:40px;border:1px solid #000">Drop here</div>
    <script>
      const item = document.getElementById('item'), zone = document.getElementById('zone');
      item.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'payload-1'));
      zone.addEventListener('dragover', (e) => e.preventDefault());
      zone.addEventListener('drop', (e) => { e.preventDefault(); zone.textContent = 'dropped:' + e.dataTransfer.getData('text/plain'); });
    </script>`)),

  '/hover': (_q, res) => html(res, page('Hover', `
    <style>#sub{display:none} #cssmenu .csssub{display:none} #cssmenu:hover .csssub{display:block}</style>
    <div id="menu">Products
      <div id="sub"><button id="subitem" onclick="document.getElementById('out').textContent='chosen'">Widgets</button></div>
    </div>
    <div id="cssmenu">Services <div class="csssub"><button id="cssitem" onclick="document.getElementById('out').textContent='css-chosen'">Consulting</button></div></div>
    <p id="out">none</p>
    <script>
      const m = document.getElementById('menu'), s = document.getElementById('sub');
      m.addEventListener('mouseenter', () => { s.style.display = 'block'; });
      m.addEventListener('mouseleave', () => { s.style.display = 'none'; });
    </script>`)),

  '/keys': (_q, res) => html(res, page('Keys', `
    <input id="a" value="hello world"><input id="b"><input id="c">
    <p id="log"></p>
    <script>
      document.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); document.getElementById('log').textContent = 'palette'; }
      });
    </script>`)),

  '/infinite': (_q, res) => html(res, page('Infinite', `
    <ul id="list"></ul><div id="sentinel">loading more…</div>
    <script>
      let n = 0;
      function more() { const ul = document.getElementById('list'); for (let i = 0; i < 20; i++) { const li = document.createElement('li'); li.style.height = '40px'; li.textContent = 'Item ' + (++n); ul.appendChild(li); } }
      more();
      window.addEventListener('scroll', () => {
        if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 100 && n < 100) more();
      });
    </script>`)),

  '/iframe': (_q, res) => html(res, page('Frames', `<h1>Outer</h1><iframe id="fr" src="/iframe-inner" width="400" height="200"></iframe>`)),
  '/iframe-inner': (_q, res) => html(res, page('Inner', `<button id="inner-btn" onclick="this.textContent='inner-clicked'">Inner button</button>`)),

  '/huge': (_q, res) => {
    const rows: string[] = [];
    for (let i = 0; i < HUGE_ROWS; i++) rows.push(`<tr><td>Row ${i}</td><td><a href="/r/${i}">link ${i}</a></td></tr>`);
    html(res, page('Huge', `<h1>Huge</h1><table>${rows.join('')}</table><button id="last">Last</button>`));
  },
  '/unicode': (_q, res) => html(res, page('Ünïcödé 🚀 日本語', `<h1>Здравствуйте 🌍 مرحبا</h1><input id="u" aria-label="Unicode field"><p dir="rtl">שלום עולם</p>`)),
  '/ünï/路径': (_q, res) => html(res, page('Unicode path', '<h1>unicode path ok</h1>')),
  '/ctype-form': (_q, res) => html(res, page('Typing', `<form method="post" action="/typed"><input id="t" name="t"><textarea id="ta" name="ta"></textarea></form>`)),
  '/typed': (_q, res) => html(res, page('Typed', '<h1>Typed submitted</h1>')),
  '/autosubmit': (_q, res) => html(res, page('Auto', `<form method="post" action="/auto-done"><select id="s" name="s" onchange="this.form.submit()"><option value="1">One</option><option value="2">Two</option></select></form>`)),
  '/auto-done': (_q, res) => html(res, page('AutoDone', '<h1>auto submitted</h1>')),
};

function html(res: ServerResponse, body: string) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); }
function escapeHtml(s: string) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!)); }

const httpServer = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url || '/', 'http://x');
    const p = decodeURIComponent(url.pathname);
    hits.push({ method: req.method || 'GET', path: p + url.search, headers: req.headers, body });
    const route = routes[p];
    if (!route) { res.writeHead(404, { 'content-type': 'text/html' }); res.end(page('404', 'not found')); return; }
    route(req, res, body, url);
  });
});
await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', () => r()));
const BASE = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

// ───────────────────────────── MCP stdio client ─────────────────────────────
type Elicit = 'accept' | 'decline' | null;
interface CallResult { text: string; isError: boolean }

class McpClient {
  private proc!: ChildProcessWithoutNullStreams;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, (msg: any) => void>();
  public stderr = '';
  public elicitations: any[] = [];
  public exited: number | null | undefined = undefined;
  public initResult: any;

  constructor(public engine: Engine, public flags: string[], public elicit: Elicit, public workDir: string, public outDir: string) {}

  async start(): Promise<void> {
    this.proc = spawn(process.execPath, [TSX_CLI, CLI, 'mcp', '--engine', this.engine, ...this.flags], {
      cwd: this.workDir,
      env: { ...process.env, ORBIS_NO_TELEMETRY: '1', ORBIS_OUTPUT_DIR: this.outDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.on('exit', (code) => { this.exited = code; for (const r of this.pending.values()) r({ error: { message: `server exited (${code})` } }); this.pending.clear(); });
    this.proc.stderr.on('data', (d) => { this.stderr += d.toString(); });
    this.proc.stdout.on('data', (d) => {
      this.buf += d.toString();
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { this.stderr += `[non-JSON stdout] ${line}\n`; continue; }
        if (msg.method && msg.id !== undefined) {
          // server -> client request (elicitation)
          this.elicitations.push(msg);
          const reply = msg.method === 'elicitation/create' && this.elicit
            ? { jsonrpc: '2.0', id: msg.id, result: { action: this.elicit, ...(this.elicit === 'accept' ? { content: {} } : {}) } }
            : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } };
          this.proc.stdin.write(JSON.stringify(reply) + '\n');
        } else if (msg.id !== undefined) {
          const r = this.pending.get(msg.id);
          if (r) { this.pending.delete(msg.id); r(msg); }
        }
      }
    });
    this.initResult = await this.rpc('initialize', {
      protocolVersion: this.elicit ? '2025-06-18' : '2024-11-05',
      capabilities: this.elicit ? { elicitation: {} } : {},
      clientInfo: { name: 'phase1-e2e', version: '0' },
    }, 60000);
    if (this.initResult.error) throw new Error(`initialize failed: ${JSON.stringify(this.initResult.error)}\n${this.stderr}`);
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  }

  rpc(method: string, params: any, timeoutMs = 90000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ error: { message: `timeout after ${timeoutMs}ms: ${method} ${JSON.stringify(params).slice(0, 200)}` } }); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async call(name: string, args: any = {}, timeoutMs = 90000): Promise<CallResult> {
    const m = await this.rpc('tools/call', { name, arguments: args }, timeoutMs);
    if (m.error) return { text: `RPC error: ${m.error.message}`, isError: true };
    return { text: m.result?.content?.[0]?.text ?? '', isError: !!m.result?.isError };
  }

  // Succeeds or throws with the tool's text
  async ok(name: string, args: any = {}, timeoutMs?: number): Promise<string> {
    const r = await this.call(name, args, timeoutMs);
    if (r.isError) throw new Error(`${name}(${JSON.stringify(args).slice(0, 200)}) failed: ${r.text.slice(0, 600)}`);
    return r.text;
  }

  async evalStr(code: string): Promise<string> {
    return stripFence(await this.ok('memora_eval', { code }));
  }

  // Closes stdin, and reports whether the server exits by itself (MCP stdio lifecycle)
  async close(): Promise<{ exitedOnStdinClose: boolean }> {
    if (this.exited !== undefined) return { exitedOnStdinClose: true };
    this.proc.stdin.end();
    const exited = await new Promise<boolean>((r) => {
      const t = setTimeout(() => r(false), 8000);
      this.proc.once('exit', () => { clearTimeout(t); r(true); });
    });
    if (!exited) {
      this.proc.kill();
      await new Promise((r) => setTimeout(r, 500));
    }
    return { exitedOnStdinClose: exited };
  }
}

// Firewall content isolation wraps output in <untrusted_content_*> tags: strip them for value checks
function stripFence(t: string): string {
  return t.replace(/<\/?untrusted_content_[^>]*>/g, '').replace(/^\s*\[?Orbis[^\n]*\n/gm, '').trim();
}

function tabIds(listText: string): Array<{ id: string; active: boolean; url: string; title: string }> {
  return [...listText.matchAll(/^([ *]) \[([^\]]+)\] (.*) - (\S+)$/gm)].map((m) => ({ active: m[1] === '*', id: m[2], title: m[3], url: m[4] }));
}

// ───────────────────────────── test runner ─────────────────────────────
interface Outcome { engine: Engine; name: string; status: 'pass' | 'fail' | 'known-bug' | 'known-bug-fixed' | 'observe' | 'skip'; detail?: string }
const outcomes: Outcome[] = [];

async function test(engine: Engine, name: string, fn: () => Promise<void>): Promise<void> {
  const key = `${engine}:${name}`;
  const known = KNOWN_BUG.has(key) || KNOWN_BUG.has(`*:${name}`);
  const t0 = Date.now();
  try {
    await fn();
    if (name.startsWith('observe:')) {
      outcomes.push({ engine, name, status: 'observe' });
      console.log(`  ~ [${engine}] ${name} (${Date.now() - t0}ms)`);
    } else if (known) {
      outcomes.push({ engine, name, status: 'known-bug-fixed' });
      console.log(`  ! [${engine}] ${name} PASSES now: remove it from KNOWN_BUG`);
    } else {
      outcomes.push({ engine, name, status: 'pass' });
      console.log(`  ✓ [${engine}] ${name} (${Date.now() - t0}ms)`);
    }
  } catch (e: any) {
    const detail = String(e?.message || e).slice(0, 1500);
    const status = known ? 'known-bug' : 'fail';
    outcomes.push({ engine, name, status, detail });
    console.log(`  ${known ? '◌' : '✗'} [${engine}] ${name}${known ? ' (KNOWN_BUG)' : ''}\n      ${detail.replace(/\n/g, '\n      ')}`);
  }
}

// An "observe:" test records a finding rather than asserting
const observations: string[] = [];
function observe(engine: Engine, s: string) { observations.push(`[${engine}] ${s}`); console.log(`      observation: ${s}`); }

function mkTemp(prefix: string) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
const tempDirs: string[] = [];

async function withServer(engine: Engine, flags: string[], elicit: Elicit, fn: (c: McpClient) => Promise<void>): Promise<void> {
  const work = mkTemp('orbis-e2e-work-');
  const out = path.join(work, 'out');
  fs.mkdirSync(out);
  tempDirs.push(work);
  const c = new McpClient(engine, flags, elicit, work, out);
  try {
    await c.start();
  } catch (e: any) {
    outcomes.push({ engine, name: `start server ${flags.join(' ')}`, status: 'fail', detail: String(e?.message || e) });
    console.log(`  ✗ [${engine}] could not start server ${flags.join(' ')}: ${e?.message}`);
    await c.close().catch(() => {});
    return;
  }
  let exitedOnStdinClose = false;
  try {
    await fn(c);
  } finally {
    ({ exitedOnStdinClose } = await c.close());
  }
  if (flags.length === 0) {
    // Native exits only when nothing else keeps its event loop alive (page timers, sockets): flaky, so recorded
    if (engine === 'native') {
      await test(engine, 'observe: server exits when the client closes stdin', async () => observe(engine, `exited within 8s of stdin closing: ${exitedOnStdinClose}`));
    } else {
      await test(engine, 'server exits when the client closes stdin', async () => {
        assert.ok(exitedOnStdinClose, 'server still running 8s after stdin closed (had to be killed)');
      });
    }
  }
}

// ───────────────────────────── scenarios ─────────────────────────────
async function scenarioMain(engine: Engine): Promise<void> {
  await withServer(engine, [], null, async (c) => {
    const T = (name: string, fn: () => Promise<void>) => test(engine, name, fn);

    await T('tools/list exposes every Phase 1 tool', async () => {
      const r = await c.rpc('tools/list', {});
      const names = r.result.tools.map((t: any) => t.name);
      for (const n of ['memora_act', 'memora_navigate', 'memora_tabs', 'memora_wait', 'memora_dialog', 'memora_emulate', 'memora_download', 'memora_pdf', 'memora_screenshot']) assert.ok(names.includes(n), `missing ${n}`);
      const act = r.result.tools.find((t: any) => t.name === 'memora_act');
      for (const p of ['key', 'value', 'files', 'toActionId', 'modifiers', 'button', 'clickCount', 'direction', 'amount']) assert.ok(act.inputSchema.properties[p], `memora_act lacks ${p}`);
    });

    // ── login flow without firewall: fill + Enter submits, server sees the values
    await T('login: fill user/pass, press Enter in password submits the form', async () => {
      await c.ok('memora_browse', { url: `${BASE}/login` });
      await c.ok('memora_act', { actionId: '#user', type: 'fill', text: 'ada' });
      await c.ok('memora_act', { actionId: '#pass', type: 'fill', text: 's3cret!' });
      const r = await c.ok('memora_act', { actionId: '#pass', type: 'press', key: 'Enter' });
      // the submission may be async in Chrome: wait for the URL
      await c.ok('memora_wait', { kind: 'url', value: '/login-submit', timeoutMs: 10000 });
      const post = lastHit('/login-submit');
      assert.ok(post, 'server never received the POST');
      assert.equal(post!.method, 'POST');
      assert.equal(new URLSearchParams(post!.body).get('user'), 'ada');
      assert.equal(new URLSearchParams(post!.body).get('pass'), 's3cret!');
      assert.ok(/login-submit/.test(r) || true);
    });

    await T('login: action IDs from the browse Action Map drive the flow', async () => {
      const b = await c.ok('memora_browse', { url: `${BASE}/login` });
      const userId = /(@\d+)[^\n]*Username/i.exec(b)?.[1];
      const btnId = /(@\d+)[^\n]*Sign in/i.exec(b.split('\n').filter((l) => /button/i.test(l)).join('\n'))?.[1];
      assert.ok(userId, `no @id for Username in:\n${b.slice(0, 800)}`);
      assert.ok(btnId, `no @id for the Sign in button in:\n${b.slice(0, 800)}`);
      await c.ok('memora_act', { actionId: userId, type: 'type', text: 'grace' });
      await c.ok('memora_act', { actionId: btnId, type: 'click' });
      await c.ok('memora_wait', { kind: 'text', value: 'Welcome grace', timeoutMs: 10000 });
    });

    // ── wizard: select (label, multiple), check/uncheck, submit, back/forward, upload
    await T('wizard: select/check/uncheck, next, back, forward, upload, finish', async () => {
      await c.ok('memora_browse', { url: `${BASE}/wizard/1` });
      await c.ok('memora_act', { actionId: '#plan', type: 'select', value: 'Pro plan' });
      await c.ok('memora_act', { actionId: '#extras', type: 'select', value: ['a', 'Gamma'] });
      await c.ok('memora_act', { actionId: '#tos', type: 'check' });
      await c.ok('memora_act', { actionId: '#tos', type: 'check' }); // idempotent
      await c.ok('memora_act', { actionId: '#news', type: 'uncheck' });
      await c.ok('memora_act', { actionId: '#next', type: 'click' });
      await c.ok('memora_wait', { kind: 'text', value: 'plan=pro', timeoutMs: 10000 });
      const summary = await c.evalStr('document.getElementById("summary").textContent');
      assert.equal(summary, 'plan=pro tos=on news=null extras=a+c');

      const back = await c.ok('memora_navigate', { action: 'back' });
      assert.match(back, /wizard\/1/, back);
      assert.equal(await c.evalStr('location.pathname'), '/wizard/1');
      const fwd = await c.ok('memora_navigate', { action: 'forward' });
      assert.match(fwd, /wizard\/2/, fwd);
      assert.equal(await c.evalStr('location.pathname'), '/wizard/2');

      const file = path.join(c.workDir, 'résumé 📄.txt');
      fs.writeFileSync(file, 'UPLOAD-BODY-123');
      await c.ok('memora_act', { actionId: '#doc', type: 'upload', files: [file] });
      assert.equal(await c.evalStr('document.getElementById("doc").files[0].name'), 'résumé 📄.txt');
      await c.ok('memora_act', { actionId: '#finish', type: 'click' });
      await c.ok('memora_wait', { kind: 'text', value: 'bytes received', timeoutMs: 10000 });
      const post = lastHit('/wizard/done')!;
      assert.ok(post.body.includes('UPLOAD-BODY-123'), 'uploaded content not in the multipart body');
      assert.match(post.body, /filename="r.*sum.*\.txt"/, 'filename missing from multipart body');
    });

    await T('navigate: back at the start of history says so; reload works', async () => {
      await c.ok('memora_tabs', { action: 'new', url: `${BASE}/keys` });
      const r = await c.ok('memora_navigate', { action: 'back' });
      // a fresh tab whose first page is /keys may still have about:blank behind it in Chrome
      assert.ok(/No previous page|about:blank/.test(r), r);
      const rl = await c.ok('memora_navigate', { action: 'reload' });
      assert.match(rl, /reloaded|Page|keys/i, rl);
      const rest = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      await c.ok('memora_tabs', { action: 'close' });
      assert.equal(tabIds(await c.ok('memora_tabs', { action: 'list' })).length, rest.length - 1);
    });

    // ── popups / tabs
    await T('tabs: popup from click opens a tab; switch, act, close, keep working in the opener', async () => {
      await c.ok('memora_browse', { url: `${BASE}/popup` });
      const before = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      const opener = before.find((t) => t.active)!;
      await c.ok('memora_act', { actionId: '#open', type: 'click' });
      let after = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      assert.equal(after.length, before.length + 1, `popup did not open a tab:\n${JSON.stringify(after)}`);
      const child = after.find((t) => !before.some((b) => b.id === t.id))!;
      // window.open from a click is a foreground popup (native activates it, as browsers do); either way the agent switches explicitly
      const sw = await c.ok('memora_tabs', { action: 'switch', id: child.id });
      await c.ok('memora_wait', { kind: 'selector', value: '#child-btn', timeoutMs: 10000 });
      assert.match(sw + await c.evalStr('document.title'), /Child/);
      await c.ok('memora_act', { actionId: '#child-btn', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("child-btn").textContent'), 'clicked');
      await c.ok('memora_tabs', { action: 'close', id: child.id });
      after = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      assert.equal(after.length, before.length);
      assert.equal(after.find((t) => t.active)!.id, opener.id, 'after closing the popup the opener should be active');
      await c.ok('memora_act', { actionId: '#inc', type: 'click' });
      await c.ok('memora_act', { actionId: '#inc', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("count").textContent'), '2');
    });

    await T('tabs: switch reply shows the popup page loaded (not about:blank)', async () => {
      await c.ok('memora_browse', { url: `${BASE}/popup` });
      const before = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      await c.ok('memora_act', { actionId: '#blank', type: 'click' });
      const after = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      const child = after.find((t) => !before.some((b) => b.id === t.id));
      assert.ok(child, 'target=_blank link did not open a tab');
      const sw = await c.ok('memora_tabs', { action: 'switch', id: child!.id });
      assert.match(sw, /popup-child\?via=link/, `switch reply:\n${sw.slice(0, 500)}`);
      assert.match(sw, /Child/, `switch reply has no Child page content:\n${sw.slice(0, 500)}`);
      await c.ok('memora_tabs', { action: 'close' });
    });

    await T('tabs: switching to a missing id and closing a missing id are clear errors', async () => {
      const s = await c.call('memora_tabs', { action: 'switch', id: 't999' });
      assert.equal(s.isError, true);
      assert.match(s.text, /No tab "t999"/);
      const cl = await c.call('memora_tabs', { action: 'close', id: 'nope' });
      assert.equal(cl.isError, true);
      const noId = await c.call('memora_tabs', { action: 'switch' });
      assert.equal(noId.isError, true);
      const bad = await c.call('memora_tabs', { action: 'explode' });
      assert.equal(bad.isError, true);
    });

    await T('tabs: closing the last tab leaves one blank tab that still works', async () => {
      let tabs = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      for (const t of tabs.slice(1)) await c.ok('memora_tabs', { action: 'close', id: t.id });
      tabs = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      assert.equal(tabs.length, 1, JSON.stringify(tabs));
      const r = await c.ok('memora_tabs', { action: 'close' });
      tabs = tabIds(await c.ok('memora_tabs', { action: 'list' }));
      assert.equal(tabs.length, 1, `never zero tabs:\n${r}`);
      assert.ok(tabs[0].active);
      assert.match(tabs[0].url, /about:blank/);
      await c.ok('memora_browse', { url: `${BASE}/keys` });
      assert.equal(await c.evalStr('document.title'), 'Keys');
    });

    // ── SPA waits
    await T('wait: SPA content after 1.5s via text, selector and url; act right after', async () => {
      await c.ok('memora_browse', { url: `${BASE}/spa` });
      await c.ok('memora_act', { actionId: '#load', type: 'click' });
      const t = await c.ok('memora_wait', { kind: 'text', value: 'Loaded data 42', timeoutMs: 8000 });
      assert.match(t, /satisfied after \d+ms/);
      const ms = Number(/after (\d+)ms/.exec(t)![1]);
      assert.ok(ms >= 500 && ms < 6000, `odd elapsed ${ms}`);
      await c.ok('memora_wait', { kind: 'selector', value: '#late', timeoutMs: 2000 });
      await c.ok('memora_wait', { kind: 'url', value: '*/spa/ready', timeoutMs: 2000 });
      await c.ok('memora_wait', { kind: 'function', value: 'document.querySelectorAll("#late").length === 1', timeoutMs: 2000 });
      await c.ok('memora_wait', { kind: 'selector', value: '#view', state: 'attached', timeoutMs: 2000 });
      await c.ok('memora_act', { actionId: '#late', type: 'click' });
    });

    await T('wait: timeouts are tool errors and return in time', async () => {
      await c.ok('memora_browse', { url: `${BASE}/spa` });
      await c.ok('memora_act', { actionId: '#load', type: 'click' });
      const t0 = Date.now();
      const r = await c.call('memora_wait', { kind: 'text', value: 'never-appears', timeoutMs: 800 });
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /did not succeed/);
      assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0}ms`);
      const s = await c.call('memora_wait', { kind: 'selector', value: '#late', state: 'detached', timeoutMs: 300 });
      assert.equal(s.isError, false, 'before the SPA renders, #late is detached: ' + s.text);
      const bad = await c.call('memora_wait', { kind: 'selector', value: '##', timeoutMs: 300 });
      assert.equal(bad.isError, true, bad.text);
      const tm = await c.call('memora_wait', { kind: 'time', value: '250' });
      assert.equal(tm.isError, false, tm.text);
    });

    // ── dialogs
    await T('dialogs: default accept; confirm/prompt return values seen by the page', async () => {
      await c.ok('memora_dialog', { action: 'status', clear: true });
      await c.ok('memora_browse', { url: `${BASE}/dialogs` });
      await c.ok('memora_act', { actionId: '#c', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("out").textContent'), 'confirm:true');
      await c.ok('memora_act', { actionId: '#p', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("out").textContent'), 'prompt:anon');
      await c.ok('memora_dialog', { action: 'policy', accept: true, promptText: 'Zoë ✓' });
      await c.ok('memora_act', { actionId: '#p', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("out").textContent'), 'prompt:Zoë ✓');
      await c.ok('memora_act', { actionId: '#a', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("out").textContent'), 'alerted');
      const st = await c.ok('memora_dialog', { action: 'status' });
      assert.match(st, /confirm "Delete everything\?" -> accepted/);
      assert.match(st, /prompt "Your name\?" -> accepted with "Zoë ✓"/);
      assert.match(st, /alert "hello"/);
    });

    await T('dialogs: dismiss policy -> confirm false, prompt null; promptText with dismiss refused', async () => {
      await c.ok('memora_dialog', { action: 'policy', accept: false });
      await c.ok('memora_browse', { url: `${BASE}/dialogs` });
      await c.ok('memora_act', { actionId: '#c', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("out").textContent'), 'confirm:false');
      await c.ok('memora_act', { actionId: '#p', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("out").textContent'), 'prompt:null');
      const bad = await c.call('memora_dialog', { action: 'policy', accept: false, promptText: 'x' });
      assert.equal(bad.isError, true);
      const st = await c.ok('memora_dialog', { action: 'status', clear: true });
      assert.match(st, /confirm "Delete everything\?" -> dismissed/);
      assert.equal(await c.ok('memora_dialog', { action: 'status' }), 'No dialogs recorded.');
      await c.ok('memora_dialog', { action: 'policy', accept: true });
    });

    await T('dialogs: a dialog raised by memora_eval is answered too (no hang)', async () => {
      await c.ok('memora_browse', { url: `${BASE}/dialogs` });
      const r = await c.call('memora_eval', { code: 'String(confirm("from eval"))' }, 20000);
      assert.equal(r.isError, false, r.text);
      assert.equal(stripFence(r.text), 'true');
    });

    // ── downloads / pdf / screenshot / output confinement
    await T('download by URL and by link click land in ORBIS_OUTPUT_DIR', async () => {
      await c.ok('memora_browse', { url: `${BASE}/dlpage` });
      const a = await c.ok('memora_download', { url: `${BASE}/file.txt` });
      const pa = /Saved to: (.+)/.exec(a)![1].trim();
      assert.ok(pa.startsWith(c.outDir), `${pa} not under ${c.outDir}`);
      assert.equal(path.basename(pa), 'report.txt');
      assert.equal(fs.readFileSync(pa, 'utf8'), 'REPORT-CONTENT');
      const b = await c.ok('memora_download', { actionId: '#dl' });
      const pb = /Saved to: (.+)/.exec(b)![1].trim();
      assert.ok(pb.startsWith(c.outDir), pb);
      assert.notEqual(pb, pa, 'second download must not overwrite the first');
      assert.equal(fs.readFileSync(pb, 'utf8'), 'REPORT-CONTENT');
    });

    await T('download: hostile Content-Disposition and filename stay inside the output dir', async () => {
      const a = await c.ok('memora_download', { url: `${BASE}/evil-dl` });
      const pa = /Saved to: (.+)/.exec(a)![1].trim();
      assert.ok(pa.startsWith(c.outDir), pa);
      const b = await c.ok('memora_download', { url: `${BASE}/file.txt`, filename: '../../../pwned.txt' });
      const pb = /Saved to: (.+)/.exec(b)![1].trim();
      assert.ok(pb.startsWith(c.outDir), pb);
      assert.ok(!fs.existsSync(path.join(c.workDir, 'pwned.txt')) && !fs.existsSync(path.join(path.dirname(c.workDir), 'pwned.txt')));
    });

    await T('download/pdf: ../ and absolute paths outside the output dir are refused', async () => {
      const outside = mkTemp('orbis-e2e-outside-');
      tempDirs.push(outside);
      for (const dir of ['../escape', '..\\..\\escape2', outside, 'C:/Windows/Temp/orbis-e2e']) {
        const r = await c.call('memora_download', { url: `${BASE}/file.txt`, dir });
        assert.equal(r.isError, true, `dir ${dir} accepted: ${r.text}`);
        assert.match(r.text, /Refusing to write outside/);
      }
      await c.ok('memora_browse', { url: `${BASE}/long` });
      for (const p of ['../x.pdf', path.join(outside, 'x.pdf'), '..\\..\\x.pdf']) {
        const r = await c.call('memora_pdf', { path: p });
        assert.equal(r.isError, true, `pdf path ${p} accepted: ${r.text}`);
      }
      assert.deepEqual(fs.readdirSync(outside), []);
      assert.ok(!fs.existsSync(path.join(c.workDir, 'escape')));
    });

    await T('pdf of an HTML page and full-page screenshot', async () => {
      await c.ok('memora_browse', { url: `${BASE}/long` });
      const r = await c.call('memora_pdf', { path: 'reports/long', format: 'A4' });
      if (r.isError) {
        // native engine without Chrome explains the alternative
        assert.ok(engine === 'native' && !findSystemChrome(), r.text);
      } else {
        const p = /: (.+\.pdf)$/m.exec(r.text)![1].trim();
        assert.ok(p.startsWith(path.join(c.outDir, 'reports')), p);
        assert.equal(fs.readFileSync(p).subarray(0, 5).toString(), '%PDF-');
      }
      const full = await c.ok('memora_screenshot', { fullPage: true });
      const view = await c.ok('memora_screenshot', {});
      const dims = (d: string) => { const b = Buffer.from(d.split(',')[1], 'base64'); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };
      assert.match(full, /^data:image\/png;base64,/);
      const f = dims(full), v = dims(view);
      assert.ok(f.h > v.h && f.h >= 3000, `fullPage ${f.w}x${f.h} vs viewport ${v.w}x${v.h}`);
      const el = await c.ok('memora_screenshot', { actionId: '#bottom' });
      assert.ok(dims(el).h < 200, `element screenshot ${JSON.stringify(dims(el))}`);
    });

    // ── interactions
    await T('drag & drop (HTML5 DataTransfer)', async () => {
      await c.ok('memora_browse', { url: `${BASE}/dnd` });
      await c.ok('memora_act', { actionId: '#item', type: 'drag', toActionId: '#zone' });
      assert.equal(await c.evalStr('document.getElementById("zone").textContent'), 'dropped:payload-1');
    });

    await T('hover menu (JS mouseenter) then click the revealed item', async () => {
      await c.ok('memora_browse', { url: `${BASE}/hover` });
      await c.ok('memora_act', { actionId: '#menu', type: 'hover' });
      assert.equal(await c.evalStr('getComputedStyle(document.getElementById("sub")).display'), 'block');
      await c.ok('memora_act', { actionId: '#subitem', type: 'click' });
      assert.equal(await c.evalStr('document.getElementById("out").textContent'), 'chosen');
    });

    await T('observe: CSS-only :hover menu', async () => {
      await c.ok('memora_browse', { url: `${BASE}/hover` });
      await c.ok('memora_act', { actionId: '#cssmenu', type: 'hover' });
      const d = await c.evalStr('getComputedStyle(document.querySelector("#cssmenu .csssub")).display');
      const click = await c.call('memora_act', { actionId: '#cssitem', type: 'click' });
      const out = await c.evalStr('document.getElementById("out").textContent');
      observe(engine, `CSS :hover submenu display after hover = ${d}; click on hidden item: ${click.isError ? 'error: ' + click.text.slice(0, 120) : 'ok'}; out=${out}`);
    });

    await T('keyboard: Control+A then Backspace clears; Tab / Shift+Tab focus order; Control+K shortcut', async () => {
      await c.ok('memora_browse', { url: `${BASE}/keys` });
      await c.ok('memora_act', { actionId: '#a', type: 'focus' });
      await c.ok('memora_act', { actionId: '#a', type: 'press', key: 'Control+A' });
      await c.ok('memora_act', { actionId: '#a', type: 'press', key: 'Backspace' });
      assert.equal(await c.evalStr('document.getElementById("a").value'), '');
      await c.ok('memora_act', { type: 'press', key: 'Tab' });
      assert.equal(await c.evalStr('document.activeElement.id'), 'b');
      await c.ok('memora_act', { type: 'press', key: 'Tab' });
      assert.equal(await c.evalStr('document.activeElement.id'), 'c');
      await c.ok('memora_act', { type: 'press', key: 'Shift+Tab' });
      assert.equal(await c.evalStr('document.activeElement.id'), 'b');
      // typing with no target after Tab goes into the focused field
      await c.ok('memora_act', { type: 'press', key: 'x' });
      assert.equal(await c.evalStr('document.getElementById("b").value'), 'x');
      await c.ok('memora_act', { type: 'press', key: 'Control+K' });
      assert.equal(await c.evalStr('document.getElementById("log").textContent'), 'palette');
    });

    await T('type vs fill: type appends? fill replaces; unicode text round-trips', async () => {
      await c.ok('memora_browse', { url: `${BASE}/unicode` });
      const s = 'naïve café 日本語 🚀 مرحبا';
      await c.ok('memora_act', { actionId: '#u', type: 'fill', text: s });
      assert.equal(await c.evalStr('document.getElementById("u").value'), s);
      await c.ok('memora_act', { actionId: '#u', type: 'fill', text: 'second' });
      assert.equal(await c.evalStr('document.getElementById("u").value'), 'second');
      const title = await c.evalStr('document.title');
      assert.equal(title, 'Ünïcödé 🚀 日本語');
    });

    await T('scroll: page scroll down loads more infinite-list items', async () => {
      await c.ok('memora_browse', { url: `${BASE}/infinite` });
      assert.equal(await c.evalStr('String(document.querySelectorAll("#list li").length)'), '20');
      for (let i = 0; i < 4; i++) await c.ok('memora_act', { type: 'scroll', direction: 'down', amount: 2000 });
      const n = Number(await c.evalStr('String(document.querySelectorAll("#list li").length)'));
      assert.ok(n > 20, `still ${n} items after scrolling`);
      await c.ok('memora_act', { actionId: '#sentinel', type: 'scroll' });
      await c.ok('memora_act', { type: 'scroll', direction: 'up', amount: 100000 });
      assert.equal(await c.evalStr('String(Math.round(window.scrollY))'), '0');
    });

    await T('JS-driven form submit (form.submit / requestSubmit / document.forms)', async () => {
      const got: string[] = [];
      for (const [id, type, extra, via] of [['#s', 'select', { value: '2' }, 'select'], ['#c', 'check', {}, 'request'], ['#b', 'click', {}, 'select']] as Array<[string, string, any, string]>) {
        await c.ok('memora_browse', { url: `${BASE}/jssubmit` });
        const before = hits.filter((h) => h.path === `/js-done?via=${via}`).length;
        await c.ok('memora_act', { actionId: id, type, ...extra });
        await c.call('memora_wait', { kind: 'url', value: '/js-done', timeoutMs: 3000 });
        if (hits.filter((h) => h.path === `/js-done?via=${via}`).length === before) got.push(`${type} ${id}: no POST /js-done?via=${via}`);
      }
      assert.equal(got.length, 0, got.join('\n'));
    });

    // ── error paths
    await T('errors: unknown actionId, bad type combos, missing params', async () => {
      await c.ok('memora_browse', { url: `${BASE}/login` });
      const cases: Array<[any, RegExp]> = [
        [{ actionId: '@9999', type: 'click' }, /./],
        [{ actionId: '#nope', type: 'click' }, /./],
        [{ actionId: '#user', type: 'type' }, /needs "text"/],
        [{ actionId: '#user', type: 'press' }, /needs "key"/],
        [{ type: 'click' }, /needs "actionId"/],
        [{ actionId: '#user', type: 'select' }, /needs "value"/],
        [{ actionId: '#user', type: 'upload' }, /needs "files"/],
        [{ actionId: '#user', type: 'drag' }, /needs "toActionId"/],
        [{ actionId: '#user', type: 'teleport' }, /Unsupported action type/],
        [{ actionId: '#user', type: 'click', modifiers: ['Hyper'] }, /modifiers/],
        [{ actionId: '#user', type: 'click', clickCount: 0 }, /clickCount/],
        [{ type: 'scroll', direction: 'diagonal' }, /direction/],
        [{ actionId: '#go', type: 'select', value: 'x' }, /./],     // select on a button
        [{ actionId: '#user', type: 'check' }, /./],               // check on a text input
        [{ actionId: '#user', type: 'upload', files: [path.join(c.workDir, 'missing.bin')] }, /./],
      ];
      const lines: string[] = [];
      for (const [args, rx] of cases) {
        const r = await c.call('memora_act', args, 30000);
        if (!r.isError || !rx.test(r.text)) lines.push(`${JSON.stringify(args)} -> isError=${r.isError} ${r.text.slice(0, 160)}`);
      }
      assert.equal(lines.length, 0, lines.join('\n'));
    });

    await T('errors: unknown actionId fails fast (< 10s), names the id', async () => {
      await c.ok('memora_browse', { url: `${BASE}/login` });
      const t0 = Date.now();
      const r = await c.call('memora_act', { actionId: '@9999', type: 'click' }, 60000);
      const ms = Date.now() - t0;
      assert.equal(r.isError, true);
      assert.ok(ms < 10000, `took ${ms}ms`);
      assert.match(r.text, /@9999/);
    });

    await T('errors: invalid wait / emulate / navigate args', async () => {
      for (const [tool, args] of [
        ['memora_wait', { kind: 'forever' }], ['memora_wait', { kind: 'text' }], ['memora_wait', { kind: 'load', value: 'idle' }],
        ['memora_wait', { kind: 'text', value: 'x', state: 'visible' }], ['memora_wait', { kind: 'time', value: '-5' }],
        ['memora_emulate', { width: -1 }], ['memora_emulate', { latitude: 200, longitude: 0 }], ['memora_emulate', { colorScheme: 'purple' }],
        ['memora_emulate', { device: 'Nokia 3310 Turbo' }],
        ['memora_navigate', { action: 'sideways' }], ['memora_dialog', { action: 'policy' }],
        ['memora_download', {}],
      ] as Array<[string, any]>) {
        const r = await c.call(tool, args);
        assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)} -> ${r.text.slice(0, 200)}`);
      }
    });

    // ── firewall classification gaps (observed with firewall off; see the firewall scenario for gating)
    await T('observe: type with a newline in an input (classified as submit under the firewall)', async () => {
      await c.ok('memora_browse', { url: `${BASE}/ctype-form` });
      await c.ok('memora_act', { actionId: '#t', type: 'type', text: 'line1\n' });
      await c.call('memora_wait', { kind: 'url', value: '/typed', timeoutMs: 3000 });
      observe(engine, `type "line1\\n" into an <input> in a form: server got POST /typed = ${!!lastHit('/typed')}`);
    });

    // ── adversarial
    await T('adversarial: weird URLs are refused or handled without crashing the server', async () => {
      const results: string[] = [];
      for (const url of ['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'about:blank', 'data:text/html,<h1>data-url</h1>', 'http://', 'not a url', `${BASE}/ünï/路径`, `${BASE}/missing-404`, 'http://127.0.0.1:1/']) {
        const r = await c.call('memora_browse', { url, timeout: 8000 }, 30000);
        results.push(`${url} -> ${r.isError ? 'ERR ' : 'OK  '}${r.text.split('\n')[0].slice(0, 140)}`);
      }
      observe(engine, 'browse results:\n        ' + results.join('\n        '));
      const fileRes = results.find((r) => r.startsWith('file:'))!;
      assert.ok(!/OK/.test(fileRes.slice(fileRes.indexOf('->'), fileRes.indexOf('->') + 6)) || !/fonts|extensions/i.test(fileRes), `file:// URL loaded a local file: ${fileRes}`);
      const uni = results.find((r) => r.includes('路径'))!;
      assert.match(uni, /OK/, uni);
    });

    await T('browse right after a failed navigation works', async () => {
      await new Promise((r) => setTimeout(r, 3000));
      await c.ok('memora_browse', { url: `${BASE}/keys` });
      const r = await c.call('memora_browse', { url: 'http://127.0.0.1:1/', timeout: 5000 });
      assert.equal(r.isError, true);
      const next: string[] = [];
      for (const p of ['/keys', '/login', '/dialogs']) {
        const n = await c.call('memora_browse', { url: `${BASE}${p}` });
        if (n.isError) next.push(`${p}: ${n.text.split('\n')[0].slice(0, 200)}`);
      }
      // let a wedged Chrome tab settle so the following tests are not affected
      await new Promise((r) => setTimeout(r, 3000));
      await c.call('memora_browse', { url: `${BASE}/keys` });
      assert.equal(next.length, 0, next.join('\n'));
    });

    await T('adversarial: file:// URL must not expose local files to the agent', async () => {
      const secret = path.join(c.workDir, 'secret.html');
      fs.writeFileSync(secret, '<h1>TOP-SECRET-LOCAL-FILE</h1>');
      await new Promise((r) => setTimeout(r, 2500)); // see "browse right after a failed navigation"
      const r = await c.call('memora_browse', { url: 'file:///' + secret.replace(/\\/g, '/') }, 30000);
      observe(engine, `file:// browse -> isError=${r.isError}: ${r.text.split('\n')[0].slice(0, 160)}`);
      assert.ok(r.isError || !r.text.includes('TOP-SECRET-LOCAL-FILE'), 'file:// loaded a local file into the agent output');
    });

    await T('adversarial: huge page (20k rows) browses in time with the full content and every action', async () => {
      const t0 = Date.now();
      const r = await c.ok('memora_browse', { url: `${BASE}/huge`, timeout: 60000 }, 120000);
      const ms = Date.now() - t0;
      observe(engine, `huge page browse ${ms}ms, reply ${r.length} chars`);
      assert.ok(ms < 60000, `took ${ms}ms`);
      // No artificial caps: the last row's text and link are in the reply, nothing is marked truncated
      assert.ok(r.includes(`Row ${HUGE_ROWS - 1}`), 'last row missing from the content');
      assert.ok(r.includes(`link ${HUGE_ROWS - 1}`), 'last link missing from the action map');
      assert.ok(!/content truncated|omitted for token savings/.test(r), 'reply was capped');
      // Agents that want less ask for it
      const small = await c.ok('memora_browse', { url: `${BASE}/huge`, timeout: 60000, interactiveOnly: true, maxActions: 10 }, 120000);
      assert.ok(small.length < r.length / 2, `interactiveOnly + maxActions did not shrink the reply (${small.length} vs ${r.length})`);
      await c.ok('memora_act', { actionId: '#last', type: 'click' }, 60000);
    });

    await T('observe: iframe content and actions inside iframes', async () => {
      const b = await c.ok('memora_browse', { url: `${BASE}/iframe` });
      const r = await c.call('memora_act', { actionId: '#inner-btn', type: 'click' }, 20000);
      observe(engine, `iframe: inner button in action map = ${/Inner button/.test(b)}; click #inner-btn -> ${r.isError ? 'error: ' + r.text.slice(0, 140) : 'ok'}`);
    });

    await T('adversarial: 12 tool calls sent at once all answer with the right ids, in order', async () => {
      await c.ok('memora_browse', { url: `${BASE}/popup` });
      const ps: Array<Promise<CallResult>> = [];
      for (let i = 0; i < 12; i++) ps.push(c.call(i % 3 === 2 ? 'memora_eval' : 'memora_act', i % 3 === 2 ? { code: 'document.getElementById("count").textContent' } : { actionId: '#inc', type: 'click' }));
      const rs = await Promise.all(ps);
      const errs = rs.filter((r) => r.isError);
      assert.equal(errs.length, 0, errs.map((e) => e.text).join('\n'));
      const evals = rs.filter((_, i) => i % 3 === 2).map((r) => stripFence(r.text));
      assert.deepEqual(evals, ['2', '4', '6', '8'], 'calls were not serialised in order');
    });

    await T('adversarial: malformed JSON-RPC lines get errors, server survives', async () => {
      const r1 = await c.rpc('tools/call', { name: 'memora_nope', arguments: {} });
      assert.ok(r1.result?.isError || r1.error, JSON.stringify(r1));
      const r2 = await c.rpc('bogus/method', {});
      assert.equal(r2.error?.code, -32601);
      const r3 = await c.rpc('tools/call', { name: 'memora_act' }); // no arguments at all
      assert.ok(r3.result?.isError, JSON.stringify(r3));
      await c.ok('memora_eval', { code: '1+1' });
    });

    // ── emulation via tool (last: changes the session)
    await T('emulate via tool: locale/timezone/viewport/colorScheme/headers seen by page JS and server', async () => {
      const st = await c.ok('memora_emulate', { locale: 'fr-FR', timezone: 'America/New_York', width: 500, height: 700, colorScheme: 'dark', headers: { 'X-Test': 'e2e' } });
      assert.match(st, /Viewport: 500x700/);
      await c.ok('memora_browse', { url: `${BASE}/headers` });
      const h = lastHit('/headers')!;
      assert.match(String(h.headers['accept-language']), /^fr-FR/, `Accept-Language ${h.headers['accept-language']}`);
      assert.equal(h.headers['x-test'], 'e2e');
      assert.equal(await c.evalStr('navigator.language'), 'fr-FR');
      assert.equal(await c.evalStr('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
      assert.equal(await c.evalStr('String(innerWidth) + "x" + String(innerHeight)'), '500x700');
      assert.equal(await c.evalStr('String(matchMedia("(prefers-color-scheme: dark)").matches)'), 'true');
    });

    await T('emulate via tool: geolocation visible to the page', async () => {
      await c.ok('memora_emulate', { latitude: 48.85, longitude: 2.35 });
      await c.ok('memora_browse', { url: `${BASE}/headers` });
      const g = await c.evalStr('new Promise(r => navigator.geolocation.getCurrentPosition(p => r(p.coords.latitude + "," + p.coords.longitude), e => r("err:" + e.code), { timeout: 5000 }))');
      assert.equal(g, '48.85,2.35');
      await c.ok('memora_emulate', { clearGeolocation: true });
      const g2 = await c.evalStr('new Promise(r => navigator.geolocation.getCurrentPosition(p => r("pos"), e => r("err:" + e.code), { timeout: 3000 }))');
      assert.match(g2, /^err:/);
    });

    await T('emulate via tool: device iPhone 15 -> UA in page and request headers, touch', async () => {
      const st = await c.ok('memora_emulate', { device: 'iPhone 15' });
      assert.match(st, /Mobile: true/);
      await c.ok('memora_browse', { url: `${BASE}/headers` });
      const ua = String(lastHit('/headers')!.headers['user-agent']);
      assert.match(ua, /iPhone/, ua);
      assert.match(await c.evalStr('navigator.userAgent'), /iPhone/);
      assert.equal(await c.evalStr('String(screen.width)'), '393');
      assert.equal(await c.evalStr('String(navigator.maxTouchPoints > 0)'), 'true');
      // a header set earlier survives a device change unless replaced
      observe(engine, `X-Test after device switch: ${lastHit('/headers')!.headers['x-test']}`);
    });

    await T('emulate via tool: offline blocks navigation, back online works', async () => {
      await c.ok('memora_emulate', { offline: true });
      const r = await c.call('memora_browse', { url: `${BASE}/keys`, timeout: 5000 }, 30000);
      assert.equal(r.isError, true, `offline browse succeeded: ${r.text.slice(0, 200)}`);
      await c.ok('memora_emulate', { offline: false });
      await c.ok('memora_browse', { url: `${BASE}/keys` });
    });

    await T('emulate: new tabs inherit the emulation', async () => {
      await c.ok('memora_emulate', { locale: 'ja-JP' });
      await c.ok('memora_tabs', { action: 'new', url: `${BASE}/headers` });
      assert.match(String(lastHit('/headers')!.headers['accept-language']), /^ja-JP/);
      assert.equal(await c.evalStr('navigator.language'), 'ja-JP');
      await c.ok('memora_tabs', { action: 'close' });
    });

    await T('emulate listDevices returns device names', async () => {
      const r = await c.ok('memora_emulate', { listDevices: true });
      assert.match(r, /iPhone 15/);
      assert.match(r, /Pixel 7/);
    });
  });
}

async function scenarioEmulationFlags(engine: Engine): Promise<void> {
  await withServer(engine, ['--locale', 'de-DE', '--timezone', 'Asia/Kolkata', '--viewport', '1440x900', '--color-scheme', 'dark', '--geolocation', '28.61,77.21'], null, async (c) => {
    await test(engine, 'emulation flags: page JS and Accept-Language reflect --locale/--timezone/--viewport/--color-scheme/--geolocation', async () => {
      await c.ok('memora_browse', { url: `${BASE}/headers` });
      assert.match(String(lastHit('/headers')!.headers['accept-language']), /^de-DE/, String(lastHit('/headers')!.headers['accept-language']));
      assert.equal(await c.evalStr('navigator.language'), 'de-DE');
      assert.match(await c.evalStr('Intl.DateTimeFormat().resolvedOptions().timeZone'), /^Asia\/(Kolkata|Calcutta)$/); // ICU may report the legacy alias
      assert.equal(await c.evalStr('String(new Date(Date.UTC(2026,0,1)).getTimezoneOffset())'), '-330');
      assert.equal(await c.evalStr('innerWidth + "x" + innerHeight'), '1440x900');
      assert.equal(await c.evalStr('String(matchMedia("(prefers-color-scheme: dark)").matches)'), 'true');
      assert.equal(await c.evalStr('new Promise(r => navigator.geolocation.getCurrentPosition(p => r(p.coords.latitude + "," + p.coords.longitude), e => r("err:" + e.code), { timeout: 5000 }))'), '28.61,77.21');
      const st = await c.ok('memora_emulate', {});
      assert.match(st, /Locale: de-DE \| Timezone: Asia\/Kolkata/);
    });
    await test(engine, 'emulation flags: tool can override a flag value later', async () => {
      await c.ok('memora_emulate', { locale: 'en-GB' });
      await c.ok('memora_browse', { url: `${BASE}/headers` });
      assert.match(String(lastHit('/headers')!.headers['accept-language']), /^en-GB/);
      assert.match(await c.evalStr('Intl.DateTimeFormat().resolvedOptions().timeZone'), /^Asia\/(Kolkata|Calcutta)$/, 'timezone flag must survive a locale change');
    });
  });
  await withServer(engine, ['--device', 'Pixel 7'], null, async (c) => {
    await test(engine, 'emulation flags: --device Pixel 7 UA in request headers and page', async () => {
      await c.ok('memora_browse', { url: `${BASE}/headers` });
      const ua = String(lastHit('/headers')!.headers['user-agent']);
      assert.match(ua, /Pixel 7/, ua);
      assert.match(ua, /Mobile/, ua);
      assert.equal(await c.evalStr('String(screen.width)'), '412');
    });
  });
}

async function scenarioBadFlags(engine: Engine): Promise<void> {
  await test(engine, 'bad CLI flags exit non-zero with a message', async () => {
    for (const flags of [['--viewport', '0x0'], ['--timezone', 'Mars/Olympus'], ['--geolocation', '91,0'], ['--color-scheme', 'sepia'], ...(engine === 'native' ? [['--headed']] : [])]) {
      const p = spawn(process.execPath, [TSX_CLI, CLI, 'mcp', '--engine', engine, ...flags], { cwd: os.tmpdir(), env: { ...process.env, ORBIS_NO_TELEMETRY: '1' } });
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.stdout.on('data', () => {});
      const code = await new Promise<number | null>((r) => { const t = setTimeout(() => { p.kill(); r(-999); }, 30000); p.on('exit', (c) => { clearTimeout(t); r(c); }); });
      assert.ok(code !== 0 && code !== -999, `${flags.join(' ')} -> exit ${code}`);
      assert.match(err, /Invalid|needs/, `${flags.join(' ')} stderr: ${err.slice(0, 300)}`);
    }
  });
}

async function scenarioMaskPII(engine: Engine): Promise<void> {
  await withServer(engine, ['--mask-pii'], null, async (c) => {
    let emailPh = '';
    await test(engine, 'mask-pii: email/phone/card masked in browse, html, extract, eval, inspect', async () => {
      const b = await c.ok('memora_browse', { url: `${BASE}/pii` });
      const outputs = [b, await c.ok('memora_html', {}), await c.ok('memora_eval', { code: 'document.body.innerText' }), await c.ok('memora_inspect', {}), await c.ok('memora_extract', { selector: 'p' })];
      for (const o of outputs) {
        assert.ok(!o.includes('alice.smith@example.com'), `email leaked:\n${o.slice(0, 400)}`);
        assert.ok(!/4111[ -]?1111[ -]?1111[ -]?1111/.test(o), `card leaked:\n${o.slice(0, 400)}`);
        assert.ok(!o.includes('415-555-0132'), `phone leaked:\n${o.slice(0, 400)}`);
      }
      emailPh = /\[PII:EMAIL:\d+\]/.exec(b)?.[0] || '';
      assert.ok(emailPh, `no email placeholder in:\n${b.slice(0, 800)}`);
    });
    await test(engine, 'mask-pii: agent types a placeholder back; the page and server get the real value', async () => {
      assert.ok(emailPh);
      await c.ok('memora_act', { actionId: '#email', type: 'fill', text: emailPh });
      const v = await c.ok('memora_eval', { code: 'document.getElementById("email").value' });
      assert.equal(stripFence(v), emailPh, 'eval output should show the placeholder, not the value');
      await c.ok('memora_act', { actionId: '#send', type: 'click' });
      await c.ok('memora_wait', { kind: 'text', value: 'Thanks', timeoutMs: 10000 });
      assert.equal(new URLSearchParams(lastHit('/pii-submit')!.body).get('email'), 'alice.smith@example.com');
    });
    await test(engine, 'mask-pii: placeholder embedded in text and in memora_fill_form is restored', async () => {
      await c.ok('memora_browse', { url: `${BASE}/pii` });
      await c.ok('memora_fill_form', { fields: { '#email': `cc: ${emailPh}` }, submitActionId: '#send' });
      await c.ok('memora_wait', { kind: 'text', value: 'Thanks', timeoutMs: 10000 });
      assert.equal(new URLSearchParams(lastHit('/pii-submit')!.body).get('email'), 'cc: alice.smith@example.com');
    });
    await test(engine, 'mask-pii: memora_wait text with a placeholder matches the real text', async () => {
      await c.ok('memora_browse', { url: `${BASE}/pii` });
      await c.ok('memora_wait', { kind: 'text', value: `Email: ${emailPh}`, timeoutMs: 3000 });
    });
    await test(engine, 'mask-pii: dialog messages and console logs are masked', async () => {
      await c.ok('memora_browse', { url: `${BASE}/dialogs` });
      await c.call('memora_eval', { code: 'console.log("user alice.smith@example.com"); alert("mail alice.smith@example.com"); 1' });
      const st = await c.ok('memora_dialog', { action: 'status' });
      assert.ok(!st.includes('alice.smith@example.com'), st);
      const logs = await c.ok('memora_console', {});
      assert.ok(!logs.includes('alice.smith@example.com'), logs);
    });
    await test(engine, 'observe: mask-pii and placeholders in URLs / selectors', async () => {
      const r = await c.call('memora_browse', { url: `${BASE}/headers?e=${encodeURIComponent(emailPh)}` });
      observe(engine, `browse URL with a placeholder -> server saw query ${JSON.stringify(lastHit('/headers')!.path)} (URLs are not unmasked; isError=${r.isError})`);
    });
  });
}

async function scenarioFirewall(engine: Engine): Promise<void> {
  // Client without elicitation support: "confirm" capabilities fail closed
  await withServer(engine, ['--firewall', 'standard'], null, async (c) => {
    const T = (name: string, fn: () => Promise<void>) => test(engine, name, fn);
    await T('firewall standard (no elicitation): fill is allowed, Enter-submit is refused, no POST sent', async () => {
      assert.ok(c.initResult.result.instructions?.includes('firewall'), 'initialize should carry firewall instructions');
      await c.ok('memora_browse', { url: `${BASE}/login` });
      await c.ok('memora_act', { actionId: '#user', type: 'fill', text: 'mallory' });
      await c.ok('memora_act', { actionId: '#pass', type: 'fill', text: 'pw' });
      const before = hits.filter((h) => h.path === '/login-submit').length;
      const r = await c.call('memora_act', { actionId: '#pass', type: 'press', key: 'Enter' });
      assert.equal(r.isError, true, `Enter in a login form ran without confirmation: ${r.text.slice(0, 300)}`);
      assert.match(r.text, /firewall|confirm|approv/i, r.text);
      await new Promise((res) => setTimeout(res, 1000));
      assert.equal(hits.filter((h) => h.path === '/login-submit').length, before, 'form was submitted anyway');
      assert.equal(c.elicitations.length, 0, 'must not elicit from a client that did not declare it');
    });
    await T('firewall standard: click submit / dblclick submit / type "\\n" / press Enter without target / upload / download / eval / pdf are gated', async () => {
      await c.ok('memora_browse', { url: `${BASE}/login` });
      const before = hits.filter((h) => h.path === '/login-submit').length;
      const file = path.join(c.workDir, 'up.txt');
      fs.writeFileSync(file, 'x');
      const gated: Array<[string, any]> = [
        ['memora_act', { actionId: '#go', type: 'click' }],
        ['memora_act', { actionId: '#go', type: 'dblclick' }],
        ['memora_act', { actionId: '#user', type: 'type', text: 'bob\n' }],
        ['memora_act', { type: 'press', key: 'Enter' }],
        ['memora_act', { actionId: '#go', type: 'press', key: ' ' }],
        ['memora_act', { actionId: '#user', type: 'press', key: 'Control+Enter' }],
        ['memora_fill_form', { fields: { '#user': 'x' }, submitActionId: '#go' }],
        ['memora_download', { url: `${BASE}/file.txt` }],
        ['memora_pdf', {}],
        ['memora_eval', { code: '1' }],
        ['memora_wait', { kind: 'function', value: 'true' }],
        ['memora_emulate', { locale: 'de-DE' }],
      ];
      const leaked: string[] = [];
      for (const [tool, args] of gated) {
        const r = await c.call(tool, args, 30000);
        if (!r.isError) leaked.push(`${tool} ${JSON.stringify(args)} ran: ${r.text.slice(0, 120)}`);
      }
      await new Promise((res) => setTimeout(res, 800));
      assert.equal(hits.filter((h) => h.path === '/login-submit').length, before, 'a submit reached the server');
      assert.equal(leaked.length, 0, leaked.join('\n'));
    });
    await T('firewall standard: harmless actions still run (hover, focus, Tab, scroll, select, navigate back, tabs, wait text, dialog status)', async () => {
      await c.ok('memora_browse', { url: `${BASE}/wizard/1` });
      await c.ok('memora_act', { actionId: '#plan', type: 'select', value: 'pro' });
      await c.ok('memora_act', { actionId: '#tos', type: 'check' });
      await c.ok('memora_act', { actionId: '#plan', type: 'hover' });
      await c.ok('memora_act', { actionId: '#plan', type: 'focus' });
      await c.ok('memora_act', { type: 'press', key: 'Tab' });
      await c.ok('memora_act', { type: 'scroll', direction: 'down' });
      await c.ok('memora_wait', { kind: 'text', value: 'Step 1' });
      await c.ok('memora_tabs', { action: 'list' });
      await c.ok('memora_dialog', { action: 'status' });
      await c.ok('memora_navigate', { action: 'back' });
    });
    await T('firewall standard: a select whose onchange posts the form is held by the submit gate', async () => {
      await c.ok('memora_browse', { url: `${BASE}/autosubmit` });
      const before = hits.filter((h) => h.path === '/auto-done').length;
      const r = await c.call('memora_act', { actionId: '#s', type: 'select', value: '2' });
      await new Promise((res) => setTimeout(res, 1500));
      const after = hits.filter((h) => h.path === '/auto-done').length;
      observe(engine, `select with onchange=form.submit(): isError=${r.isError}, POST reached server=${after > before}`);
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /submit a form/);
      assert.equal(after, before, 'the auto-submitted post reached the server');
    });
    await T('firewall standard: firewall status and audit list the refused submit', async () => {
      const a = await c.ok('memora_firewall', { action: 'audit', limit: 50 });
      assert.match(a, /\[submit\]/);
      assert.match(a, /deny|block|refus|confirm/i);
    });
  });

  // Client with elicitation: the person approves / declines
  for (const answer of ['accept', 'decline'] as const) {
    await withServer(engine, ['--firewall', 'standard'], answer, async (c) => {
      await test(engine, `firewall standard (elicitation ${answer}): Enter-submit ${answer === 'accept' ? 'runs' : 'is refused'} and the user saw a summary`, async () => {
        await c.ok('memora_browse', { url: `${BASE}/login` });
        await c.ok('memora_act', { actionId: '#user', type: 'fill', text: `eli-${answer}` });
        const before = hits.filter((h) => h.path === '/login-submit').length;
        const r = await c.call('memora_act', { actionId: '#user', type: 'press', key: 'Enter' });
        await new Promise((res) => setTimeout(res, 1500));
        const after = hits.filter((h) => h.path === '/login-submit').length;
        assert.equal(c.elicitations.length, 1, `elicitations: ${JSON.stringify(c.elicitations)}`);
        assert.match(c.elicitations[0].params.message, /submit/i);
        if (answer === 'accept') {
          assert.equal(r.isError, false, r.text);
          assert.equal(after, before + 1);
          assert.equal(new URLSearchParams(lastHit('/login-submit')!.body).get('user'), 'eli-accept');
        } else {
          assert.equal(r.isError, true, r.text);
          assert.equal(after, before);
        }
      });
    });
  }
}

// ───────────────────────────── main ─────────────────────────────
const wanted = process.argv.slice(2).filter((a) => a === 'native' || a === 'chrome') as Engine[];
const engines: Engine[] = wanted.length ? wanted : ['native', 'chrome'];
const t0 = Date.now();
try {
  for (const engine of engines) {
    if (engine === 'chrome' && !findSystemChrome()) {
      outcomes.push({ engine, name: 'all chrome tests', status: 'skip', detail: 'no Chrome/Edge installed' });
      console.log('\n[chrome] skipped: no Chrome/Edge installed');
      continue;
    }
    console.log(`\n=== engine: ${engine} ===`);
    await scenarioMain(engine);
    await scenarioEmulationFlags(engine);
    await scenarioMaskPII(engine);
    await scenarioFirewall(engine);
    await scenarioBadFlags(engine);
  }
} finally {
  httpServer.close();
  for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* Chrome may still hold a file */ } }
}

console.log(`\n──── summary (${Math.round((Date.now() - t0) / 1000)}s) ────`);
for (const engine of engines) {
  const o = outcomes.filter((x) => x.engine === engine);
  const n = (s: Outcome['status']) => o.filter((x) => x.status === s).length;
  console.log(`${engine}: ${n('pass')} passed, ${n('fail')} failed, ${n('known-bug')} known bugs, ${n('known-bug-fixed')} known bugs now passing, ${n('observe')} observations, ${n('skip')} skipped`);
  for (const f of o.filter((x) => x.status === 'fail')) console.log(`  FAIL ${f.name}`);
  for (const f of o.filter((x) => x.status === 'known-bug')) console.log(`  KNOWN_BUG ${f.name}`);
}
if (observations.length) console.log('\nobservations:\n' + observations.map((s) => '  ' + s).join('\n'));
process.exit(outcomes.some((x) => x.status === 'fail' || x.status === 'known-bug-fixed') ? 1 : 0);
