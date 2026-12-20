/**
 * Phase 1 agent surface on the Chrome engine: actions, history, tabs, waits, dialogs, emulation,
 * downloads, PDF, screenshots, persistent profiles and attaching to a running Chrome over CDP.
 *   npx tsx tests/test-phase1-chrome.ts
 *
 * Needs an installed Chrome or Edge; prints SKIP and exits 0 without one.
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { ChromeEngine, findSystemChrome } from '../src/engine/chrome-engine.js';

const chromePath = findSystemChrome();
if (!chromePath) {
  console.log('SKIP test-phase1-chrome: no Chrome or Edge installed');
  process.exit(0);
}

let passed = 0;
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

const VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title>${VIEWPORT_META}</head><body>${body}</body></html>`;

const ACTIONS = page('Actions', `
<style>
  body { margin: 0; font: 14px sans-serif; }
  #controls { position: absolute; top: 0; left: 0; width: 300px; }
  #scroller { position: absolute; top: 0; right: 0; width: 150px; height: 100px; overflow: auto; }
  #src, #dst { width: 80px; height: 40px; border: 1px solid #000; margin: 4px; }
  #spacer { height: 3000px; }
  #far { height: 30px; }
</style>
<div id="controls">
  <button id="btn">btn</button>
  <button id="dbl">dbl</button>
  <div id="ctx">ctx</div>
  <div id="hov">hov</div>
  <input id="inp">
  <input id="fill" value="old">
  <select id="sel"><option value="a">Alpha</option><option value="b">Beta</option></select>
  <input id="chk" type="checkbox">
  <input id="file" type="file">
  <div id="src" draggable="true">drag</div>
  <div id="dst">drop</div>
</div>
<div id="scroller"><div style="height:1000px">inner</div></div>
<div id="spacer"></div>
<div id="far">far</div>
<script>
  const S = window.S = { clicks: [], keys: [] };
  const $ = (id) => document.getElementById(id);
  $('btn').addEventListener('click', (e) => S.clicks.push({ shift: e.shiftKey, detail: e.detail }));
  $('dbl').addEventListener('dblclick', () => S.dbl = true);
  $('ctx').addEventListener('contextmenu', (e) => { e.preventDefault(); S.right = true; });
  $('hov').addEventListener('mouseenter', () => S.hover = true);
  $('inp').addEventListener('focus', () => S.focus = true);
  $('inp').addEventListener('keydown', (e) => S.keys.push(e.key));
  $('chk').addEventListener('change', (e) => S.checked = e.target.checked);
  $('file').addEventListener('change', (e) => S.file = e.target.files[0] && e.target.files[0].name);
  $('src').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'x'));
  $('dst').addEventListener('dragover', (e) => e.preventDefault());
  $('dst').addEventListener('drop', (e) => { e.preventDefault(); S.dropped = true; });
</script>`);

const DIALOGS = page('Dialogs', `
<button id="alert" onclick="alert('Hello there')">a</button>
<button id="confirm" onclick="window.C = confirm('Sure?')">c</button>
<button id="prompt" onclick="window.P = prompt('Name?', 'def')">p</button>`);

const LATER = page('Later', `
<div id="out"></div>
<script>
  setTimeout(() => {
    const d = document.createElement('div'); d.id = 'late'; d.textContent = 'Ready now'; document.body.appendChild(d);
    window.flag = 1;
  }, 300);
  setTimeout(() => history.pushState({}, '', '/later/done?step=2'), 400);
</script>`);

const PDF_FIXTURE = Buffer.from([
  '%PDF-1.4',
  '1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj',
  '2 0 obj <</Type/Pages/Kids[3 0 R]/Count 1>> endobj',
  '3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>> endobj',
  '4 0 obj <</Length 41>> stream',
  'BT /F1 12 Tf 20 100 Td (Hello PDF) Tj ET',
  'endstream endobj',
  '5 0 obj <</Type/Font/Subtype/Type1/BaseFont/Helvetica>> endobj',
  'trailer <</Root 1 0 R>>',
  '%%EOF',
].join('\n'), 'latin1');

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const html = (body: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };
  switch (url.pathname) {
    case '/actions': return html(ACTIONS);
    case '/p1': return html(page('P1', '<h1>one</h1>'));
    case '/p2': return html(page('P2', '<h1>two</h1>'));
    case '/popup': return html(page('Popup', `<a id="blank" href="/p2" target="_blank">blank</a>
      <button id="open" onclick="window.open('/p1')">open</button>`));
    case '/later': return html(LATER);
    case '/dialogs': return html(DIALOGS);
    case '/redir':
      res.writeHead(302, { location: `http://localhost:${(server.address() as AddressInfo).port}/file.bin` });
      return res.end();
    case '/popup-blocked': return html(page('PB', `<button id="go" onclick="window.open('http://localhost:${(server.address() as AddressInfo).port}/p1')">go</button>`));
    case '/userpage': return html(page('User', '<p>the user\'s own tab</p>'));
    case '/probe': return html(page('Probe', '<p>probe</p>'));
    case '/tall': return html(page('Tall', '<div style="height:2600px;background:linear-gradient(#fff,#888)">tall</div>'));
    case '/file.bin':
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': 'attachment; filename="report data.txt"' });
      return res.end('hello download');
    case '/dl': return html(page('DL', '<a id="dl" href="/file.bin">get</a>'));
    case '/doc.pdf':
      res.writeHead(200, { 'content-type': 'application/pdf' });
      return res.end(PDF_FIXTURE);
    case '/setcookie':
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'persist=yes; Max-Age=3600; Path=/' });
      return res.end(page('Set', 'set'));
    case '/readcookie': return html(page('Read', `<pre id="c">${req.headers.cookie || ''}</pre>`));
    default:
      res.writeHead(404);
      res.end('nope');
  }
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-phase1-'));
// Downloads and PDFs may only be written under the output root; point it at a temp folder for this run
const outRoot = path.join(tmp, 'out');
process.env.ORBIS_OUTPUT_DIR = outRoot;

const engine = new ChromeEngine({});
const S = () => engine.evaluate('window.S');

try {
  await test('act: click options, dblclick, rightclick, hover, focus, press, fill, type, select, check, upload, drag', async () => {
    await engine.goto(`${base}/actions`);
    await engine.act('#btn', 'click');
    await engine.act('#btn', 'click', undefined, { modifiers: ['Shift'], clickCount: 2 });
    await engine.act('#dbl', 'dblclick');
    await engine.act('#ctx', 'rightclick');
    await engine.act('#hov', 'hover');
    await engine.act('#inp', 'focus');
    await engine.act('#inp', 'press', undefined, { key: 'a' });
    await engine.act('', 'press', undefined, { key: 'Enter' }); // focused element
    await engine.act('#fill', 'fill', 'new value');
    await engine.act('#inp', 'type', 'typed'); // existing behaviour
    await engine.act('#sel', 'select', undefined, { value: 'Beta' }); // by label
    assert.equal(await engine.evaluate(`document.getElementById('sel').value`), 'b');
    await engine.act('#sel', 'select', 'a'); // by value
    await engine.act('#chk', 'check');
    const s1 = await S();
    await engine.act('#chk', 'uncheck');
    const upload = path.join(tmp, 'upload-me.txt');
    fs.writeFileSync(upload, 'x');
    await engine.act('#file', 'upload', undefined, { files: [upload] });
    await engine.act('#src', 'drag', undefined, { toTarget: '#dst' });

    const s = await S();
    assert.equal(s.clicks.length, 3);
    assert.equal(s.clicks[2].shift, true);
    assert.equal(s.dbl, true);
    assert.equal(s.right, true);
    assert.equal(s.hover, true);
    assert.equal(s.focus, true);
    assert.deepEqual(s.keys, ['a', 'Enter']);
    assert.equal(await engine.evaluate(`document.getElementById('fill').value`), 'new value');
    assert.equal(await engine.evaluate(`document.getElementById('inp').value`), 'typed');
    assert.equal(await engine.evaluate(`document.getElementById('sel').value`), 'a');
    assert.equal(s1.checked, true);
    assert.equal(s.checked, false);
    assert.equal(s.file, 'upload-me.txt');
    assert.equal(s.dropped, true);
  });

  await test('act scroll: page by direction, element into view, element by amount', async () => {
    await engine.goto(`${base}/actions`);
    await engine.act('', 'scroll', undefined, { direction: 'down' });
    const y = await engine.evaluate('window.scrollY');
    assert.ok(y >= 700, `page scrolled one viewport (scrollY=${y})`);
    await engine.act('#far', 'scroll');
    const inView = await engine.evaluate(`(() => { const r = document.getElementById('far').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`);
    assert.equal(inView, true);
    await engine.act('#scroller', 'scroll', undefined, { direction: 'down', amount: 50 });
    assert.equal(await engine.evaluate(`document.getElementById('scroller').scrollTop`), 50);
  });

  await test('goBack / goForward, moved=false at either end', async () => {
    await engine.goto(`${base}/p1`);
    await engine.goto(`${base}/p2`);
    let r = await engine.goBack();
    assert.deepEqual(r, { url: `${base}/p1`, moved: true });
    r = await engine.goForward();
    assert.deepEqual(r, { url: `${base}/p2`, moved: true });
    r = await engine.goForward();
    assert.equal(r.moved, false);
    const t = await engine.newTab();
    assert.equal((await engine.goBack()).moved, false);
    await engine.closeTab(t.id);
  });

  await test('tabs: target=_blank and window.open become tabs; switch and close; never zero tabs', async () => {
    await engine.goto(`${base}/popup`);
    const first = (await engine.listTabs()).find((t) => t.active)!;
    await engine.act('#blank', 'click');
    await engine.act('#open', 'click');
    let tabs = await engine.listTabs();
    assert.equal(tabs.length, 3);
    assert.equal(new Set(tabs.map((t) => t.id)).size, 3);
    assert.equal(tabs.filter((t) => t.active).length, 1);
    const p2 = tabs.find((t) => t.url === `${base}/p2`)!;
    assert.ok(p2, 'target=_blank tab listed');
    const sw = await engine.switchTab(p2.id);
    assert.equal(sw.active, true);
    assert.equal(sw.title, 'P2');
    assert.equal(await engine.evaluate('location.pathname'), '/p2');
    tabs = await engine.closeTab(); // the active one
    assert.equal(tabs.length, 2);
    assert.ok(!tabs.some((t) => t.id === p2.id));
    for (const t of tabs) if (t.id !== first.id) await engine.closeTab(t.id);
    tabs = await engine.closeTab(first.id);
    assert.equal(tabs.length, 1);
    assert.notEqual(tabs[0].id, first.id);
    assert.equal(tabs[0].active, true);
    const nt = await engine.newTab(`${base}/p1`);
    assert.equal(nt.title, 'P1');
    assert.equal((await engine.listTabs()).length, 2);
    await engine.closeTab(tabs[0].id);
    assert.match(engine.getLogs().map((l) => l.text).join('\n'), /\[tab\] opened t\d+/);
  });

  await test('wait: selector, @id, text, url (substring, glob, regex), load, function, time, timeout', async () => {
    await engine.goto(`${base}/later`);
    let r = await engine.wait({ kind: 'selector', value: '#late', timeoutMs: 5000 });
    assert.equal(r.ok, true, r.detail);
    r = await engine.wait({ kind: 'text', value: 'Ready now', timeoutMs: 5000 });
    assert.equal(r.ok, true, r.detail);
    r = await engine.wait({ kind: 'function', value: 'window.flag === 1', timeoutMs: 5000 });
    assert.equal(r.ok, true, r.detail);
    r = await engine.wait({ kind: 'url', value: 'step=2', timeoutMs: 5000 });
    assert.equal(r.ok, true, r.detail);
    r = await engine.wait({ kind: 'url', value: `${base}/later/*`, timeoutMs: 1000 });
    assert.equal(r.ok, true, r.detail);
    r = await engine.wait({ kind: 'url', value: '/done\\?step=\\d$/', timeoutMs: 1000 });
    assert.equal(r.ok, true, r.detail);
    r = await engine.wait({ kind: 'load', value: 'load', timeoutMs: 5000 });
    assert.equal(r.ok, true, r.detail);
    r = await engine.wait({ kind: 'time', value: '150' });
    assert.equal(r.ok, true);
    assert.ok(r.elapsedMs >= 140);
    r = await engine.wait({ kind: 'selector', value: '#late', state: 'detached', timeoutMs: 300 });
    assert.equal(r.ok, false);
    r = await engine.wait({ kind: 'text', value: 'never appears', timeoutMs: 300 });
    assert.equal(r.ok, false);
    assert.match(r.detail, /timeout/i);
    assert.ok(r.elapsedMs >= 290 && r.elapsedMs < 5000);
    r = await engine.wait({ kind: 'url', value: 'nowhere', timeoutMs: 200 });
    assert.equal(r.ok, false);
    // @id targets from the snapshot
    const snap = await engine.getSemanticSnapshot();
    const id = snap.actions[0]?.actionId;
    if (id) {
      r = await engine.wait({ kind: 'selector', value: id, state: 'attached', timeoutMs: 2000 });
      assert.equal(r.ok, true, r.detail);
    }
    r = await engine.wait({ kind: 'selector', value: '@nope', timeoutMs: 200 });
    assert.equal(r.ok, false);
  });

  await test('dialogs: accept by default, prompt text, dismiss policy, records and logs', async () => {
    await engine.goto(`${base}/dialogs`);
    engine.getDialogs(true);
    await engine.act('#alert', 'click');
    await engine.act('#confirm', 'click');
    await engine.act('#prompt', 'click');
    assert.equal(await engine.evaluate('window.C'), true);
    assert.equal(await engine.evaluate('window.P'), 'def');
    engine.setDialogPolicy({ action: 'accept', promptText: 'Zed' });
    await engine.act('#prompt', 'click');
    assert.equal(await engine.evaluate('window.P'), 'Zed');
    engine.setDialogPolicy({ action: 'dismiss' });
    await engine.act('#confirm', 'click');
    await engine.act('#prompt', 'click');
    assert.equal(await engine.evaluate('window.C'), false);
    assert.equal(await engine.evaluate('window.P'), null);
    const d = engine.getDialogs(true);
    assert.deepEqual(d.map((x) => `${x.type}:${x.handled}`), [
      'alert:accepted', 'confirm:accepted', 'prompt:accepted', 'prompt:accepted', 'confirm:dismissed', 'prompt:dismissed',
    ]);
    assert.equal(d[0].message, 'Hello there');
    assert.equal(d[2].defaultValue, 'def');
    assert.equal(d[3].response, 'Zed');
    assert.equal(d[3].url, `${base}/dialogs`);
    assert.equal(engine.getDialogs().length, 0);
    assert.match(engine.getLogs().map((l) => l.text).join('\n'), /\[dialog\] alert "Hello there" -> accepted/);
    engine.setDialogPolicy({ action: 'accept' });
  });

  await test('emulate: viewport, device, locale, timezone, geolocation, color scheme, offline; new tabs inherit', async () => {
    await engine.goto(`${base}/probe`);
    const def = engine.getEmulation();
    assert.deepEqual(def.viewport, { width: 1280, height: 800 });
    assert.equal(await engine.evaluate('innerWidth'), 1280);

    let st = await engine.emulate({ viewport: { width: 800, height: 600 } });
    assert.deepEqual(st.viewport, { width: 800, height: 600 });
    assert.equal(await engine.evaluate('innerWidth'), 800);

    st = await engine.emulate({ device: 'Pixel 7' });
    assert.equal(st.isMobile, true);
    assert.equal(st.viewport.width, 412);
    await engine.goto(`${base}/probe`);
    assert.equal(await engine.evaluate('innerWidth'), 412);
    assert.equal(await engine.evaluate('devicePixelRatio'), 2.625);
    assert.match(await engine.evaluate('navigator.userAgent'), /Pixel 7/);
    assert.ok((await engine.evaluate('navigator.maxTouchPoints')) > 0);

    st = await engine.emulate({ locale: 'de-DE', timezoneId: 'Asia/Tokyo', geolocation: { latitude: 48.85, longitude: 2.35 }, colorScheme: 'dark' });
    assert.equal(st.locale, 'de-DE');
    assert.equal(st.timezoneId, 'Asia/Tokyo');
    assert.deepEqual(st.geolocation, { latitude: 48.85, longitude: 2.35, accuracy: 0 });
    assert.equal(st.colorScheme, 'dark');
    assert.equal(st.isMobile, true, 'earlier settings are kept');
    assert.equal(await engine.evaluate('navigator.language'), 'de-DE');
    assert.equal(await engine.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'Asia/Tokyo');
    assert.equal(await engine.evaluate(`matchMedia('(prefers-color-scheme: dark)').matches`), true);
    const pos = await engine.evaluate(`new Promise((res, rej) => navigator.geolocation.getCurrentPosition((p) => res([p.coords.latitude, p.coords.longitude]), (e) => res(String(e.message))))`);
    assert.deepEqual(pos, [48.85, 2.35]);

    st = await engine.emulate({ offline: true });
    assert.equal(st.offline, true);
    assert.equal(await engine.evaluate('navigator.onLine'), false);
    await engine.emulate({ offline: false });
    assert.equal(await engine.evaluate('navigator.onLine'), true);

    // New tabs get the same state
    const t = await engine.newTab(`${base}/probe`);
    assert.equal(await engine.evaluate('navigator.language'), 'de-DE');
    assert.equal(await engine.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'Asia/Tokyo');
    assert.equal(await engine.evaluate(`matchMedia('(prefers-color-scheme: dark)').matches`), true);
    assert.equal(await engine.evaluate('innerWidth'), 412);
    await engine.closeTab(t.id);

    // Explicit fields beat the device's; geolocation null clears
    st = await engine.emulate({ device: 'Pixel 7', viewport: { width: 500, height: 700 }, geolocation: null, colorScheme: 'light' });
    assert.deepEqual(st.viewport, { width: 500, height: 700 });
    assert.equal(st.geolocation, null);
    await assert.rejects(engine.emulate({ device: 'No Such Phone 9000' }), /Unknown device/);
  });

  await test('constructor emulation applies on launch', async () => {
    const e2 = new ChromeEngine({}, { emulation: { viewport: { width: 640, height: 480 }, locale: 'fr-FR', timezoneId: 'America/New_York', colorScheme: 'dark' } });
    try {
      await e2.goto(`${base}/probe`);
      assert.equal(await e2.evaluate('innerWidth'), 640);
      assert.equal(await e2.evaluate('navigator.language'), 'fr-FR');
      assert.equal(await e2.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'America/New_York');
      assert.equal(await e2.evaluate(`matchMedia('(prefers-color-scheme: dark)').matches`), true);
      // and stays changeable
      await e2.emulate({ locale: 'es-ES', timezoneId: 'Europe/Madrid' });
      assert.equal(await e2.evaluate('navigator.language'), 'es-ES');
      assert.equal(await e2.evaluate('Intl.DateTimeFormat().resolvedOptions().timeZone'), 'Europe/Madrid');
      assert.deepEqual(e2.getEmulation().viewport, { width: 640, height: 480 });
    } finally {
      await e2.close();
    }
  });

  await test('download: by URL (Content-Disposition, no overwrite) and by clicking a link; plain clicks are captured', async () => {
    const dir = 'dl'; // relative to the output root
    const a = await engine.download({ url: `${base}/file.bin`, dir });
    assert.equal(a.filename, 'report data.txt');
    assert.equal(a.bytes, 14);
    assert.equal(a.mimeType, 'text/plain');
    assert.equal(fs.readFileSync(a.path, 'utf8'), 'hello download');
    const b = await engine.download({ url: '/file.bin', dir }).catch(() => null); // relative needs an http page
    await engine.goto(`${base}/dl`);
    const c = await engine.download({ target: '#dl', dir });
    assert.equal(c.filename, b ? 'report data (2).txt' : 'report data (1).txt');
    assert.equal(fs.readFileSync(c.path, 'utf8'), 'hello download');
    assert.equal(c.url, `${base}/file.bin`);
    const named = await engine.download({ url: `${base}/file.bin`, dir, filename: 'custom.bin' });
    assert.equal(named.filename, 'custom.bin');
    assert.equal(named.mimeType, 'text/plain');

    // A download started by an ordinary click is saved into .orbis/downloads
    engine.getDownloads(true);
    await engine.act('#dl', 'click');
    let auto = engine.getDownloads();
    for (let i = 0; i < 20 && !auto.length; i++) {
      await new Promise((r) => setTimeout(r, 100));
      auto = engine.getDownloads();
    }
    assert.equal(auto.length, 1);
    assert.equal(path.dirname(auto[0].path), path.join(outRoot, 'downloads'));
    assert.equal(fs.readFileSync(auto[0].path, 'utf8'), 'hello download');
    await assert.rejects(engine.download({ target: '#nope', dir, timeoutMs: 500 }));
  });

  await test('pdf: print an HTML page (default path), save the original of a shown PDF', async () => {
    await engine.goto(`${base}/p1`);
    const printed = await engine.pdf();
    assert.equal(printed.source, 'print');
    assert.equal(path.dirname(printed.path), path.join(outRoot, 'pdf'));
    assert.match(path.basename(printed.path), /^127\.0\.0\.1-\d+\.pdf$/);
    assert.equal(fs.readFileSync(printed.path).subarray(0, 5).toString(), '%PDF-');
    assert.equal(printed.bytes, fs.statSync(printed.path).size);

    await engine.goto(`${base}/doc.pdf`);
    assert.equal(engine.getDocumentExtraction()?.kind, 'pdf');
    const orig = await engine.pdf({ path: 'pdf/orig.pdf' });
    assert.equal(orig.source, 'original');
    assert.deepEqual(fs.readFileSync(orig.path), PDF_FIXTURE);

    const landscape = await engine.pdf({ path: 'pdf/l.pdf', format: 'A4', landscape: true, printBackground: true }).catch((e) => e);
    // The document view is still the PDF: saved again as the original
    assert.equal(landscape.source, 'original');
  });

  await test('output paths: escapes are refused, existing files are never replaced', async () => {
    await engine.goto(`${base}/p1`);
    const outside = path.join(tmp, 'outside');
    await assert.rejects(engine.pdf({ path: path.join(outside, 'evil.pdf') }), /outside the output folder/);
    await assert.rejects(engine.pdf({ path: '../evil.pdf' }), /outside the output folder/);
    await assert.rejects(engine.download({ url: `${base}/file.bin`, dir: '../escape' }), /outside the output folder/);
    await assert.rejects(engine.download({ url: `${base}/file.bin`, dir: outside }), /outside the output folder/);
    assert.equal(fs.existsSync(outside), false);
    assert.equal(fs.existsSync(path.join(tmp, 'escape')), false);
    // The extension is forced, and a taken name gets " (1)"
    const first = await engine.pdf({ path: 'pdf/same' });
    assert.equal(path.basename(first.path), 'same.pdf');
    const before = fs.readFileSync(first.path);
    const second = await engine.pdf({ path: 'pdf/same.pdf' });
    assert.equal(path.basename(second.path), 'same (1).pdf');
    assert.deepEqual(fs.readFileSync(first.path), before);
    fs.writeFileSync(path.join(outRoot, 'dl', 'keep.txt'), 'mine');
    const d = await engine.download({ url: `${base}/file.bin`, dir: 'dl', filename: 'keep.txt' });
    assert.equal(d.filename, 'keep (1).txt');
    assert.equal(fs.readFileSync(path.join(outRoot, 'dl', 'keep.txt'), 'utf8'), 'mine');
  });

  await test('tab changes forget @ids of the previous tab; shown documents survive switching away and back', async () => {
    await engine.goto(`${base}/popup`);
    const snap = await engine.getSemanticSnapshot();
    const id = snap.actions[0].actionId;
    const a = (await engine.listTabs()).find((t) => t.active)!;
    const b = await engine.newTab(`${base}/actions`);
    await assert.rejects(engine.act(id, 'click'), /not found in current snapshot/);
    await engine.switchTab(a.id);
    await engine.getSemanticSnapshot();
    await engine.switchTab(b.id);
    await assert.rejects(engine.act(id, 'click'), /not found in current snapshot/);
    await engine.closeTab(b.id);
    await assert.rejects(engine.act(id, 'click'), /not found in current snapshot/);

    await engine.switchTab(a.id);
    await engine.goto(`${base}/doc.pdf`);
    assert.equal(engine.getDocumentExtraction()?.kind, 'pdf');
    const c = await engine.newTab(`${base}/p1`);
    assert.equal(engine.getDocumentExtraction(), null);
    await engine.switchTab(a.id);
    assert.equal(engine.getDocumentExtraction()?.kind, 'pdf', 'the PDF view is still there');
    assert.equal((await engine.pdf({ path: 'pdf/kept.pdf' })).source, 'original');
    await engine.closeTab(c.id);
    await engine.goto(`${base}/p2`);
    assert.equal(engine.getDocumentExtraction(), null);
  });

  await test('firewall: redirect hops of download/document fetches and popups are checked; recycle keeps one browser', async () => {
    const fw = new ChromeEngine({ domainPolicy: { allow: ['127.0.0.1'] } });
    try {
      await fw.goto(`${base}/p1`);
      // 127.0.0.1 redirects to localhost, which the policy does not allow
      await assert.rejects(fw.download({ url: `${base}/redir`, dir: 'dl' }), /firewall/i);
      await fw.goto(`${base}/popup-blocked`);
      await fw.act('#go', 'click');
      await new Promise((r) => setTimeout(r, 500));
      const tabs = await fw.listTabs();
      assert.equal(tabs.length, 2);
      const popup = tabs.find((t) => !t.active)!;
      assert.notEqual(popup.title, 'P1', 'the blocked popup never loaded');
      await fw.switchTab(popup.id);
      assert.doesNotMatch(await fw.html(), /<h1>one<\/h1>/);

      const before = (fw as any).browser;
      await fw.recycle();
      await fw.goto(`${base}/p2`);
      assert.equal((fw as any).browser, before, 'recycle reuses the launched browser');
      assert.equal(before.isConnected(), true);
      await fw.close();
      assert.equal(before.isConnected(), false, 'close() ends the browser recycle kept');
    } finally {
      await fw.close();
    }
  });

  await test('screenshot: fullPage taller than the viewport, element target, jpeg', async () => {
    const e3 = new ChromeEngine({});
    try {
      await e3.goto(`${base}/tall`);
      const vp = await e3.screenshot();
      assert.equal(vp.readUInt32BE(20), 800);
      const full = await e3.screenshot({ fullPage: true });
      assert.ok(full.readUInt32BE(20) >= 2600, `full page height ${full.readUInt32BE(20)}`);
      await e3.goto(`${base}/actions`);
      const el = await e3.screenshot({ target: '#dst' });
      assert.equal(el.readUInt32BE(16), 82); // 80px + 1px border each side
      const jpg = await e3.screenshot({ format: 'jpeg', quality: 50 });
      assert.equal(jpg[0], 0xff);
      assert.equal(jpg[1], 0xd8);
    } finally {
      await e3.close();
    }
  });

  await test('userDataDir: a persistent profile keeps cookies across restarts', async () => {
    const profile = path.join(tmp, 'profile');
    const p1 = new ChromeEngine({}, { userDataDir: profile });
    await p1.goto(`${base}/setcookie`);
    await p1.close();
    assert.equal(p1.isClosed(), true);
    const p2 = new ChromeEngine({}, { userDataDir: profile });
    try {
      await p2.goto(`${base}/readcookie`);
      assert.match(await p2.evaluate(`document.getElementById('c').textContent`), /persist=yes/);
      assert.equal((await p2.listTabs()).length, 1);
    } finally {
      await p2.close();
    }
  });

  await test('cdpUrl: attach to a running Chrome; the user\'s tabs are untouched; close() leaves it running', async () => {
    const profile = path.join(tmp, 'cdp-profile');
    const chrome = spawn(chromePath, [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', `${base}/userpage`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let observer: Awaited<ReturnType<typeof chromium.connectOverCDP>> | null = null;
    try {
      const wsUrl = await new Promise<string>((resolve, reject) => {
        let err = '';
        const t = setTimeout(() => reject(new Error(`no DevTools URL: ${err}`)), 20000);
        chrome.stderr!.on('data', (d) => {
          err += d;
          const m = /DevTools listening on (ws:\/\/\S+)/.exec(err);
          if (m) { clearTimeout(t); resolve(m[1]); }
        });
        chrome.on('exit', () => reject(new Error(`chrome exited: ${err}`)));
      });
      const port = Number(new URL(wsUrl).port);
      // The DevToolsActivePort file carries the same port (written just after the stderr line)
      const portFile = path.join(profile, 'DevToolsActivePort');
      for (let i = 0; i < 50 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]), port);

      // A second client stands in for the user: it watches their tab
      observer = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const userTab = observer.contexts()[0].pages().find((p) => p.url() === `${base}/userpage`)!;
      assert.ok(userTab, 'user tab visible to the observer');
      await userTab.waitForLoadState();

      const attached = new ChromeEngine({}, { cdpUrl: `http://127.0.0.1:${port}` });
      // Our own tab, not the user's
      let tabs = await attached.listTabs();
      assert.equal(tabs.length, 1);
      assert.equal(tabs[0].url, 'about:blank');
      assert.equal(tabs[0].active, true);
      await attached.goto(`${base}/p2`);
      assert.equal(await attached.evaluate('document.title'), 'P2');
      const mine = await attached.newTab(`${base}/p1`);
      tabs = await attached.listTabs();
      assert.equal(tabs.length, 2);
      assert.ok(!tabs.some((t) => t.url.endsWith('/userpage')), 'the user\'s tab is not listed');
      assert.equal(tabs.find((t) => t.active)!.id, mine.id);
      await assert.rejects(attached.closeTab('t99'), /No tab "t99"/);
      // Closing every tab we hold opens a blank one of ours; the user's tab is never a candidate
      for (const t of tabs) await attached.closeTab(t.id);
      assert.equal((await attached.listTabs()).length, 1);
      assert.equal(userTab.isClosed(), false);
      // Popups opened from our tabs are ours
      await attached.goto(`${base}/popup`);
      await attached.act('#blank', 'click');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal((await attached.listTabs()).length, 2);

      const st = await attached.emulate({ locale: 'de-DE', offline: true });
      assert.equal(st.locale, 'de-DE');
      assert.equal(await attached.evaluate('navigator.language'), 'de-DE');
      assert.equal(await attached.evaluate('navigator.onLine'), false);
      assert.notEqual(await userTab.evaluate('navigator.language'), 'de-DE');
      assert.equal(await userTab.evaluate('navigator.onLine'), true, 'offline is per tab, not the user\'s whole browser');
      await attached.emulate({ offline: false });

      // A dialog in the user's tab is left for the user: not recorded, not answered
      const raw = await observer.contexts()[0].newCDPSession(userTab);
      await raw.send('Page.enable');
      userTab.on('dialog', () => { /* observer leaves it open too */ });
      await userTab.evaluate(() => { setTimeout(() => alert('mine'), 50); });
      await new Promise((r) => setTimeout(r, 800));
      await raw.send('Page.handleJavaScriptDialog', { accept: true }); // throws if nobody left it open
      assert.equal(attached.getDialogs().length, 0);

      await attached.close();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(chrome.exitCode, null, 'the user\'s Chrome is still running');
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; url: string }>;
      const pages = list.filter((x) => x.type === 'page').map((x) => x.url);
      assert.deepEqual(pages, [`${base}/userpage`], 'only the tabs we opened were closed');
    } finally {
      await observer?.close().catch(() => {});
      chrome.kill();
      await new Promise((r) => chrome.exitCode !== null ? r(null) : chrome.once('exit', r));
    }
  });
} finally {
  await engine.close();
  server.close();
  for (let i = 0; i < 10; i++) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 300)); }
  }
}

console.log(`\n${passed} passed`);
