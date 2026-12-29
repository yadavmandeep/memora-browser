/**
 * Running Orbis as a service: size limits, access from web pages, broken clients, restarts after a crash,
 * sessions of the TypeScript and Python clients, recycling, printing over CDP
 *   npm run test:production
 */
process.env.ORBIS_NO_TELEMETRY = '1';
delete process.env.ORBIS_API_KEY;
delete process.env.MEMORA_API_KEY;
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { WebSocket } from 'ws';
import { MemoraBrowser } from '../src/engine/browser.js';
import { CDPServer } from '../src/cdp/server.js';
import { WebDriverServer } from '../src/webdriver/server.js';
import { RemoteOrbisAgent } from '../src/adapters/remote-agent.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const freePort = async () => { const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); const { port } = s.address() as AddressInfo; await new Promise(r => s.close(r)); return port; };
// Raw request: fetch() does not let a Host header through
const raw = (port: number, path: string, headers: Record<string, string> = {}, method = 'GET', body?: string | Buffer) => new Promise<{ status: number; text: string }>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => { const c: Buffer[] = []; res.on('data', d => c.push(d)); res.on('end', () => resolve({ status: res.statusCode!, text: Buffer.concat(c).toString('utf8') })); });
  req.on('error', reject);
  req.end(body);
});

