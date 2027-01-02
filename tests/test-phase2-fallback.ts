/**
 * Phase 2: --engine auto. Pages load natively first; an unrendered app shell moves to Chrome with the
 * cookies, the choice is remembered per registrable domain in .orbis/engine-cache.json, and memora_engine
 * reports / overrides it.
 *   npx tsx tests/test-phase2-fallback.ts
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.env.ORBIS_NO_TELEMETRY = '1';
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-fallback-'));
process.env.ORBIS_OUTPUT_DIR = outDir;

const { MCPServer } = await import('../src/mcp/server.js');
const { findSystemChrome } = await import('../src/engine/chrome-engine.js');
if (!findSystemChrome()) {
  console.log('SKIP: Chrome/Edge not installed (engine fallback needs it)');
  process.exit(0);
}

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: any) {
    failed++;
    console.error(`  ✗ ${name}\n    ${String(e?.stack || e).split('\n').slice(0, 6).join('\n    ')}`);
  }
}

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const html = (body: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(body); };
  if (url.pathname === '/plain') {
    return html(`<!doctype html><title>Plain</title><h1>Plain page</h1><p>${'Server-rendered text that needs no scripts. '.repeat(10)}</p><a href="/spa">App</a>`, { 'set-cookie': 'sid=carried-over; Path=/' });
  }
  if (url.pathname === '/spa') {
    // Draws with a WebGL context before it renders: a real browser has one, the native engine answers null
    const cookie = JSON.stringify(req.headers.cookie || 'none');
    return html(`<!doctype html><title>App</title><body><div id="root"></div><script>
      document.createElement('canvas').getContext('webgl').clearColor(0, 0, 0, 1); Promise.resolve().then(() => {
        document.getElementById('root').innerHTML = '<h1>App rendered</h1><p>cookie: ' + ${cookie} + '</p><button>Do it</button>';
      });
    </script></body>`);
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
const port = (server.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;
const other = `http://localhost:${port}`;

let nextId = 1;
async function call(mcp: any, name: string, args: any = {}): Promise<{ text: string; isError: boolean }> {
  const res = await mcp.handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
  return { text: res.result.content[0].text, isError: !!res.result.isError };
}

console.log('\nPhase 2 engine fallback (--engine auto)');
const a: any = new MCPServer({}, 'auto');
try {
  await test('auto starts native; a server-rendered page stays native and is remembered', async () => {
    const r = await call(a, 'memora_browse', { url: `${base}/plain` });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Plain page/);
    assert.doesNotMatch(r.text, /switched to chrome/);
    const s = await call(a, 'memora_engine');
    assert.match(s.text, /Engine: native \| mode: auto/);
    assert.match(s.text, new RegExp(`127\\.0\\.0\\.1:${port}: native \\(native render was complete`));
  });

  await test('an app shell is re-run in Chrome with the cookies, and Chrome is remembered for the domain', async () => {
    const r = await call(a, 'memora_browse', { url: `${base}/spa` });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Engine: switched to chrome for 127\.0\.0\.1:\d+ \(app shell: little visible text/);
    assert.match(r.text, /empty mount node/);
    assert.match(r.text, /App rendered/);
    assert.match(r.text, /cookie: sid=carried-over/, 'the native session\'s cookie reached Chrome');
    const s = await call(a, 'memora_engine', { action: 'status' });
    assert.match(s.text, /Engine: chrome/);
    const cache = JSON.parse(fs.readFileSync(path.join(outDir, 'engine-cache.json'), 'utf8'));
    assert.equal(cache.domains[`127.0.0.1:${port}`].engine, 'chrome');
    assert.match(cache.domains[`127.0.0.1:${port}`].reason, /app shell/);
    assert.ok(Date.parse(cache.domains[`127.0.0.1:${port}`].updatedAt));
  });

  await test('a new domain starts native again; actions work on whichever engine is active', async () => {
    const r = await call(a, 'memora_browse', { url: `${other}/plain` });
    assert.match(r.text, /Engine: native \(default for a new domain\)/);
    assert.match(r.text, /Plain page/);
    const s = await call(a, 'memora_engine');
    assert.match(s.text, /Engine: native/);
    const back = await call(a, 'memora_browse', { url: `${base}/spa` });
    assert.match(back.text, /Engine: chrome \(remembered for 127\.0\.0\.1:\d+: app shell/);
    const act = await call(a, 'memora_act', { actionId: '@1', type: 'click' });
    assert.equal(act.isError, false, act.text);
  });

  await test('memora_engine use switches now, reloads the page and remembers the choice', async () => {
    await call(a, 'memora_browse', { url: `${other}/plain` });
    const u = await call(a, 'memora_engine', { action: 'use', engine: 'chrome' });
    assert.equal(u.isError, false, u.text);
    assert.match(u.text, /Switched to the chrome engine \(remembered for localhost:\d+\) and reloaded/);
    assert.match(u.text, /"App"/);
    const s = await call(a, 'memora_engine');
    assert.match(s.text, /localhost:\d+: chrome \(chosen with memora_engine/);
    const bad = await call(a, 'memora_engine', { action: 'use', engine: 'firefox' });
    assert.equal(bad.isError, true);
  });
} finally {
  await a.close();
}

const b: any = new MCPServer({}, 'auto');
try {
  await test('the remembered engine is used directly by a new server (engine-cache.json)', async () => {
    const r = await call(b, 'memora_browse', { url: `${base}/spa` });
    assert.match(r.text, /Engine: chrome \(remembered for 127\.0\.0\.1:\d+/);
    assert.doesNotMatch(r.text, /switched to chrome/);
    assert.match(r.text, /App rendered/);
  });
} finally {
  await b.close();
}

const fixed: any = new MCPServer({}, 'native');
try {
  await test('with a fixed engine, memora_engine reports it and refuses to switch', async () => {
    const s = await call(fixed, 'memora_engine');
    assert.match(s.text, /Engine: native \| mode: native \(fixed/);
    const u = await call(fixed, 'memora_engine', { action: 'use', engine: 'chrome' });
    assert.equal(u.isError, true);
    assert.match(u.text, /needs --engine auto/);
    // Fixed native: an app shell stays native (no fallback)
    const r = await call(fixed, 'memora_browse', { url: `${base}/spa` });
    assert.doesNotMatch(r.text, /App rendered/);
  });
} finally {
  await fixed.close();
}

server.close();
fs.rmSync(outDir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed (engine fallback)`);
process.exit(failed ? 1 : 0);
