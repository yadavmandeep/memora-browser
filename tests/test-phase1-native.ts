/**
 * Phase 1 agent-browser features on the native engine (NativeEngineAdapter / EngineAgentAPI):
 * actions, history, tabs and popups, waits, dialogs, emulation, downloads, PDF, screenshots.
 *   npx tsx tests/test-phase1-native.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { findSystemChrome } from '../src/engine/chrome-engine.js';
import { closeScreenshotRenderer } from '../src/engine/screenshot-renderer.js';

let passed = 0;
let skipped = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

// ── Fixtures ────────────────────────────────────────────────────────────────

const ACTIONS_PAGE = `<!DOCTYPE html><html><head><title>Actions</title></head><body>
<input id="t" value="ab"><input id="f" value="old"><textarea id="ta"></textarea>
<select id="s"><option value="x">Ex</option><option value="y">Why</option></select>
<select id="m" multiple><option value="1">One</option><option value="2">Two</option><option value="3">Three</option></select>
<input type="checkbox" id="c"><input type="radio" name="r" id="r1"><input type="radio" name="r" id="r2">
<button id="b">B</button><div id="h"><span id="hs">hover</span></div><div id="sc" style="overflow:auto">scroll</div>
<input type="file" id="up">
<div id="src" draggable="true">drag</div><div id="dst">drop</div>
<form id="fm" action="/submitted"><input id="q" name="q"></form>
<input id="k1"><input id="k2">
<a id="lnk" href="/b">to b</a>
<script>
  window.log = [];
  const rec = (id, types) => {
    const el = document.getElementById(id);
    for (const t of types) el.addEventListener(t, (e) => log.push(id + ':' + t + (e.button ? ':' + e.button : '') + (e.ctrlKey ? ':ctrl' : '') + (e.key ? ':' + e.key : '') + (t === 'click' || t === 'dblclick' ? ':d' + e.detail : '')));
  };
  rec('b', ['pointerdown', 'mousedown', 'focus', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu', 'auxclick']);
  rec('h', ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']);
  rec('t', ['focus', 'focusin', 'keydown', 'keypress', 'input', 'keyup', 'change']);
  rec('f', ['focus', 'beforeinput', 'input', 'change']);
  rec('s', ['input', 'change']);
  rec('m', ['change']);
  rec('c', ['click', 'change']);
  rec('sc', ['wheel', 'scroll']);
  rec('up', ['input', 'change']);
  window.addEventListener('scroll', () => log.push('window:scroll:' + window.scrollY));
  const src = document.getElementById('src'), dst = document.getElementById('dst');
  src.addEventListener('dragstart', (e) => { log.push('dragstart'); e.dataTransfer.setData('text/plain', 'payload'); });
  dst.addEventListener('dragenter', () => log.push('dragenter'));
  dst.addEventListener('dragover', (e) => { log.push('dragover'); e.preventDefault(); });
  dst.addEventListener('drop', (e) => { log.push('drop:' + e.dataTransfer.getData('text/plain')); e.preventDefault(); });
  src.addEventListener('dragend', () => log.push('dragend'));
</script></body></html>`;

const POPUP_PAGE = `<html><head><title>Popups</title></head><body>
<button id="open" onclick="window.open('/b')">open</button>
<a id="blank" href="/c" target="_blank">blank</a>
</body></html>`;

const DIALOG_PAGE = `<html><head><title>Dialogs</title></head><body>
<button id="ask" onclick="document.getElementById('out').textContent = String(confirm('Sure?')) + '|' + String(prompt('Name?', 'anon'))">ask</button>
<div id="out"></div>
</body></html>`;

const WAIT_PAGE = `<html><head><title>Waits</title></head><body><div id="gone">bye</div><div id="hide">shown</div></body></html>`;

const DL_PAGE = `<html><head><title>Downloads</title></head><body><a id="dl" href="/file.bin" download>get</a></body></html>`;

function pdfBytes(): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const content = Buffer.from('BT /F1 12 Tf 20 100 Td (Phase one PDF) Tj ET', 'latin1');
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets: number[] = [];
  let len = parts[0].length;
  objects.forEach((o, i) => {
    offsets.push(len);
    const chunk = o === null
      ? Buffer.concat([Buffer.from(`${i + 1} 0 obj\n<< /Length ${content.length} >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream\nendobj\n', 'latin1')])
      : Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1');
    parts.push(chunk);
    len += chunk.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(parts);
}

const PDF = pdfBytes();
const BIN = Buffer.from([0, 1, 2, 3, 0xff, 0xfe, 0x80, 0x0a, 0x0d, 0x00, 0xc3, 0x28]);
const seen = new Map<string, IncomingHttpHeaders>();

const server = createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  seen.set(u.pathname, req.headers);
  const html = (body: string) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body); };
  switch (u.pathname) {
    case '/actions': return html(ACTIONS_PAGE);
    case '/popup': return html(POPUP_PAGE);
    case '/dialogs': return html(DIALOG_PAGE);
    case '/waits': return html(WAIT_PAGE);
    case '/dl': return html(DL_PAGE);
    case '/a': case '/b': case '/c': return html(`<html><head><title>${u.pathname.slice(1).toUpperCase()}</title></head><body>page ${u.pathname}</body></html>`);
    case '/submitted': return html(`<html><head><title>Submitted</title></head><body>q=${u.searchParams.get('q')}</body></html>`);
    case '/slow': setTimeout(() => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('slow'); }, 400); return;
    case '/file.bin':
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="report.bin"' });
      return res.end(BIN);
    case '/doc.pdf':
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      return res.end(PDF);
    default:
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
  }
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-phase1-'));
// downloads and PDFs may only be written inside the output root
process.env.ORBIS_OUTPUT_DIR = tmp;
const engine = new NativeEngineAdapter();
// page values come from another realm: compare plain copies
const E = async (a: NativeEngineAdapter, code: string) => { const v = await a.evaluate(code); return v === undefined ? v : JSON.parse(JSON.stringify(v)); };
const ev = (code: string) => E(engine, code);
const log = async () => (await ev('window.log.splice(0)')) as string[];

try {
  console.log('\n▶ Actions');

  await test('click fires pointer/mouse/focus/click in order, with modifier and button flags', async () => {
    await engine.goto(`${base}/actions`);
    await log();
    await engine.act('#b', 'click');
    assert.deepEqual(await log(), ['b:pointerdown', 'b:mousedown', 'b:focus', 'b:pointerup', 'b:mouseup', 'b:click:d1']);
    await engine.act('#b', 'click', undefined, { modifiers: ['Control'] });
    assert.ok((await log()).includes('b:click:ctrl:d1'));
  });

  await test('dblclick: two clicks then dblclick; rightclick: button 2 + contextmenu', async () => {
    await engine.act('#b', 'dblclick');
    const l = await log();
    assert.deepEqual(l.filter(x => /click/.test(x)), ['b:click:d1', 'b:click:d2', 'b:dblclick:d2']);
    await engine.act('#b', 'rightclick');
    const r = await log();
    assert.ok(r.includes('b:mousedown:2') && r.includes('b:contextmenu:2'), r.join());
    assert.ok(!r.some(x => x.startsWith('b:click')), 'no click for the right button');
  });

  await test('hover fires over/enter/move', async () => {
    await engine.act('#h', 'hover');
    assert.deepEqual(await log(), ['h:pointerover', 'h:pointerenter', 'h:mouseover', 'h:mouseenter', 'h:mousemove']);
  });

  await test('focus sets activeElement and fires focus/focusin', async () => {
    await engine.act('#t', 'focus');
    assert.equal(await ev('document.activeElement.id'), 't');
    assert.deepEqual(await log(), ['t:focus', 't:focusin']);
  });

  await test('type replaces key by key; fill replaces with beforeinput/input/change', async () => {
    await engine.act('#t', 'type', 'cd');
    assert.equal(await ev('document.getElementById("t").value'), 'cd');
    const l = await log();
    assert.deepEqual(l.slice(0, 4), ['t:keydown:c', 't:keypress:c', 't:input', 't:keyup:c']);
    assert.equal(l.filter(x => x === 't:input').length, 2);
    assert.ok(l.includes('t:change'));
    await engine.act('#f', 'fill', 'new value');
    assert.equal(await ev('document.getElementById("f").value'), 'new value');
    assert.deepEqual(await log(), ['f:focus', 'f:beforeinput', 'f:input', 'f:change']);
  });

  await test('press: characters, Shift, Backspace, Control+A, Tab focus move, Enter submits', async () => {
    await engine.act('#k1', 'press', 'a');
    await engine.act('', 'press', undefined, { key: 'Shift+B' });
    assert.equal(await ev('document.getElementById("k1").value'), 'aB');
    await engine.act('', 'press', 'Backspace');
    assert.equal(await ev('document.getElementById("k1").value'), 'a');
    await engine.act('#k1', 'type', 'xyz');
    assert.equal(await ev('document.getElementById("k1").value'), 'xyz');
    await engine.act('', 'press', 'Control+A');
    await engine.act('', 'press', 'Backspace');
    assert.equal(await ev('document.getElementById("k1").value'), '');
    await engine.act('', 'press', 'Tab');
    assert.equal(await ev('document.activeElement.id'), 'k2');
    await engine.act('', 'press', 'Shift+Tab');
    assert.equal(await ev('document.activeElement.id'), 'k1');
    await engine.act('#q', 'fill', 'hello');
    const res = await engine.act('#q', 'press', 'Enter');
    assert.equal(res.url, `${base}/submitted?q=hello`);
    assert.equal(res.title, 'Submitted');
  });

  await test('select by value, by label, and multiple', async () => {
    await engine.goto(`${base}/actions`);
    await engine.act('#s', 'select', 'y');
    assert.equal(await ev('document.getElementById("s").value'), 'y');
    await engine.act('#s', 'select', undefined, { value: 'Ex' });
    assert.equal(await ev('document.getElementById("s").value'), 'x');
    await engine.act('#m', 'select', undefined, { value: ['1', 'Three'] });
    assert.deepEqual(await ev('Array.from(document.getElementById("m").selectedOptions).map(o => o.value)'), ['1', '3']);
    assert.deepEqual(await log(), ['s:input', 's:change', 's:input', 's:change', 'm:change']);
    await assert.rejects(engine.act('#s', 'select', undefined, { value: ['x', 'y'] }), /multiple/);
  });

  await test('check/uncheck toggle only when needed (via click); radio uncheck errors', async () => {
    await engine.act('#c', 'check');
    assert.equal(await ev('document.getElementById("c").checked'), true);
    await engine.act('#c', 'check');
    assert.deepEqual(await log(), ['c:click:d1', 'c:change']);
    await engine.act('#c', 'uncheck');
    assert.equal(await ev('document.getElementById("c").checked'), false);
    await engine.act('#r1', 'check');
    await engine.act('#r2', 'check');
    assert.deepEqual(await ev('[document.getElementById("r1").checked, document.getElementById("r2").checked]'), [false, true]);
    await assert.rejects(engine.act('#r2', 'uncheck'), /radio/);
  });

  await test('scroll: element and window positions, wheel + scroll events', async () => {
    await log();
    await engine.act('#sc', 'scroll', undefined, { direction: 'down', amount: 120 });
    assert.equal(await ev('document.getElementById("sc").scrollTop'), 120);
    await engine.act('', 'scroll', undefined, { direction: 'down', amount: 300 });
    assert.equal(await ev('window.scrollY'), 300);
    await engine.act('', 'scroll', undefined, { direction: 'up' });
    assert.equal(await ev('window.scrollY'), 0);
    assert.deepEqual(await log(), ['sc:wheel', 'sc:scroll', 'window:scroll:300', 'window:scroll:0']);
  });

  await test('upload sets files and fires input/change', async () => {
    const file = path.join(tmp, 'hello.txt');
    fs.writeFileSync(file, 'hello upload');
    await engine.act('#up', 'upload', undefined, { files: [file] });
    assert.equal(await ev('document.getElementById("up").files[0].name'), 'hello.txt');
    assert.deepEqual(await log(), ['up:input', 'up:change']);
  });

  await test('drag: dragstart/dragenter/dragover/drop/dragend with a shared DataTransfer', async () => {
    await engine.act('#src', 'drag', undefined, { toTarget: '#dst' });
    assert.deepEqual(await log(), ['dragstart', 'dragenter', 'dragover', 'drop:payload', 'dragend']);
  });

  console.log('\n▶ History');

  await test('goBack / goForward move through history; moved=false at the ends', async () => {
    const fresh = new NativeEngineAdapter();
    try {
      assert.deepEqual(await fresh.goBack(), { url: 'about:blank', moved: false });
      await fresh.goto(`${base}/a`);
      await fresh.act('', 'press', 'Tab');
      await fresh.goto(`${base}/b`);
      assert.deepEqual(await fresh.goBack(), { url: `${base}/a`, moved: true });
      assert.deepEqual(await fresh.goForward(), { url: `${base}/b`, moved: true });
      assert.deepEqual(await fresh.goForward(), { url: `${base}/b`, moved: false });
    } finally {
      await fresh.close();
    }
  });

  console.log('\n▶ Tabs');

  await test('window.open and target=_blank open tabs; list/switch/close', async () => {
    await engine.goto(`${base}/popup`);
    await engine.act('#open', 'click');
    let tabs = await engine.listTabs();
    assert.equal(tabs.length, 2);
    assert.equal(tabs.find(t => t.active)!.id, 't2');
    assert.ok((await engine.wait({ kind: 'load' })).ok);
    assert.equal((await engine.listTabs())[1].url, `${base}/b`);
    await engine.switchTab('t1');
    assert.equal((await ev('location.pathname')), '/popup');
    await engine.act('#blank', 'click');
    await engine.wait({ kind: 'url', value: '**/c' });
    tabs = await engine.listTabs();
    assert.deepEqual(tabs.map(t => [t.id, t.title, t.active]), [['t1', 'Popups', false], ['t2', 'B', false], ['t3', 'C', true]]);
    // window.open without user activation (evaluate, timers) is blocked, as in browsers
    assert.equal(await ev('window.open("/a")'), null);
    await ev('const spam = setInterval(() => open(location.href), 5); setTimeout(() => clearInterval(spam), 150)');
    await engine.wait({ kind: 'time', value: '250' });
    assert.equal((await engine.listTabs()).length, 3);
    assert.ok(engine.getLogs().some(l => l.text === `[popup blocked] ${base}/a`));
    assert.equal((await engine.listTabs()).find(t => t.active)!.id, 't3');
    tabs = await engine.closeTab();
    assert.equal(tabs.length, 2);
    assert.equal(tabs.find(t => t.active)!.id, 't2');
    for (const t of tabs) await engine.closeTab(t.id);
    tabs = await engine.listTabs();
    assert.equal(tabs.length, 1);
    assert.equal(tabs[0].url, 'about:blank');
    assert.ok(tabs[0].active);
    const nt = await engine.newTab(`${base}/a`);
    assert.equal(nt.title, 'A');
    await assert.rejects(engine.switchTab('t99'), /No tab/);
  });

  console.log('\n▶ Waits');

  await test('selector (visible/attached/detached/hidden), text, url (substring/glob/regex), function, time', async () => {
    await engine.goto(`${base}/waits`);
    await ev(`setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'Arrived late'; document.body.appendChild(d);
      document.getElementById('gone').remove(); document.getElementById('hide').setAttribute('style', 'display:none');
      history.pushState({}, '', '/waits/done?step=2'); window.ready = 1; }, 200)`);
    let r = await engine.wait({ kind: 'selector', value: '#late' });
    assert.ok(r.ok && r.elapsedMs >= 100, JSON.stringify(r));
    assert.ok((await engine.wait({ kind: 'selector', value: '#late', state: 'attached' })).ok);
    assert.ok((await engine.wait({ kind: 'selector', value: '#gone', state: 'detached' })).ok);
    assert.ok((await engine.wait({ kind: 'selector', value: '#hide', state: 'hidden' })).ok);
    assert.ok((await engine.wait({ kind: 'text', value: 'Arrived late' })).ok);
    assert.ok((await engine.wait({ kind: 'url', value: 'waits/done' })).ok);
    assert.ok((await engine.wait({ kind: 'url', value: '**/waits/*?step=2' })).ok);
    assert.ok((await engine.wait({ kind: 'url', value: '/step=\\d$/' })).ok);
    assert.ok((await engine.wait({ kind: 'function', value: 'window.ready === 1' })).ok);
    assert.ok((await engine.wait({ kind: 'function', value: 'Promise.resolve(true)' })).ok);
    r = await engine.wait({ kind: 'time', value: '120' });
    assert.ok(r.ok && r.elapsedMs >= 100);
  });

  await test('load / domcontentloaded / networkidle', async () => {
    await engine.goto(`${base}/waits`);
    assert.ok((await engine.wait({ kind: 'load' })).ok);
    assert.ok((await engine.wait({ kind: 'load', value: 'domcontentloaded' })).ok);
    // void: evaluate() would otherwise await the request itself
    await ev(`void fetch('/slow').then(r => r.text()).then(t => { window.slow = t; })`);
    const r = await engine.wait({ kind: 'load', value: 'networkidle' });
    // the 400 ms request, then 500 ms without one
    assert.ok(r.ok && r.elapsedMs >= 850, JSON.stringify(r));
    assert.equal(await ev('window.slow'), 'slow');
  });

  await test('timeouts return ok:false with a detail instead of throwing', async () => {
    for (const spec of [
      { kind: 'selector', value: '#never' },
      { kind: 'text', value: 'never there' },
      { kind: 'url', value: '/nope/' },
      { kind: 'function', value: 'window.never' },
    ] as const) {
      const r = await engine.wait({ ...spec, timeoutMs: 150 });
      assert.equal(r.ok, false);
      assert.match(r.detail, /Timeout 150ms/);
    }
  });

  console.log('\n▶ Dialogs');

  await test('alert/confirm/prompt under accept and dismiss are answered and recorded', async () => {
    await engine.goto(`${base}/dialogs`);
    engine.getDialogs(true);
    await engine.act('#ask', 'click');
    assert.equal(await ev('document.getElementById("out").textContent'), 'true|anon');
    engine.setDialogPolicy({ action: 'accept', promptText: 'Ada' });
    assert.equal(await ev('prompt("Who?")'), 'Ada');
    await ev('alert("Hello")');
    engine.setDialogPolicy({ action: 'dismiss' });
    await engine.act('#ask', 'click');
    assert.equal(await ev('document.getElementById("out").textContent'), 'false|null');
    const d = engine.getDialogs(true);
    assert.deepEqual(d.map(x => [x.type, x.message, x.handled, x.response ?? null]), [
      ['confirm', 'Sure?', 'accepted', null],
      ['prompt', 'Name?', 'accepted', 'anon'],
      ['prompt', 'Who?', 'accepted', 'Ada'],
      ['alert', 'Hello', 'accepted', null],
      ['confirm', 'Sure?', 'dismissed', null],
      ['prompt', 'Name?', 'dismissed', null],
    ]);
    assert.equal(d[1].defaultValue, 'anon');
    assert.equal(engine.getDialogs().length, 0);
    assert.ok(engine.getLogs().some(l => l.text.includes('[alert] Hello')));
    engine.setDialogPolicy({ action: 'accept' });
  });

  console.log('\n▶ Emulation');

  await test('defaults, viewport, matchMedia width/dark + change listener', async () => {
    const em = new NativeEngineAdapter();
    try {
      assert.deepEqual(em.getEmulation().viewport, { width: 1280, height: 800 });
      await em.goto(`${base}/a`);
      assert.equal(await E(em, 'innerWidth'), 1280);
      // the stealth screen, larger than the window, minus a taskbar
      assert.deepEqual(await E(em, '[screen.width, screen.height, screen.availHeight]'), [1920, 1080, 1040]);
      await E(em, `window.changes = []; matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => changes.push(e.matches));
        window.addEventListener('resize', () => changes.push('resize'))`);
      const st = await em.emulate({ viewport: { width: 400, height: 700 }, colorScheme: 'dark' });
      assert.deepEqual(st.viewport, { width: 400, height: 700 });
      assert.deepEqual(await E(em, '[innerWidth, innerHeight, screen.width, screen.availHeight]'), [400, 700, 1920, 1040]);
      await em.emulate({ viewport: { width: 2400, height: 1300 } });
      assert.deepEqual(await E(em, '[screen.width, screen.height, screen.availHeight]'), [2560, 1440, 1400]);
      await em.emulate({ viewport: { width: 400, height: 700 } });
      assert.equal(await E(em, 'matchMedia("(max-width: 500px)").matches'), true);
      assert.equal(await E(em, 'matchMedia("(min-width: 500px)").matches'), false);
      assert.equal(await E(em, 'matchMedia("screen and (400px <= width <= 400px) and (orientation: portrait)").matches'), true);
      assert.equal(await E(em, 'matchMedia("(prefers-color-scheme: dark)").matches'), true);
      assert.equal(await E(em, 'matchMedia("print").matches'), false);
      assert.deepEqual(await E(em, 'changes'), ['resize', true, 'resize', 'resize']);
      // emulation applies to tabs opened later
      await em.newTab(`${base}/b`);
      assert.equal(await E(em, 'innerWidth'), 400);
    } finally {
      await em.close();
    }
  });

  await test('locale: navigator.language, Intl default, Accept-Language header', async () => {
    const em = new NativeEngineAdapter({}, { emulation: { locale: 'de-DE', extraHTTPHeaders: { 'X-Phase': 'one' } } });
    try {
      await em.goto(`${base}/a`);
      assert.equal(seen.get('/a')!['accept-language'], 'de-DE,de;q=0.9');
      assert.equal(seen.get('/a')!['x-phase'], 'one');
      assert.deepEqual(await E(em, '[navigator.language, navigator.languages]'), ['de-DE', ['de-DE', 'de']]);
      assert.equal(await E(em, 'new Intl.NumberFormat().format(1234.5)'), '1.234,5');
      assert.equal(await E(em, '(1234.5).toLocaleString()'), '1.234,5');
      assert.equal(await E(em, 'Intl.DateTimeFormat().resolvedOptions().locale'), 'de-DE');
      await E(em, `void fetch('/b')`);
      await em.wait({ kind: 'load', value: 'networkidle' });
      assert.equal(seen.get('/b')!['accept-language'], 'de-DE,de;q=0.9');
    } finally {
      await em.close();
    }
  });

  await test('timezone: getTimezoneOffset, local getters, constructor, Intl and toString', async () => {
    const em = new NativeEngineAdapter({}, { emulation: { timezoneId: 'Asia/Kolkata' } });
    try {
      await em.goto(`${base}/a`);
      assert.equal(await E(em, 'new Date(0).getTimezoneOffset()'), -330);
      assert.deepEqual(await E(em, 'const d = new Date(Date.UTC(2024, 0, 1, 0, 0)); [d.getHours(), d.getMinutes(), d.getDate()]'), [5, 30, 1]);
      assert.equal(await E(em, 'new Date(2024, 0, 1, 5, 30).toISOString()'), '2024-01-01T00:00:00.000Z');
      assert.equal(await E(em, 'new Date("2024-01-01T05:30:00").toISOString()'), '2024-01-01T00:00:00.000Z');
      assert.equal(await E(em, 'new Date("2024-01-01").toISOString()'), '2024-01-01T00:00:00.000Z');
      // V8/ICU report the zone by its canonical ICU name, as Chrome does
      assert.match(await E(em, 'Intl.DateTimeFormat().resolvedOptions().timeZone'), /^Asia\/(Kolkata|Calcutta)$/);
      assert.equal(em.getEmulation().timezoneId, 'Asia/Kolkata');
      assert.match(await E(em, 'new Date(0).toString()'), /^Thu Jan 01 1970 05:30:00 GMT\+0530 \(/);
      assert.equal(await E(em, 'const x = new Date(Date.UTC(2024, 0, 1)); x.setHours(0, 0, 0, 0); x.toISOString()'), '2023-12-31T18:30:00.000Z');
      await em.emulate({ timezoneId: 'America/New_York' });
      assert.deepEqual(await E(em, '[new Date(Date.UTC(2024, 6, 1)).getTimezoneOffset(), new Date(Date.UTC(2024, 0, 1)).getTimezoneOffset()]'), [240, 300]);
      // spring-forward gap: 02:30 does not exist, V8 gives 03:30 EDT
      assert.equal(await E(em, 'new Date(2024, 2, 10, 2, 30).toISOString()'), '2024-03-10T07:30:00.000Z');
      assert.deepEqual(await E(em, 'const g = new Date(2024, 2, 10, 2, 30); [g.getHours(), g.getMinutes(), g.getTimezoneOffset()]'), [3, 30, 240]);
      // fall-back overlap: 01:30 happens twice, the earlier (EDT) instant wins
      assert.equal(await E(em, 'new Date(2024, 10, 3, 1, 30).toISOString()'), '2024-11-03T05:30:00.000Z');
      await em.emulate({ timezoneId: 'Europe/Berlin' });
      assert.equal(await E(em, 'new Date(2024, 9, 27, 2, 30).toISOString()'), '2024-10-27T00:30:00.000Z');
      assert.equal(await E(em, 'new Date("2024-10-27T02:30:00").getTimezoneOffset()'), -120);
      assert.equal(await E(em, 'new Date(2024, 2, 31, 2, 30).toISOString()'), '2024-03-31T01:30:00.000Z');
    } finally {
      await em.close();
    }
  });

  await test('geolocation: position, watch updates, PERMISSION_DENIED when null', async () => {
    const em = new NativeEngineAdapter();
    try {
      await em.goto(`${base}/a`);
      const get = 'new Promise(r => navigator.geolocation.getCurrentPosition(p => r([p.coords.latitude, p.coords.longitude, p.coords.accuracy]), e => r(e.code)))';
      assert.equal(await E(em, get), 1);
      await em.emulate({ geolocation: { latitude: 28.6, longitude: 77.2, accuracy: 10 } });
      assert.deepEqual(await E(em, get), [28.6, 77.2, 10]);
      await E(em, 'window.seenLat = []; navigator.geolocation.watchPosition(p => seenLat.push(p.coords.latitude))');
      await em.emulate({ geolocation: { latitude: 51.5, longitude: -0.1 } });
      await em.wait({ kind: 'function', value: 'seenLat.length === 2', timeoutMs: 2000 });
      assert.deepEqual(await E(em, 'seenLat'), [28.6, 51.5]);
      await em.emulate({ geolocation: null });
      assert.equal(await E(em, get), 1);
    } finally {
      await em.close();
    }
  });

  await test('offline: fetch fails, navigation fails, onLine + offline/online events', async () => {
    const em = new NativeEngineAdapter();
    try {
      await em.goto(`${base}/a`);
      await E(em, `window.net = []; addEventListener('offline', () => net.push('offline')); window.ononline = () => net.push('online')`);
      await em.emulate({ offline: true });
      assert.equal(await E(em, 'navigator.onLine'), false);
      // the screenshot/PDF renderers' subresources are blocked too
      assert.equal(em.page.fetcher.isAllowedSubresource(`${base}/style.css`), false);
      assert.equal(await E(em, `fetch('/b').then(() => 'ok', e => e.name + ': ' + e.message)`), 'TypeError: Failed to fetch');
      assert.equal(await E(em, `new Promise(r => { const x = new XMLHttpRequest(); x.open('GET', '/b'); x.onerror = () => r('error'); x.onload = () => r('load'); x.send(); })`), 'error');
      await assert.rejects(em.goto(`${base}/b`), /ERR_INTERNET_DISCONNECTED/);
      await em.emulate({ offline: false });
      assert.equal(await E(em, 'navigator.onLine'), true);
      assert.deepEqual(await E(em, 'net'), ['offline', 'online']);
      assert.equal((await em.goto(`${base}/b`)).status, 200);
    } finally {
      await em.close();
    }
  });

  await test('device "iPhone 15": viewport, UA (page + network), touch, coarse pointer', async () => {
    const em = new NativeEngineAdapter();
    try {
      const st = await em.emulate({ device: 'iPhone 15' });
      assert.equal(st.isMobile, true);
      assert.equal(st.hasTouch, true);
      assert.ok(st.deviceScaleFactor > 1);
      assert.match(st.userAgent, /iPhone/);
      await em.goto(`${base}/a`);
      assert.match(String(seen.get('/a')!['user-agent']), /iPhone/);
      assert.equal(seen.get('/a')!['sec-ch-ua'], undefined);
      assert.deepEqual(await E(em, '[innerWidth, innerHeight, devicePixelRatio]'), [st.viewport.width, st.viewport.height, st.deviceScaleFactor]);
      // the phone's physical screen, not the viewport
      assert.deepEqual(await E(em, '[screen.width, screen.height, screen.availHeight]'), [393, 852, 852]);
      assert.match(await E(em, 'navigator.userAgent'), /iPhone/);
      assert.deepEqual(await E(em, `['ontouchstart' in window, navigator.maxTouchPoints, matchMedia('(pointer: coarse)').matches, matchMedia('(hover: hover)').matches]`), [true, 5, true, false]);
      await assert.rejects(em.emulate({ device: 'No Such Phone 9000' }), /Unknown device/);
    } finally {
      await em.close();
    }
  });

  console.log('\n▶ Downloads, PDF, screenshots');

  await test('download by URL and by target: raw bytes, server filename, no overwrite', async () => {
    const dir = 'dl';
    const a = await engine.download({ url: `${base}/file.bin`, dir });
    assert.equal(a.filename, 'report.bin');
    assert.equal(a.mimeType, 'application/octet-stream');
    assert.equal(a.bytes, BIN.length);
    assert.ok(fs.readFileSync(a.path).equals(BIN));
    await engine.goto(`${base}/dl`);
    const b = await engine.download({ target: '#dl', dir });
    assert.equal(b.filename, 'report (1).bin');
    assert.ok(fs.readFileSync(b.path).equals(BIN));
    const c = await engine.download({ url: '/doc.pdf', dir, filename: 'mine.pdf' });
    assert.equal(c.filename, 'mine.pdf');
    assert.ok(fs.readFileSync(c.path).equals(PDF));
    assert.equal(path.dirname(a.path), path.join(tmp, 'dl'));
    await assert.rejects(engine.download({ url: `${base}/missing`, dir }), /HTTP 404/);
    // agent-chosen locations cannot leave the output root
    await assert.rejects(engine.download({ url: `${base}/file.bin`, dir: '../escape' }), /outside the output folder/);
    await assert.rejects(engine.download({ url: `${base}/file.bin`, dir: path.join(os.tmpdir(), 'elsewhere') }), /outside the output folder/);
  });

  await test('pdf of a served PDF document is byte-equal to the original', async () => {
    await engine.goto(`${base}/doc.pdf`);
    assert.equal(engine.getDocumentExtraction()?.kind, 'pdf');
    const r = await engine.pdf({ path: 'out.pdf' });
    assert.equal(r.source, 'original');
    assert.equal(r.bytes, PDF.length);
    assert.equal(r.path, path.join(tmp, 'pdf', 'out.pdf'));
    assert.ok(fs.readFileSync(r.path).equals(PDF));
    // never overwrites; never outside the output root
    assert.equal((await engine.pdf({ path: 'out.pdf' })).path, path.join(tmp, 'pdf', 'out (1).pdf'));
    await assert.rejects(engine.pdf({ path: path.join(os.tmpdir(), 'evil.pdf') }), /outside the output folder/);
  });

  const hasChrome = !!findSystemChrome() && process.env.ORBIS_SCREENSHOTS !== '0';
  if (hasChrome) {
    await test('fullPage screenshot and element screenshot (PNG); print-to-PDF of an HTML page', async () => {
      await engine.goto(`${base}/actions`);
      const full = await engine.screenshot({ fullPage: true });
      assert.equal(full.subarray(1, 4).toString('latin1'), 'PNG');
      const el = await engine.screenshot({ target: '#b' });
      assert.equal(el.subarray(1, 4).toString('latin1'), 'PNG');
      assert.ok(el.length < full.length);
      const r = await engine.pdf({ path: 'print.pdf' });
      assert.equal(r.source, 'print');
      assert.equal(fs.readFileSync(r.path).subarray(0, 5).toString('latin1'), '%PDF-');
    });
  } else {
    skipped++;
    console.log('  - screenshot / print-to-PDF skipped (no Chrome/Edge installed)');
    await test('pdf of an HTML page without Chrome explains the alternative', async () => {
      await engine.goto(`${base}/a`);
      await assert.rejects(engine.pdf({ path: 'x.pdf' }), /chrome engine/);
    });
  }
} finally {
  await engine.close();
  await closeScreenshotRenderer();
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(0);