const MB = 1024 * 1024;
const site = http.createServer((req, res) => {
  const path = req.url!.split('?')[0];
  const html = (body: string) => { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(body); };
  if (path === '/big') { res.writeHead(200, { 'content-type': 'text/html', 'content-length': String(50 * MB) }); res.write('<p>x'); return; }
  if (path === '/bomb') { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); res.end(zlib.gzipSync(Buffer.alloc(20 * MB, 'a'))); return; }
  if (path === '/chunks') { res.writeHead(200, { 'content-type': 'text/html' }); let n = 0; const t = setInterval(() => { res.write(Buffer.alloc(MB, 'b')); if (++n > 20) { clearInterval(t); res.end(); } }, 1); res.on('close', () => clearInterval(t)); return; }
  if (path === '/fetching') return html(`<p id=o>-</p><script>const o = document.getElementById('o'); fetch('/bomb').then(r => r.text()).then(t => { o.textContent = 'read ' + t.length; }, e => { o.textContent = 'failed'; })</script>`);
  if (path === '/small') { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); res.end(zlib.gzipSync('<title>small</title><p>ok</p>')); return; }
  if (path === '/set') { res.setHeader('set-cookie', `who=${req.url!.split('?')[1]}; Path=/`); return html('<p>set</p>'); }
  if (path === '/who') return html(`<p>cookie: ${req.headers.cookie ?? 'none'}</p>`);
  html('<title>T</title><form><input id=i name=i><button type=button>B</button></form>');
});
await new Promise<void>(r => site.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const port = await freePort();
const browser = new MemoraBrowser({ port, host: 'localhost' });
const server = new CDPServer(browser);
await server.start();
const base = `http://127.0.0.1:${port}`;

console.log('\nLimits');
await test('responses over the size limit end with an error, compressed or not; smaller ones load', async () => {
  const b = new MemoraBrowser({ network: { maxResponseMb: 5 } });
  const p = b.newPage();
  for (const path of ['/big', '/bomb', '/chunks']) await assert.rejects(p.goto(origin + path), /larger than 5 MB/, path);
  await p.goto(`${origin}/fetching`);
  assert.equal(p.querySelector('#o')!.textContent, 'failed');
  await p.goto(`${origin}/small`);
  assert.equal(p.title(), 'small');
  assert.equal(p.url, `${origin}/small`);
  b.close();
  const off = new MemoraBrowser({ network: { maxResponseMb: 0 } });
  const q = off.newPage();
  await q.goto(`${origin}/fetching`);
  assert.equal(q.querySelector('#o')!.textContent, `read ${20 * MB}`);
  off.close();
});

await test('request bodies: characters split over chunks stay whole, too large ones are refused', async () => {
  await fetch(`${base}/orbis/goto?url=${encodeURIComponent(origin)}`);
  const body = Buffer.from(JSON.stringify({ actionId: '#i', type: 'type', text: 'नमस्ते' }));
  const cut = body.indexOf(Buffer.from('न')) + 1;
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request(`${base}/orbis/act`, { method: 'POST' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
    req.on('error', reject);
    req.write(body.subarray(0, cut));
    setTimeout(() => req.end(body.subarray(cut)), 50);
  });
  assert.equal(status, 200);
  assert.equal(browser.defaultPage.evaluate('document.getElementById("i").value').result.value, 'नमस्ते');
  const large = await new Promise<number>((resolve, reject) => {
    const req = http.request(`${base}/orbis/act`, { method: 'POST', headers: { 'content-length': String(65 * MB) } }, res => { res.resume(); resolve(res.statusCode!); req.destroy(); });
    req.on('error', err => { if ((err as any).code !== 'ECONNRESET') reject(err); });
    req.write('{');
  });
  assert.equal(large, 413);
});

console.log('\nAccess');
await test('without a key, a server on this machine answers only to localhost and IP addresses (DNS rebinding)', async () => {
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `app.localhost:${port}`]) assert.equal((await raw(port, '/json/version', { host })).status, 200, host);
  for (const host of [`evil.example:${port}`, 'evil.example', 'localhost.evil.example']) assert.equal((await raw(port, '/json/version', { host })).status, 403, host);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/devtools/browser/x`, { headers: { host: `evil.example:${port}` } });
  await new Promise<void>((resolve, reject) => { ws.on('open', () => reject(new Error('opened'))); ws.on('error', () => resolve()); });

  const [withKey, wd] = [await freePort(), await freePort()];
  const s = new CDPServer(new MemoraBrowser({ port: withKey, host: 'localhost', apiKey: 'k1' }));
  await s.start();
  assert.equal((await raw(withKey, '/json/version', { host: 'orbis.internal', 'x-api-key': 'k1' })).status, 200);
  assert.equal((await raw(withKey, '/json/version', { host: 'orbis.internal', 'x-api-key': 'k2' })).status, 401);
  await s.stop();
  const w = new WebDriverServer({ port: wd, host: '127.0.0.1' });
  await w.start();
  assert.equal((await raw(wd, '/status', { host: 'evil.example' })).status, 403);
  assert.equal((await raw(wd, '/status')).status, 200);
  await w.stop();
});

await test('broken requests and WebSocket frames do not end the process', async () => {
  const send = (text: string | Buffer, then?: Buffer) => new Promise<void>(resolve => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    s.on('data', () => { if (then) { s.write(then); then = undefined; } });
    s.on('error', () => {});
    s.on('close', () => resolve());
    setTimeout(() => s.destroy(), 300);
  });
  const upgrade = (path: string) => `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`;
  await Promise.all([
    send('GET // HTTP/1.1\r\nHost: localhost\r\n\r\n'), send(upgrade('//')), send('nonsense\r\n\r\n'),
    // An unmasked frame with reserved bits: ws reports it as an error
    send(upgrade('/devtools/browser/x'), Buffer.from([0xff, 0xff, 1, 2, 3])),
  ]);
  assert.equal((await raw(port, '/health')).status, 200);
});

await test('a WebSocket client is turned away when there is no room for a page', async () => {
  const p = await freePort();
  const full = new MemoraBrowser({ port: p, host: 'localhost' });
  const s = new CDPServer(full);
  await s.start();
  Object.defineProperty(full, 'defaultPage', { get() { throw new Error('no room'); } });
  const code = await new Promise<number>(resolve => { const ws = new WebSocket(`ws://127.0.0.1:${p}/devtools/browser/x`); ws.on('error', () => {}); ws.on('close', c => resolve(c)); });
  assert.equal(code, 1013);
  await s.stop();
});

console.log('\nClients');
await test('TypeScript client: openSession() gives each client its own page and cookies', async () => {
  const [a, b, shared] = [1, 2, 3].map(() => new RemoteOrbisAgent(base));
  await Promise.all([a.openSession(), b.openSession()]);
  await Promise.all([a.goto(`${origin}/set?a`), b.goto(`${origin}/set?b`)]);
  await Promise.all([a.goto(`${origin}/who`), b.goto(`${origin}/who`), shared.goto(`${origin}/who`)]);
  assert.match(await a.markdown(), /who=a/);
  assert.match(await b.markdown(), /who=b/);
  assert.match(await shared.markdown(), /none/);
  await a.close(); await a.close(); await b.close(); await shared.close();
  assert.equal(JSON.parse((await raw(port, '/orbis/sessions')).text).sessions.length, 0);
  const gone = new RemoteOrbisAgent(base, { sessionId: 'nope' });
  await assert.rejects(gone.snapshot(), (e: any) => e.code === 'ERR_UNKNOWN_SESSION');
});

