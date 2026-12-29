/**
 * memora_cache replay in tasks that matter: going on after a stop, repairing a recording, never sending twice,
 * checking the result, returning data instead of a page
 *   npm run test:replay            (native, then Chrome when installed)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

const engine = (process.argv[2] || 'native') as 'native' | 'chrome';
// Child process of the crash test: replays and is killed while the order is being sent
const child = process.argv[3] === 'child';
if (!child) process.env.ORBIS_OUTPUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-replay-'));
const { MCPServer } = await import('../src/mcp/server.js');
const { findSystemChrome } = await import('../src/engine/chrome-engine.js');
if (engine === 'chrome' && !findSystemChrome()) { console.log('SKIP: Chrome/Edge not installed'); process.exit(0); }

let id = 1;
const start = () => new MCPServer({}, engine) as any;
async function call(mcp: any, name: string, args: any = {}): Promise<{ text: string; isError: boolean }> {
  const res = await mcp.handleMessage({ jsonrpc: '2.0', id: id++, method: 'tools/call', params: { name, arguments: args } });
  return { text: res.result.content[0].text, isError: !!res.result.isError };
}
const replay = (mcp: any, args: any = {}) => call(mcp, 'memora_cache', { action: 'replay', name: 'order', ...args });
if (child) { await replay(start()); process.exit(0); }

const outDir = process.env.ORBIS_OUTPUT_DIR!;
let shape = 'normal';
let orders: string[] = [];
let onOrder: (() => boolean) | null = null;
const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const html = (body: string) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>Shop</title><body>${body}</body>`); };
  if (url.pathname === '/order') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      orders.push(new URLSearchParams(body).get('item')!);
      if (onOrder?.()) return;
      html(shape === 'soldout' ? '<h1>Sold out</h1>' : `<h1>Order placed</h1><p>Item: <b id="item">${orders.at(-1)}</b></p>`);
    });
    return;
  }
  const button = {
    renamed: '<input type="submit" class="go" value="Send it">',
    twins: '<button name="b">Buy</button><button name="b">Buy</button>',
  }[shape] ?? '<button id="buy" name="b">Buy</button>';
  if (url.pathname === '/stats') { req.resume(); res.writeHead(204); res.end(); return; }
  html(`<script>fetch('/stats', { method: 'POST' }); document.addEventListener('input', () => navigator.sendBeacon('/stats', 'typed'));</script><h1>Shop</h1><form method="post" action="/order"><input id="item" name="item" placeholder="Item">${button}</form>`);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  shape = 'normal'; orders = []; onOrder = null;
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
const idOf = (text: string, re: RegExp) => text.split('\n').find((l) => re.test(l))!.match(/\[(@\d+)\]/)![1];
const file = path.join(outDir, 'cache', 'order.json');
const recording = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const marks = () => fs.readdirSync(path.join(outDir, 'cache', 'runs'));

console.log(`\nReplay (${engine})`);
let mcp = start();
try {
  await test('records which step sends, the data step and what success looks like', async () => {
    await call(mcp, 'memora_cache', { action: 'start', name: 'order' });
    const page = await call(mcp, 'memora_browse', { url: base });
    await call(mcp, 'memora_act', { actionId: idOf(page.text, /placeholder="Item"/), type: 'fill', text: 'tea' });
    await call(mcp, 'memora_act', { actionId: idOf(page.text, /"Buy"/), type: 'click' });
    await call(mcp, 'memora_extract', { selector: '#item' });
    const wrong = await call(mcp, 'memora_cache', { action: 'stop', expect: 'Thank you' });
    assert.ok(wrong.isError && /does not show "Thank you"/.test(wrong.text), wrong.text);
    const stop = await call(mcp, 'memora_cache', { action: 'stop', expect: 'Order placed Item: {{item}}' });
    assert.equal(stop.isError, false, stop.text);
    assert.deepEqual(recording().steps.map((s: any) => !!s.sends), [false, false, true, false]);
  });
  await test('returns the data, not the page, and confirms the result', async () => {
    const r = await replay(mcp, { params: { item: 'coffee' } });
    assert.match(r.text, /4 step\(s\), result confirmed/);
    assert.match(r.text.split('--- Output of the last step ---')[1], /coffee/);
    assert.ok(r.text.length < 700, `${r.text.length} characters`);
    assert.deepEqual(orders, ['coffee']);
    assert.deepEqual(marks(), []);
  });
  await test('a changed button: "fix" goes on from there, and the recording learns it', async () => {
    shape = 'renamed';
    const r = await replay(mcp);
    assert.match(r.text, /stopped at step 3 of 4/);
    assert.deepEqual(orders, []);
    const fixed = await replay(mcp, { fix: idOf(r.text, /Send it/) });
    assert.match(fixed.text, /Replayed "order" without the model: 2 step\(s\), result confirmed/);
    assert.match(fixed.text, /recording repaired/);
    assert.deepEqual(orders, ['tea']);
    const again = await replay(mcp);
    assert.match(again.text, /4 step\(s\), result confirmed/);
    assert.deepEqual(orders, ['tea', 'tea']);
    // Back to the first shape for the next tests
    shape = 'normal';
    const back = await replay(mcp);
    const snap = await replay(mcp, { fix: idOf(back.text, /"Buy"/) });
    assert.match(snap.text, /result confirmed/);
  });
  await test('"from" goes on after a step done by hand; both need a stopped replay', async () => {
    shape = 'renamed';
    const r = await replay(mcp);
    await call(mcp, 'memora_act', { actionId: idOf(r.text, /Send it/), type: 'click' });
    const rest = await replay(mcp, { from: 4 });
    assert.match(rest.text, /1 step\(s\), result confirmed/);
    assert.deepEqual(orders, ['tea']);
    for (const bad of [{ from: 4 }, { fix: '@1' }]) assert.ok((await replay(mcp, bad)).isError);
  });
  await test('does not guess between equal buttons when the step sends something', async () => {
    shape = 'twins';
    const rec = recording(); delete rec.steps[2].targets.actionId.domId; rec.steps[2].targets.actionId.selector = 'x'; rec.steps[2].args.actionId = '@99';
    const saved = fs.readFileSync(file); fs.writeFileSync(file, JSON.stringify(rec));
    const r = await replay(mcp);
    fs.writeFileSync(file, saved);
    assert.match(r.text, /several elements .* equally well/);
    assert.deepEqual(orders, []);
  });
  await test('steps that ran without the expected result are not a success, and are not sent again', async () => {
    shape = 'soldout';
    const r = await replay(mcp, { params: { item: 'cake' } });
    assert.match(r.text, /stopped after the last step: every step ran, but the page does not show "Order placed Item: cake"/);
    const again = await replay(mcp, { params: { item: 'cake' } });
    assert.match(again.text, /not started: .* step 3 .* was carried out/);
    assert.deepEqual(orders, ['cake']);
    shape = 'normal';
    // Something else is another task; "rerun" is the deliberate way
    assert.match((await replay(mcp, { params: { item: 'milk' } })).text, /result confirmed/);
    assert.match((await replay(mcp, { params: { item: 'cake' }, rerun: true })).text, /result confirmed/);
    assert.deepEqual(marks(), []);
  });
  await test('killed while the order is being sent: a new process does not send it again', async () => {
    const proc = spawn(process.execPath, [...process.execArgv, process.argv[1], engine, 'child'], { stdio: 'ignore', env: process.env });
    const gone = new Promise<void>((r) => proc.on('exit', () => r()));
    const late = setTimeout(() => proc.kill('SIGKILL'), 40_000);
    onOrder = () => { proc.kill('SIGKILL'); return true; };
    await gone;
    clearTimeout(late);
    assert.deepEqual(orders, ['tea']);
    onOrder = null;
    await mcp.close();
    mcp = start();
    const r = await replay(mcp);
    assert.match(r.text, /not started: .* may have been carried out/);
    assert.deepEqual(orders, ['tea']);
  });
} finally {
  await mcp.close();
  server.closeAllConnections();
  server.close();
  fs.rmSync(outDir, { recursive: true, force: true });
}
console.log(`\n${passed} passed (${engine})`);
process.exit(0);
