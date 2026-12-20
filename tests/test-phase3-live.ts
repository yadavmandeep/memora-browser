/**
 * Phase 3: live view (token auth, Host check, MJPEG stream, take-over input) and video recording.
 * Chrome parts skip when no Chrome/Edge is installed.
 *   npx tsx tests/test-phase3-live.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http, { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FrameHub, type Frame, type FrameSource } from '../src/live/frames.js';
import { LiveViewServer, toCdpInput } from '../src/live/live-server.js';
import { VideoRecorder } from '../src/live/video.js';
import { ChromeEngine, findSystemChrome } from '../src/engine/chrome-engine.js';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { createPhase3Tools } from '../src/mcp/phase3-tools.js';
import { outputRoot } from '../src/engine/output-paths.js';

let passed = 0;
let skipped = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}

// Outputs go to a temp output root
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-p3-live-'));
process.env.ORBIS_OUTPUT_DIR = root;

// Raw GET with a chosen Host header (fetch() does not allow overriding it)
function get(port: number, p: string, host = `127.0.0.1:${port}`, bytes = 0): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, headers: { Host: host } }, (res) => {
      const chunks: Buffer[] = [];
      let n = 0;
      res.on('data', (c: Buffer) => {
        chunks.push(c); n += c.length;
        if (bytes && n >= bytes) { req.destroy(); resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }); }
      });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', (e: any) => (e.code === 'ECONNRESET' ? undefined : reject(e)));
    req.end();
  });
}

// A synthetic source: emits JPEG-ish frames on demand
class FakeSource implements FrameSource {
  readonly kind = 'screenshot' as const;
  emit: ((f: Frame) => void) | null = null;
  async start(on: (f: Frame) => void) { this.emit = on; }
  async stop() { this.emit = null; }
}
const jpeg = (n: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(`frame-${n}`), Buffer.from([0xff, 0xd9])]);

console.log('Live view server');

await test('token required, wrong Host refused, viewer + status + frame + MJPEG served', async () => {
  const src = new FakeSource();
  const hub = new FrameHub(src);
  const live = new LiveViewServer(hub, { status: () => ({ url: 'https://example.test/' }) });
  const url = new URL(await live.start());
  const port = Number(url.port);
  const tok = encodeURIComponent(live.token);
  try {
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(live.token.length >= 40);
    assert.equal((await get(port, '/')).status, 403);
    assert.equal((await get(port, '/?token=wrong')).status, 403);
    assert.equal((await get(port, `/?token=${tok}`, `rebind.attacker.example:${port}`)).status, 403);
    const viewer = await get(port, `/?token=${tok}`);
    assert.equal(viewer.status, 200);
    assert.match(String(viewer.headers['content-type']), /text\/html/);
    assert.equal(viewer.headers['referrer-policy'], 'no-referrer');
    assert.match(viewer.body.toString(), /stream\?token=/);
    assert.equal((await get(port, `/frame.jpg?token=${tok}`)).status, 204);
    src.emit!({ data: jpeg(1), timestamp: Date.now(), width: 800, height: 600 });
    const frame = await get(port, `/frame.jpg?token=${tok}`);
    assert.deepEqual(frame.body, jpeg(1));
    const status = JSON.parse((await get(port, `/status?token=${tok}`)).body.toString());
    assert.equal(status.url, 'https://example.test/');
    assert.equal(status.width, 800);
    assert.equal(status.takeover, false);
    const streamP = get(port, `/stream?token=${tok}`, undefined, 120);
    await new Promise((r) => setTimeout(r, 100));
    src.emit!({ data: jpeg(2), timestamp: Date.now() });
    const stream = await streamP;
    assert.match(String(stream.headers['content-type']), /multipart\/x-mixed-replace; boundary=orbisframe/);
    assert.ok(stream.body.includes(Buffer.from('--orbisframe')));
    assert.ok(stream.body.includes(Buffer.from('frame-1')) || stream.body.includes(Buffer.from('frame-2')));
    // Take-over is off: input refused
    const r = await fetch(`http://127.0.0.1:${port}/input?token=${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"type":"mousePressed","x":1,"y":1}' });
    assert.equal(r.status, 409);
    assert.equal((await fetch(`http://127.0.0.1:${port}/status`, { headers: { Authorization: `Bearer ${live.token}` } })).status, 200);
  } finally {
    await live.stop();
  }
  assert.equal(hub.active, false);
});

await test('viewer input maps to CDP Input events', () => {
  assert.deepEqual(toCdpInput({ type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 }), { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 } });
  assert.deepEqual(toCdpInput({ type: 'mouseWheel', x: 1, y: 2, deltaY: 100 }).params, { type: 'mouseWheel', x: 1, y: 2, button: 'none', clickCount: 0, deltaX: 0, deltaY: 100 });
  assert.deepEqual(toCdpInput({ type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' }).params, { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a' });
  assert.equal(toCdpInput({ type: 'keyDown', key: 'Enter', code: 'Enter' }).params.type, 'rawKeyDown');
  assert.throws(() => toCdpInput({ type: 'evil' } as any));
});

console.log('Video recording');

await test('frames saved under <output>/video/<name>/, HTML replay without ffmpeg', async () => {
  const src = new FakeSource();
  const hub = new FrameHub(src);
  const rec = new VideoRecorder(hub, { name: 'demo', ffmpeg: false });
  const dir = await rec.start();
  assert.equal(path.dirname(dir), path.join(root, 'video'));
  const t0 = Date.now();
  for (let i = 0; i < 3; i++) src.emit!({ data: jpeg(i), timestamp: t0 + i * 100 });
  const r = await rec.stop();
  assert.equal(r.frames, 3);
  assert.equal(r.encoder, 'html');
  assert.ok(r.replay && fs.existsSync(r.replay));
  const html = fs.readFileSync(r.replay!, 'utf8');
  assert.equal((html.match(/data:image\/jpeg;base64,/g) || []).length, 3);
  assert.ok(fs.existsSync(path.join(dir, 'frame-000002.jpg')));
  // A second recording with the same name never overwrites the first
  const rec2 = new VideoRecorder(new FrameHub(new FakeSource()), { name: 'demo', ffmpeg: false });
  assert.notEqual(await rec2.start(), dir);
  assert.equal((await rec2.stop()).frames, 0);
});

await test('a failing ffmpeg falls back to the HTML replay', async () => {
  const src = new FakeSource();
  // node is not ffmpeg: it rejects the arguments, which exercises the fallback
  const rec = new VideoRecorder(new FrameHub(src), { name: 'fallback', ffmpeg: process.execPath });
  await rec.start();
  src.emit!({ data: jpeg(1), timestamp: Date.now() });
  const r = await rec.stop();
  assert.equal(r.encoder, 'html');
  assert.ok(r.ffmpegError);
  assert.ok(r.replay && fs.existsSync(r.replay));
});

// ── Real engines ────────────────────────────────────────────────────────────

const PAGE = `<!doctype html><html><head><title>Live</title><style>body{margin:0}#b{position:absolute;left:20px;top:20px;width:200px;height:80px}#t{position:absolute;left:20px;top:150px;width:200px}</style></head><body>
<button id="b" onclick="this.textContent='clicked ' + (++window.n)">press</button><input id="t">
<script>window.n = 0; let k = 0; setInterval(() => { document.title = 'tick ' + (++k); }, 200);</script></body></html>`;
const site = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(PAGE); });
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

if (!findSystemChrome()) {
  skipped += 2;
  console.log('  - chrome live view / native screenshots: SKIP (no Chrome or Edge installed)');
} else {
  console.log('Chrome screencast + take-over');
  const chrome = new ChromeEngine({}, { headless: true });
  // Default page provider: ChromeEngine.getActivePage() (Hook 3c)
  const mod = createPhase3Tools({ live: { ffmpeg: false } });
  const ctx = { engine: chrome as any, currentUrl: async () => siteUrl, log: () => {} };
  try {
    await chrome.goto(siteUrl);
    await test('memora_live start (take-over) → frames stream → clicks and keys reach the page', async () => {
      const cls = await mod.classify('memora_live', { action: 'start', takeover: true }, ctx as any);
      assert.deepEqual([cls.capability, cls.also?.[0].capability], ['read', 'interact']);
      const out = await mod.call('memora_live', { action: 'start', takeover: true }, ctx as any);
      assert.match(out, /Chrome screencast/);
      assert.match(out, /Take-over is on/);
      const viewUrl = new URL(out.split('\n')[1]);
      const tok = viewUrl.searchParams.get('token')!;
      const base = `http://127.0.0.1:${viewUrl.port}`;
      let frame: Response | null = null;
      for (let i = 0; i < 50; i++) {
        frame = await fetch(`${base}/frame.jpg?token=${encodeURIComponent(tok)}`);
        if (frame.status === 200) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(frame!.status, 200);
      const img = Buffer.from(await frame!.arrayBuffer());
      assert.deepEqual([...img.subarray(0, 2)], [0xff, 0xd8]);
      const st = await (await fetch(`${base}/status?token=${encodeURIComponent(tok)}`)).json() as any;
      assert.equal(st.takeover, true);
      assert.ok(st.width > 0);
      const send = (b: any) => fetch(`${base}/input?token=${encodeURIComponent(tok)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
      assert.equal((await send({ type: 'mousePressed', x: 60, y: 50, button: 'left', clickCount: 1 })).status, 204);
      assert.equal((await send({ type: 'mouseReleased', x: 60, y: 50, button: 'left', clickCount: 1 })).status, 204);
      assert.equal(await chrome.evaluate('document.getElementById("b").textContent'), 'clicked 1');
      await send({ type: 'mousePressed', x: 60, y: 160, button: 'left', clickCount: 1 });
      await send({ type: 'mouseReleased', x: 60, y: 160, button: 'left', clickCount: 1 });
      for (const ch of 'hi') { await send({ type: 'keyDown', key: ch, code: `Key${ch.toUpperCase()}`, text: ch }); await send({ type: 'keyUp', key: ch, code: `Key${ch.toUpperCase()}` }); }
      assert.equal(await chrome.evaluate('document.getElementById("t").value'), 'hi');
      assert.equal((await send({ type: 'nope' })).status, 400);
      assert.equal((await fetch(`${base}/input?token=${encodeURIComponent(tok)}`, { method: 'POST', body: '{"type":"mousePressed"}' })).status, 415);
      const status = await mod.call('memora_live', { action: 'status', snapshot: true }, ctx as any);
      assert.match(status, /input events: 8/);
      const saved = /saved frame: (.+)$/m.exec(status)![1];
      assert.equal(path.dirname(saved), path.join(root, 'live'));
      assert.ok(fs.existsSync(saved));
    });

    await test('memora_record_video on Chrome while live view runs, then both stop', async () => {
      assert.equal((await mod.classify('memora_record_video', { action: 'start' }, ctx as any)).capability, 'download');
      assert.match(await mod.call('memora_record_video', { action: 'start', name: 'chrome-run' }, ctx as any), /Recording into/);
      await chrome.act('#b', 'click');
      await new Promise((r) => setTimeout(r, 800));
      const out = await mod.call('memora_record_video', { action: 'stop' }, ctx as any);
      assert.match(out, /HTML replay: .*replay\.html/);
      const frames = Number(/(\d+) frames/.exec(out)![1]);
      assert.ok(frames >= 2, out);
      assert.match(await mod.call('memora_live', { action: 'stop' }, ctx as any), /stopped/);
      assert.match(await mod.call('memora_live', { action: 'status' }, ctx as any), /not running/);
    });
  } finally {
    await mod.close?.();
    await chrome.close();
  }

  console.log('Native engine (screenshot polling)');
  const native = new NativeEngineAdapter();
  const nmod = createPhase3Tools({ live: { intervalMs: 300, ffmpeg: false } });
  const nctx = { engine: native as any, currentUrl: async () => siteUrl, log: () => {} };
  try {
    await native.goto(siteUrl);
    await test('memora_live on native streams screenshots; take-over is reported as unavailable', async () => {
      const out = await nmod.call('memora_live', { action: 'start', takeover: true }, nctx as any);
      assert.match(out, /screenshots every 300ms/);
      assert.match(out, /Take-over needs the Chrome engine/);
      const viewUrl = new URL(out.split('\n')[1]);
      const tok = encodeURIComponent(viewUrl.searchParams.get('token')!);
      let ok = false;
      for (let i = 0; i < 100 && !ok; i++) {
        ok = (await fetch(`http://127.0.0.1:${viewUrl.port}/frame.jpg?token=${tok}`)).status === 200;
        if (!ok) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(ok, 'no native frame');
      assert.equal((await fetch(`http://127.0.0.1:${viewUrl.port}/input?token=${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"type":"mousePressed"}' })).status, 409);
      assert.match(await nmod.call('memora_record_video', { action: 'start' }, nctx as any), /Recording into/);
      await native.act('#b', 'click');
      await new Promise((r) => setTimeout(r, 1200));
      const rec = await nmod.call('memora_record_video', { action: 'stop' }, nctx as any);
      assert.match(rec, /HTML replay/);
      await nmod.call('memora_live', { action: 'stop' }, nctx as any);
    });
  } finally {
    await nmod.close?.();
    await native.close();
  }
}

site.close();
assert.equal(outputRoot(), path.resolve(root));
fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed${skipped ? `, ${skipped} skipped` : ''}`);