const python = ['python', 'python3'].find(cmd => { try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } });
await test(`Python client: isolated agents${python ? '' : ' (skipped: no Python)'}`, async () => {
  if (!python) return;
  const code = `
import sys; sys.path.insert(0, 'python')
from orbis import OrbisAgent, SessionClosedError
base, site = sys.argv[1:]
with OrbisAgent.connect(base, isolated=True) as a, OrbisAgent.connect(base, isolated=True) as b:
    a.goto(site + '/set?a'); b.goto(site + '/set?b'); a.goto(site + '/who'); b.goto(site + '/who')
    assert 'who=a' in a.markdown() and 'who=b' in b.markdown()
    lost = OrbisAgent(base, session_id=a.session_id)
plain = OrbisAgent.connect(base); plain.goto(site + '/who'); assert 'none' in plain.markdown(); plain.close()
try: lost.snapshot(); raise SystemExit('no error')
except SessionClosedError as e: print('ok', e.code)
`;
  const child = spawn(python, ['-c', code, base, origin], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  await new Promise(r => child.on('exit', r));
  assert.equal(out.trim(), 'ok 404');
});

await test('recycleAfter counts page loads and actions, frees memory and keeps every page open', async () => {
  const b = new MemoraBrowser({ recycleAfter: 4 });
  const pages = [b.newPage(), b.newPage()];
  await pages[0].goto(origin); await pages[1].goto(origin);
  pages[1].type('#i', 'x');
  assert.equal(b.getMemoryStats().operations, 3);
  await pages[1].click('button');
  assert.equal(b.getMemoryStats().operations, 0);
  assert.equal(b.activePageCount, 2);
  b.close();
});

await test('Playwright page.pdf() (needs Chrome or Edge)', async () => {
  const { chromium } = await import('playwright-core');
  const { findSystemChrome } = await import('../src/engine/chrome-engine.js');
  const client = await chromium.connectOverCDP(base);
  const page = await client.contexts()[0].newPage();
  await page.goto(origin);
  if (findSystemChrome()) assert.equal((await page.pdf({ format: 'A4' })).subarray(0, 5).toString(), '%PDF-');
  else await assert.rejects(page.pdf(), /Chrome/);
  await client.close();
});

console.log('\nRestarts');
const cli = (args: string[], env: Record<string, string> = {}): { child: ChildProcess; err: () => string } => {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'src/cli/index.ts', ...args], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...env } });
  let err = '';
  child.stderr!.on('data', d => { err += d; });
  return { child, err: () => err };
};
const until = async (what: string, check: () => Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check().catch(() => false)) return; await sleep(100); }
  throw new Error(`Timed out: ${what}`);
};
await test('--supervise starts the server again after a page used up its memory', async () => {
  const p = await freePort();
  const { child, err } = cli(['--port', String(p), '--supervise', '--max-memory', '300']);
  const exited = new Promise(r => child.on('exit', r));
  try {
    await until('start', async () => (await raw(p, '/health')).status === 200);
    const page = JSON.parse((await raw(p, '/json/new', {}, 'PUT')).text);
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    ws.on('error', () => {});
    await new Promise(r => ws.on('open', r));
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'const a = []; for (;;) a.push(new Array(1e5).fill({}).map(() => ({})))' } }));
    await until('restart', async () => /orbis_restarts_total 1/.test((await raw(p, '/metrics')).text), 60_000);
    assert.match(err(), /Starting it again/);
  } finally { child.kill(); await exited; }
  // The server goes with its supervisor
  await until('end', async () => raw(p, '/health').then(() => false, () => true), 15_000);
});

await test('a server that hangs is ended and started again', async () => {
  const code = `import { isSupervised, serveUntilStopped, supervise } from './src/cli/supervisor.ts';
    if (!isSupervised()) supervise({ hangMs: 2000 });
    else { serveUntilStopped(async () => {}); if (process.env.ORBIS_SUPERVISED_RESTARTS === '0') setTimeout(() => { for (;;) {} }, 100); else setTimeout(() => process.exit(0), 3500); }`;
  const fs = await import('node:fs');
  const file = `tests/.supervised-${process.pid}.ts`;
  fs.writeFileSync(file, code.replace('./src', '../src'));
  try {
    const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', file], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', d => { err += d; });
    assert.equal(await new Promise(r => child.on('exit', r)), 0);
    assert.equal(err.match(/has not answered/g)?.length, 1, err);
  } finally { fs.unlinkSync(file); }
});

await test('--supervise ends when the server cannot start', async () => {
  const { child } = cli(['--port', String(port), '--supervise']);
  assert.equal(await new Promise(r => child.on('exit', r)), 1);
});

await server.stop();
browser.close();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed\n`);
process.exit(0);
