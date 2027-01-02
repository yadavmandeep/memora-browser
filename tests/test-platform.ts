/**
 * Browser platform of the native engine: DOM observation and load events, what CSS and shadow DOM do to snapshots,
 * character encodings, EventSource, workers, IndexedDB, service workers, time and memory limits, HTTP sessions
 *   npm run test:platform
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoraBrowser } from '../src/engine/browser.js';
import { CDPServer } from '../src/cdp/server.js';
import { WebDriverServer } from '../src/webdriver/server.js';
import { decodeHtml, encodeForm } from '../src/network/charset.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

type Reply = string | Buffer | { body?: string | Buffer; type?: string; status?: number; headers?: Record<string, string> } | ((req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void);
let files: Record<string, Reply> = {};
let hits: Record<string, number> = {};
const TYPES: Record<string, string> = { js: 'text/javascript', css: 'text/css', json: 'application/json' };
const site = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', c => chunks.push(c)).on('end', () => {
    const path = req.url!.split('?')[0];
    hits[path] = (hits[path] ?? 0) + 1;
    const f = files[path];
    if (f === undefined) { res.writeHead(404, { 'content-type': 'text/html' }); res.end('missing'); return; }
    if (typeof f === 'function') { f(req, res, Buffer.concat(chunks)); return; }
    const { body = '', type, status = 200, headers = {} } = typeof f === 'string' || Buffer.isBuffer(f) ? { body: f } : f;
    res.writeHead(status, { 'content-type': type ?? TYPES[path.split('.')[1]] ?? 'text/html; charset=utf-8', ...headers });
    res.end(body);
  });
});
await new Promise<void>(r => site.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const browser = new MemoraBrowser();
let page: any = browser.newPage();
async function open(html: Reply, more: Record<string, Reply> = {}, target = page) {
  files = { '/': html, ...more };
  hits = {};
  await target.goto(`${origin}/`);
}
const value = (expr: string, target = page) => {
  const r = target.evaluate(`JSON.stringify(${expr})`);
  assert.ok(r.success, r.error);
  return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
};
const errors = (target = page) => target.getLogs().filter((l: any) => l.type === 'error').map((l: any) => l.text);
const until = async (expr: string, target = page) => { for (let i = 0; i < 100; i++) { if (value(expr, target)) return; await sleep(20); } assert.fail(`never true: ${expr} (${JSON.stringify(errors(target))})`); };
const actions = (target = page) => target.getSemanticSnapshot().actions.map((a: any) => a.text);

console.log('\nDOM observation and loading');

await test('MutationObserver: records, order, attribute filter, takeRecords, disconnect', async () => {
  await open(`<div id=a></div><script>
    var out = [], a = document.getElementById('a');
    var seen = r => out.push(r.map(x => [x.type, x.attributeName, x.oldValue, x.addedNodes.length, x.removedNodes.length]));
    var m = new MutationObserver(seen);
    m.observe(a, { childList: true, attributes: true, attributeOldValue: true, characterData: true, subtree: true });
    a.append('t'); a.setAttribute('x', '1'); a.setAttribute('x', '2'); a.firstChild.data = 'u'; a.innerHTML = '<b></b><i></i>';
    out.push('sync');
    Promise.resolve().then(() => {
      out.push('later');
      a.id = 'z'; out.push(m.takeRecords().length); a.id = 'y'; m.disconnect();
      var f = new MutationObserver(seen); f.observe(a, { attributeFilter: ['wanted'] });
      a.setAttribute('other', ''); a.setAttribute('wanted', '');
    });
  </script>`);
  assert.deepEqual(value('out'), [
    'sync',
    [['childList', null, null, 1, 0], ['attributes', 'x', null, 0, 0], ['attributes', 'x', '1', 0, 0], ['characterData', null, null, 0, 0], ['childList', null, null, 2, 1]],
    'later', 1,
    [['attributes', 'wanted', null, 0, 0]],
  ]);
  assert.deepEqual(errors(), []);
});

await test('load events and readyState run in browser order, scripts added by code run', async () => {
  await open(`<body onload="o.push('onload')"><script>
    var o = [document.readyState];
    document.addEventListener('DOMContentLoaded', () => o.push('dcl ' + document.readyState));
    addEventListener('load', () => o.push('load ' + document.readyState), { once: true });
    var s = document.createElement('script'); s.src = '/late.js'; s.onload = () => o.push('script loaded'); document.head.append(s);
    var bad = document.createElement('script'); bad.src = '/none.js'; bad.onerror = () => o.push('script failed'); document.head.append(bad);
    var i = document.createElement('script'); i.textContent = 'o.push("inline")'; document.head.append(i); o.push('after');
    document.body.insertAdjacentHTML('beforeend', '<script>o.push("never")<\\/script>');
  </script>`, { '/late.js': 'o.push("late")' });
  const o = value('o');
  assert.deepEqual(o.slice(0, 4), ['loading', 'inline', 'after', 'dcl interactive']);
  assert.ok(o.indexOf('late') < o.indexOf('script loaded') && o.includes('script failed'));
  // The handler in the markup is there before the script adds its listener
  assert.ok(o.indexOf('onload') >= 0 && o.indexOf('onload') < o.indexOf('load complete'));
  assert.ok(!o.includes('never'));
});

await test('events: capture, bubble, once, signal, shadow retargeting', async () => {
  await open(`<div id=host></div><script>
    var o = [], host = document.getElementById('host'), root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<button>in</button>';
    var b = root.querySelector('button');
    document.addEventListener('x', e => o.push('capture ' + e.eventPhase + e.target.id), true);
    b.addEventListener('x', e => o.push('target ' + e.target.localName), { once: true });
    addEventListener('x', () => o.push('window'));
    var ac = new AbortController(); b.addEventListener('x', () => o.push('aborted'), { signal: ac.signal }); ac.abort();
    b.dispatchEvent(new CustomEvent('x', { bubbles: true, composed: true })); b.dispatchEvent(new CustomEvent('x', { bubbles: true }));
  </script>`);
  assert.deepEqual(value('o'), ['capture 1host', 'target button', 'window']);
});

console.log('\nWhat snapshots show');

await test('elements hidden by stylesheets are left out, in linked, imported, inline and shadow styles', async () => {
  await open(`<link rel=stylesheet href=/a.css><style>.h { display: none } .v { visibility: hidden } .v .w { visibility: visible } @media print { .p { display: none } } @media (max-width: 500px) { .wide { display: none } }</style>
    <button class=h>inline</button><button class=linked>linked</button><button class=imported>imported</button><div class=v><button>invisible</button><button class=w>shown again</button></div>
    <button class=p>not print</button><button class=wide>wide</button><p class=h>secret text</p><p>open text</p><x-y></x-y>
    <script>customElements.define('x-y', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<style>.s{display:none}</style><button class=s>shadow hidden</button><button>shadow shown</button>'; } })</script>`,
  { '/a.css': '@import url(b.css); .linked { display: none }', '/b.css': '.imported { display: none !important }' });
  assert.deepEqual(actions(), ['shown again', 'not print', 'wide', 'shadow shown']);
  assert.ok(!page.getMarkdown().includes('secret') && page.getMarkdown().includes('open text'));
  const fork = page.fork();
  assert.deepEqual(actions(fork), actions());
  fork.close();
  page.evaluate(`document.querySelector('.linked').style.setProperty('display', 'block', 'important')`);
  assert.ok(actions().includes('linked'));
});

await test('iframes: parent, top, frameElement and messages with their sender, also across origins', async () => {
  const other = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<script>
      addEventListener('message', e => e.source.postMessage({ echo: e.data, from: e.origin, isParent: e.source === parent }, e.origin));
      let blocked; try { parent.document } catch (e) { blocked = e.name + (e instanceof DOMException) }
      parent.postMessage({ ready: true, blocked, element: frameElement, top: top === parent }, '*');
      parent.postMessage('not for you', 'https://example.com');
    </script>`);
  });
  await new Promise<void>(r => other.listen(0, '127.0.0.1', r));
  const otherOrigin = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
  files = {
    '/': `<p id=here>parent</p><iframe id=near name=near src=/inner></iframe><script>
      window.got = [];
      addEventListener('message', e => { got.push([e.data, e.origin, e.source === far.contentWindow]); if (e.data.ready) e.source.postMessage('hi', e.origin); });
    </script><iframe id=far src="${otherOrigin}/"></iframe><script>var far = document.getElementById('far');</script>`,
    '/inner': '<script>window.seen = [parent.document.getElementById("here").textContent, top === parent, parent !== window, frameElement.id].join(); parent.fromFrame = 7;</script>',
  };
  const page = await browser.newPage();
  await page.goto(`${origin}/`);
  const run = async (code: string) => JSON.parse((await page.evaluate(`JSON.stringify(${code})`)).result.value);
  assert.deepEqual(await run('(nearWindow = document.getElementById("near").contentWindow, [nearWindow.seen, fromFrame, nearWindow.parent === window, frames.near === nearWindow, length, far.contentDocument])'),
    ['parent,true,true,near', 7, true, true, 2, null]);
  assert.deepEqual(await run('got'), [
    [{ ready: true, blocked: 'SecurityErrortrue', element: null, top: true }, otherOrigin, true],
    [{ echo: 'hi', from: origin, isParent: true }, otherOrigin, true],
  ]);
  await page.close();
  other.closeAllConnections();
  other.close();
});

await test('shadow DOM: actions inside it work, slots, declarative roots', async () => {
  await open(`<my-app><b slot=t>slotted</b><i>dropped</i></my-app><div id=d><template shadowrootmode=open><button>declared</button></template></div><script>
    var clicks = [];
    customElements.define('my-app', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<label>Name<input></label><button>go</button><slot name=t></slot>'; this.shadowRoot.querySelector('button').onclick = () => clicks.push(this.shadowRoot.querySelector('input').value); } });
  </script>`);
  const snap = page.getSemanticSnapshot();
  const id = (text: string) => snap.actions.find((a: any) => a.text === text || a.label === text || a.tag === text).actionId;
  assert.ok(snap.markdown.includes('slotted') && !snap.markdown.includes('dropped'));
  assert.ok(await page.type(snap.actions.find((a: any) => /input/.test(a.role + a.tagName + a.type)).actionId, 'Ann'));
  assert.ok(await page.click(id('go')));
  assert.deepEqual(value('clicks'), ['Ann']);
  assert.ok(await page.click('text=declared'));
});

await test('pages in other encodings are read and answered in them', async () => {
  const sjis = Buffer.from([0x93, 0xfa, 0x96, 0x7b]); // 日本
  await open({ type: 'text/html', body: Buffer.concat([Buffer.from('<meta charset=shift_jis><title>'), sjis, Buffer.from('</title>')]) });
  assert.equal(value('[document.title, document.characterSet]').join(), '日本,Shift_JIS');
  let sent = '';
  await open({ type: 'text/html; charset=windows-1252', body: Buffer.from('<p>caf\xe9 \x80</p><form action=/f method=post><input name=q value="\xe9\u0041"><button>send</button></form>', 'latin1') }, { '/f': (_q, r, body) => { sent = body.toString('latin1'); r.end('ok'); } });
  assert.equal(value('document.querySelector("p").textContent'), 'café €');
  await page.click('text=send');
  for (let i = 0; i < 50 && !sent; i++) await sleep(20);
  assert.equal(sent, 'q=%E9A');
  assert.equal(encodeForm([['a', '日']], 'shift_jis'), 'a=%93%FA');
  assert.equal(decodeHtml(Buffer.from([0xff, 0xfe, 0x61, 0]), 'text/html').text, 'a');
});

console.log('\nNetwork and workers');

await test('EventSource: events, ids, reconnect, and a stream does not hold up the page', async () => {
  const ids: any[] = [];
  const started = Date.now();
  await open(`<script>var o = [], es = new EventSource('/es'); es.onmessage = e => o.push(e.data + e.lastEventId); es.addEventListener('n', e => o.push('n' + e.data)); es.onerror = () => { o.push('e' + es.readyState); };
    var no = new EventSource('/'); no.onerror = () => { o.push('refused' + no.readyState); };</script>`, {
    '/es': (req, res) => {
      ids.push(req.headers['last-event-id']);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('retry: 20\r\nid: 5\r\ndata: a\r\ndata: b\r\n\r\nevent: n\ndata: 1\n\n: comment\n');
      if (ids.length === 1) res.end();
    },
  });
  assert.ok(Date.now() - started < 3000);
  await until('o.filter(x => x === "n1").length === 2');
  const o = value('o');
  assert.ok(o.includes('a\nb5') && o.includes('e0') && o.includes('refused2'));
  assert.deepEqual(ids, [undefined, '5']);
  page.evaluate('es.close()');
});

await test('Worker: classic and module scripts, importScripts, transfer, errors, terminate; the page waits for it', async () => {
  await open(`<script>
    var o = {}, w = new Worker('/w.js', { name: 'n' });
    w.onmessage = e => { o.first = e.data; }; w.onerror = e => { o.error = e.message; e.preventDefault(); };
    w.postMessage(new Uint8Array([1, 2]));
    var blob = new Worker(URL.createObjectURL(new Blob(['onmessage = e => postMessage(e.data * 2)']))); blob.onmessage = e => { o.blob = e.data; }; blob.postMessage(21);
    new Worker('/m.js', { type: 'module' }).onmessage = e => { o.module = e.data; };
    var c = new MessageChannel(); c.port1.onmessage = e => { o.port = e.data; }; new Worker('/p.js').postMessage({ p: c.port2 }, [c.port2]);
    try { new Worker('https://other.example/x.js'); } catch (e) { o.cross = e.name; }
    var t = new Worker('/w.js'); t.onmessage = () => { o.terminated = 'spoke'; }; t.postMessage([]); t.terminate();
  </script>`, {
    '/w.js': `importScripts('/a.js'); importScripts('/' + 'b.js'); onmessage = async e => { const r = await fetch('/d.json'); postMessage([a, b, name, typeof window, typeof document, self instanceof WorkerGlobalScope, location.pathname, e.data.length, await r.json()]); throw new TypeError('late'); }`,
    '/a.js': 'var a = 1', '/b.js': 'var b = 2', '/d.json': '{"k":1}', '/m.js': 'import { x } from "./x.js"; postMessage(x)', '/x.js': 'export const x = "x"', '/p.js': 'onmessage = e => e.data.p.postMessage("hi")',
  });
  const o = value('o');
  assert.deepEqual(o.first, [1, 2, 'n', 'undefined', 'undefined', true, '/w.js', 2, { k: 1 }]);
  assert.match(o.error, /late/);
  delete o.first; delete o.error;
  assert.deepEqual(o, { blob: 42, module: 'x', port: 'hi', cross: 'SecurityError' });
});

await test('SharedWorker, BroadcastChannel and postMessage; other contexts are kept apart', async () => {
  const context = browser.newContext();
  const [a, b, other]: any[] = [context.newPage(), context.newPage(), browser.newContext().newPage()];
  const html = `<script>var o = [], s = new SharedWorker('/s.js'); s.port.onmessage = e => o.push('n' + e.data); var c = new BroadcastChannel('c'); c.onmessage = e => o.push(e.data); addEventListener('message', e => o.push(e.data + (e.source === window))); postMessage('self', '*');</script>`;
  const more = { '/s.js': 'let n = 0; onconnect = e => e.ports[0].postMessage(++n)' };
  for (const p of [a, b, other]) await open(html, more, p);
  b.evaluate('c.postMessage("from b")');
  await sleep(50);
  assert.deepEqual([a, b, other].map(p => value('o.sort()', p)), [['from b', 'n1', 'selftrue'], ['n2', 'selftrue'], ['n1', 'selftrue']]);
  for (const p of [a, b, other]) p.close();
});

console.log('\nStorage');

await test('IndexedDB: upgrade, indexes, cursors, ranges, constraint errors roll back, version change', async () => {
  await open(`<script>
    var o = [], P = r => new Promise((a, b) => { r.onsuccess = () => a(r.result); r.onerror = () => b(r.error); }), done = t => new Promise((a, b) => { t.oncomplete = () => a('ok'); t.onabort = () => b(t.error); });
    (async () => {
      var open = indexedDB.open('d', 2); open.onupgradeneeded = e => { o.push(e.oldVersion + '>' + e.newVersion); var s = open.result.createObjectStore('s', { keyPath: 'id', autoIncrement: true }); s.createIndex('n', 'n', { unique: true }); s.createIndex('t', 't', { multiEntry: true }); };
      var db = await P(open), t = db.transaction('s', 'readwrite'), s = t.objectStore('s');
      s.add({ n: 'b', t: ['x', 'y'], when: new Date(7) }); s.add({ n: 'a', t: ['y'] }); o.push(await P(s.add({ n: 'c' }))); o.push(await done(t));
      t = db.transaction('s', 'readwrite'); s = t.objectStore('s');
      s.delete(1); s.clear(); s.put({ id: 9, n: 'q' }); s.add({ id: 9 }).onerror = e => o.push(e.target.error.name);
      await done(t).catch(e => o.push('aborted ' + e.name));
      s = db.transaction('s').objectStore('s'); var keys = [];
      await new Promise(r => { s.index('n').openCursor(null, 'prev').onsuccess = e => { var c = e.target.result; if (!c) return r(); keys.push(c.key + c.primaryKey); c.continue(); }; });
      o.push(keys, (await P(s.index('t').getAll('y'))).map(v => v.n), await P(s.getAllKeys(IDBKeyRange.lowerBound(1, true))), (await P(s.get(1))).when instanceof Date, await P(s.count()), indexedDB.cmp([1, 'a'], [1, 'b']));
      try { s.put({}); } catch (e) { o.push(e.name); }
      db.onversionchange = () => { o.push('asked to close'); db.close(); };
      db = await P(indexedDB.open('d', 3)); o.push(db.version); db.close();
      o.push(await P(indexedDB.open('d', 1)).catch(e => e.name));
    })().catch(e => o.push('FAILED ' + e.stack));
  </script>`);
  assert.deepEqual(value('o'), ['0>2', 3, 'ok', 'ConstraintError', 'aborted ConstraintError', ['c3', 'b1', 'a2'], ['b', 'a'], [2, 3], true, 3, -1, 'ReadOnlyError', 'asked to close', 3, 'VersionError']);
  // Pages of a context share it; a fork has a copy
  const count = `var n; indexedDB.open('d').onsuccess = e => { var r = e.target.result.transaction('s', 'readwrite').objectStore('s'); r.add({}); r.count().onsuccess = e => { n = e.target.result; }; }`;
  const same: any = browser.newPage();
  const fork: any = page.fork();
  for (const [p, n] of [[same, 4], [fork, 4], [page, 5]] as Array<[any, number]>) {
    if (p === same) await open('<p>x', {}, p);
    p.evaluate(count);
    await until('n', p);
    assert.equal(value('n', p), n);
  }
  same.close();
  fork.close();
});

const SW = (v: number) => `const V = ${v};
  addEventListener('install', e => e.waitUntil(caches.open('c').then(c => c.addAll(['/pre'])).then(() => skipWaiting())));
  addEventListener('activate', e => e.waitUntil(clients.claim()));
  addEventListener('fetch', e => { const p = new URL(e.request.url).pathname;
    if (p === '/api') e.respondWith(new Response('worker ' + V, { status: 201 })); else if (p === '/fail') e.respondWith(Promise.reject(1));
    else e.respondWith(caches.match(e.request).then(r => r || fetch(e.request))); });
  onmessage = async e => e.source.postMessage([e.data, (await clients.matchAll()).length]);`;

await test('service workers answer fetch() of the pages they control, update, and can be turned off', async () => {
  const text = `var get = async (u, i) => (await fetch(u, i)).text();`;
  await open(`<script>${text} var o = []; (async () => {
      var sw = navigator.serviceWorker; await sw.register('/sw.js'); if (!sw.controller) await new Promise(r => { sw.oncontrollerchange = r; });
      o.push(await get('/api'), await get('/pre'), await get(new Request('/echo', { method: 'POST', body: 'b' })), await fetch('/fail').catch(e => e.name));
      sw.onmessage = e => o.push(e.data); sw.controller.postMessage('m');
    })().catch(e => o.push('FAILED ' + e.stack));</script>`, {
    '/sw.js': SW(1), '/pre': 'cached', '/api': 'network', '/echo': (q, r, body) => { r.end(q.method + body); },
    '/two': `<script>${text} var o = [!!navigator.serviceWorker.controller]; get('/api').then(t => o.push(t))</script>`,
  });
  await until('o.length === 5');
  assert.deepEqual(value('o'), ['worker 1', 'cached', 'POSTb', 'TypeError', ['m', 1]]);
  assert.equal(hits['/pre'], 1);
  await page.goto(`${origin}/two`);
  assert.deepEqual(value('o'), [true, 'worker 1']);
  files['/sw.js'] = SW(2);
  page.evaluate(`navigator.serviceWorker.oncontrollerchange = () => get('/api').then(t => o.push(t)); navigator.serviceWorker.getRegistration().then(r => r.update())`);
  await until('o.length === 3');
  assert.equal(value('o[2]'), 'worker 2');
  const without = new MemoraBrowser({ network: { serviceWorkers: false } });
  const p: any = without.newPage();
  await p.goto(`${origin}/`);
  assert.equal(value('"serviceWorker" in navigator', p), false);
  without.close();
});

console.log('\nLimits and servers');

await test('page code that never ends is stopped wherever it runs, and the process goes on', async () => {
  const forever = 'while (true) {}';
  const cases = [`Promise.resolve().then(() => { ${forever} })`, `(function f() { Promise.resolve().then(f); })()`, `fetch('/ok').then(() => { ${forever} })`, `setInterval(async () => { await 0; ${forever} }, 5)`,
    `document.documentElement.insertAdjacentHTML('beforeend', '<button id=c>c</button>'); document.getElementById('c').onclick = () => { ${forever} }`];
  // The limit is 5 s each: a process per case, side by side
  const { spawn } = await import('node:child_process');
  const code = (js: string) => `import { MemoraBrowser } from './src/engine/browser.ts'; const b = new MemoraBrowser(); const p: any = b.newPage(); const t = Date.now();
    p.goto(${JSON.stringify(`${origin}/loop?${encodeURIComponent(js)}`)}).then(async () => { await new Promise(r => setTimeout(r, 300)); if (p.querySelector('#c')) await p.click('#c'); const q: any = b.newPage(); q.setContent('<script>var v = 1; Promise.resolve().then(() => { v = 2; })</script>');
    console.log(JSON.stringify([q.evaluate('v').result.value, p.getLogs().some((l: any) => /terminated after/.test(l.text)), Date.now() - t < 9000])); process.exit(0); });`;
  files = { '/ok': 'ok', '/loop': (q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<script>${decodeURIComponent(q.url!.split('?')[1])}</script>`); } };
  const results = await Promise.all(cases.map(js => new Promise<string>(done => {
    const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', '-e', code(js)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('exit', () => done(out.trim()));
  })));
  assert.deepEqual(results, cases.map(() => '[2,true,true]'));
});

await test('the engine can wait for a promise of the page', async () => {
  await open('<p>x</p>');
  const settled = (code: string) => page.sandbox.settled(page.sandbox.evaluateRaw(code));
  assert.equal(await settled('Promise.resolve(6 * 7)'), 42);
  assert.equal(await settled('(async () => { await 0; await new Promise(r => setTimeout(r, 5)); return "late"; })()'), 'late');
  assert.equal(await settled('({ then(r) { setTimeout(() => r(7), 5); } })'), 7);
  await assert.rejects(settled('Promise.reject(new Error("boom"))'), /boom/);
});

const call = async (port: number, path: string, init: any = {}) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, init); const text = await r.text(); return { status: r.status, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() }; };
const freePort = async () => { const s = http.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r)); const { port } = s.address() as AddressInfo; await new Promise(r => s.close(r)); return port; };

await test('HTTP sessions have their own cookies and page, end when unused, and are limited in number', async () => {
  const port = await freePort();
  const own = new MemoraBrowser({ port, host: '127.0.0.1', maxSessions: 2, sessionIdleTimeoutMs: 1200 });
  const server = new CDPServer(own);
  await server.start();
  files = { '/set': { headers: { 'set-cookie': 'who=a' }, body: 'set' }, '/who': (q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<p>cookie: ${q.headers.cookie ?? 'none'}</p>`); } };
  const [a, b] = await Promise.all([1, 2].map(async () => (await call(port, '/orbis/sessions', { method: 'POST' })).json));
  assert.equal((await call(port, '/orbis/sessions', { method: 'POST' })).json.code, 'ERR_SESSION_LIMIT');
  const go = (path: string, session?: string) => call(port, `/orbis/goto?url=${encodeURIComponent(origin + path)}`, session ? { headers: { 'x-orbis-session': session } } : {});
  await go('/set', a.sessionId);
  const seen = await Promise.all([go('/who', a.sessionId), go('/who', b.sessionId), go('/who')]);
  assert.deepEqual(seen.map(r => /cookie: ([^<\n"\\]*)/.exec(r.json.snapshot.markdown)![1].trim()), ['who=a', 'none', 'none']);
  // Pages of a session need its id
  assert.equal((await call(port, `/orbis/snapshot?id=${a.pageId}`)).status, 404);
  assert.equal((await call(port, `/orbis/snapshot?id=${a.pageId}&session=${b.sessionId}`)).status, 404);
  assert.equal((await call(port, `/orbis/snapshot?id=${a.pageId}&session=${a.sessionId}`)).status, 200);
  assert.ok(!(await call(port, '/json/list')).text.includes(a.pageId));
  assert.equal((await call(port, `/orbis/sessions/${b.sessionId}`, { method: 'DELETE' })).json.success, true);
  assert.equal((await go('/who', b.sessionId)).json.code, 'ERR_UNKNOWN_SESSION');
  assert.equal((await call(port, '/orbis/sessions')).json.sessions.length, 1);
  await sleep(2200);
  assert.equal((await call(port, '/orbis/sessions')).json.sessions.length, 0);
  await server.stop();
  own.close();
});

await test('/metrics and /health, and the memory limit refuses new pages (CDP and WebDriver server)', async () => {
  const [port, wdPort] = [await freePort(), await freePort()];
  // Far below what the process uses
  const own = new MemoraBrowser({ port, host: '127.0.0.1', apiKey: 'k', maxMemoryMb: 10 });
  const server = new CDPServer(own);
  const driver = new WebDriverServer({ port: wdPort, host: '127.0.0.1', maxMemoryMb: 10 });
  await Promise.all([server.start(), driver.start()]);
  const key = { headers: { 'x-api-key': 'k' } };
  assert.equal((await call(port, '/metrics')).status, 401);
  const refused = await call(port, '/orbis/snapshot', key);
  assert.deepEqual([refused.status, refused.json.code], [503, 'ERR_MEMORY_LIMIT']);
  assert.equal((await call(port, '/orbis/sessions', { method: 'POST', ...key })).status, 503);
  assert.equal((await call(port, '/health', key)).status, 503);
  // Without the key: the state only
  const open = await call(port, '/health');
  assert.deepEqual([open.status, open.json], [503, { status: 'memory limit reached' }]);
  const { text } = await call(port, '/metrics', key);
  assert.match(text, /^orbis_pages 0$/m);
  assert.match(text, /^orbis_memory_limit_bytes 10485760$/m);
  assert.ok(Number(/^orbis_memory_refused_total (\d+)$/m.exec(text)![1]) >= 2);
  assert.equal((await call(wdPort, '/session', { method: 'POST', body: '{}' })).json.value.error, 'session not created');
  assert.match((await call(wdPort, '/metrics')).text, /^orbis_sessions 0$/m);
  await Promise.all([server.stop(), driver.stop()]);
  own.close();
});

await browser.close();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed`);
process.exit(0);
