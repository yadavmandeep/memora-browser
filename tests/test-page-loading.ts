/**
 * Page loading: HTTP/2 scheduling, ES module graph, DOM members frameworks rely on, page errors staying in the page
 *   npm run test:page-loading
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { MemoraBrowser } from '../src/engine/browser.js';

// Throwaway self-signed certificate for localhost, used by this test only
const tls = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgBNxsEgdYuKDpgteD
j478d2cYWh9uDkfmEdpRSzBYuSKhRANCAATnE+F8AJjecODnLrha0ef1iVeNZSTw
Fbg3Ue0GkXlC7+o5NdmDgXpqtq78K5IDSQ8WqxQ/AW6hk9W+zwGVyHpI
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBajCCAQ+gAwIBAgIUHC9rQ+KGnt6JMNBVKA+rM81Wj4owCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIyMjE3MDU0NVoYDzIxMjYxMTI4
MTcwNTQ1WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAATnE+F8AJjecODnLrha0ef1iVeNZSTwFbg3Ue0GkXlC7+o5NdmDgXpq
tq78K5IDSQ8WqxQ/AW6hk9W+zwGVyHpIoz0wOzAaBgNVHREEEzARgglsb2NhbGhv
c3SHBH8AAAEwHQYDVR0OBBYEFLYr8Ye43JGvGOucID8pWD/0d1OEMAoGCCqGSM49
BAMCA0kAMEYCIQCVRP77jD2aZ9QsbGfAm1ryMTGVBfRlBm1+m/JMZ/ttMgIhALIT
ssF26jBMcktgqaPM+wfOTRnJbVtkd4FrTWeP72hV
-----END CERTIFICATE-----`,
};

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
const listen = async (server: any) => { await new Promise<void>(r => server.listen(0, '127.0.0.1', r)); return (server.address() as AddressInfo).port; };

const hits: Record<string, number> = {};
let files: Record<string, string> = {};
const delays: Record<string, number> = {};
const site = http.createServer(async (req, res) => {
  const path = req.url!;
  hits[path] = (hits[path] ?? 0) + 1;
  await sleep(delays[path] ?? 0);
  const body = files[path];
  res.writeHead(body === undefined ? 404 : 200, { 'content-type': path === '/' ? 'text/html' : 'text/javascript' });
  res.end(body ?? '');
});
const base = `http://127.0.0.1:${await listen(site)}/`;
const browser = new MemoraBrowser();

async function load(page: Record<string, string>, opts: any = {}) {
  files = page;
  for (const k of Object.keys(hits)) delete hits[k];
  const p: any = browser.newPage();
  await p.goto(base, opts);
  const json = (code: string) => JSON.parse(p.evaluate(`JSON.stringify(${code})`).result.value);
  const errors = () => p.getLogs().filter((l: any) => l.type === 'error').map((l: any) => l.text);
  return { p, json, errors };
}

await test('HTTP/2: parallel requests share one connection and are really concurrent', async () => {
  let sessions = 0, active = 0, peak = 0;
  const server = http2.createSecureServer({ ...tls, allowHTTP1: true });
  server.on('session', () => { sessions++; });
  server.on('request', async (req, res) => {
    peak = Math.max(peak, ++active);
    if (req.url !== '/') await sleep(100);
    active--;
    res.writeHead(200, { 'content-type': req.url === '/' ? 'text/html' : 'text/javascript' });
    res.end(req.url === '/' ? Array.from({ length: 12 }, (_, i) => `<script src="/s${i}.js"></script>`).join('') : 'window.n = (window.n || 0) + 1');
  });
  const port = await listen(server);
  const b = new MemoraBrowser({ network: { insecureTls: true } });
  const p: any = b.newPage();
  await p.goto(`https://127.0.0.1:${port}/`);
  assert.equal(p.evaluate('n').result.value, 12);
  assert.equal(sessions, 1);
  assert.equal(peak, 12);
  await b.close();
  server.close();
});

await test('a server that ends HTTP/2 connections (GOAWAY) is asked again over HTTP/1.1, except for a POST', async () => {
  const seen: string[] = [];
  const server = http2.createSecureServer({ ...tls, allowHTTP1: true });
  server.on('session', session => { session.on('error', () => {}); });
  server.on('request', (req: any, res: any) => {
    seen.push(`${req.httpVersion} ${req.method} ${req.url}`);
    if (req.httpVersion === '2.0' && req.url !== '/') { req.stream.on('error', () => {}); req.stream.session.goaway(http2.constants.NGHTTP2_HTTP_1_1_REQUIRED); req.stream.session.destroy(); return; }
    res.writeHead(200, { 'content-type': req.url === '/' ? 'text/html' : 'text/plain' });
    res.end(req.url === '/' ? '<p>x' : 'data');
  });
  const port = await listen(server);
  const b = new MemoraBrowser({ network: { insecureTls: true } });
  const p: any = b.newPage();
  await p.goto(`https://127.0.0.1:${port}/`);
  p.evaluate(`fetch('/a').then(r => r.text()).then(t => { window.got = t; }, e => { window.got = String(e); }); fetch('/b', { method: 'POST', body: 'x' }).then(() => { window.posted = true; }, () => { window.posted = false; });`);
  await p.waitForIdle(3000);
  assert.equal(p.evaluate('got').result.value, 'data');
  assert.equal(p.evaluate('posted').result.value, false);
  assert.ok(seen.includes('1.1 GET /a') && !seen.includes('1.1 POST /b'), seen.join());
  await b.close();
  server.close();
});

await test('HTTPS without HTTP/2: requests run on parallel connections', async () => {
  let active = 0, peak = 0;
  const server = https.createServer(tls, async (req, res) => {
    peak = Math.max(peak, ++active);
    if (req.url !== '/') await sleep(150);
    active--;
    res.writeHead(200, { 'content-type': req.url === '/' ? 'text/html' : 'text/javascript' });
    res.end(req.url === '/' ? Array.from({ length: 6 }, (_, i) => `<script src="/s${i}.js"></script>`).join('') : '');
  });
  const port = await listen(server);
  const b = new MemoraBrowser({ network: { insecureTls: true } });
  await b.newPage().goto(`https://127.0.0.1:${port}/`);
  assert.equal(peak, 6);
  await b.close();
  server.closeAllConnections();
  server.close();
});

await test('HTTP/2: a POST is not held back by an open event stream', async () => {
  const server = http2.createSecureServer({ ...tls, allowHTTP1: true });
  server.on('request', (req, res) => {
    if (req.url === '/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: 1\n\n'); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url === '/' ? `<script>fetch('/stream'); setTimeout(() => fetch('/save', { method: 'POST', body: 'x' }).then(() => { window.saved = true; }), 50);</script>` : 'ok');
  });
  const port = await listen(server);
  const b = new MemoraBrowser({ network: { insecureTls: true } });
  const p: any = b.newPage();
  await p.goto(`https://127.0.0.1:${port}/`, { settleTimeoutMs: 800 });
  assert.equal(p.evaluate('window.saved').result.value, true);
  p.close();
  await b.close();
  server.close();
});

await test('a slow script is waited for, not dropped', async () => {
  delays['/slow.js'] = 1800;
  const { json, errors } = await load({ '/': `<script>log = []</script><script src=/slow.js></script><script>log.push('after')</script>`, '/slow.js': `log.push('slow')` });
  assert.deepEqual(json('log'), ['slow', 'after']);
  assert.deepEqual(errors(), []);
});

await test('modules are fetched and evaluated once across script tags; large graphs load completely', async () => {
  const page: Record<string, string> = {
    '/': `<script>log = []</script><script type=module src=/a.js></script><script type=module src=/b.js></script>`,
    '/a.js': `import { inc } from './shared.js'; inc(); ${Array.from({ length: 40 }, (_, i) => `import './m${i}.js';`).join('')}`,
    '/b.js': `import { inc, n } from './shared.js'; inc(); log.push('n=' + n);`,
    '/shared.js': `log.push('shared'); export let n = 0; export function inc() { n++; }`,
  };
  for (let i = 0; i < 40; i++) page[`/m${i}.js`] = `import './shared.js'; globalThis.count = (globalThis.count || 0) + 1;`;
  const { json, errors } = await load(page);
  assert.deepEqual(json('log'), ['shared', 'n=2']);
  assert.equal(json('count'), 40);
  assert.equal(hits['/shared.js'], 1);
  assert.deepEqual(errors(), []);
});

await test('module semantics: cycles, export *, top-level await, import.meta, self import, page strings', async () => {
  const { json, errors } = await load({
    '/': `<script>log = []</script><script type=module>
      import { even } from './even.js'; import * as all from './re.js'; import def, { t } from './tla.js';
      log.push(even(10), Object.keys(all).sort().join(), t, def, "export { x };", import.meta.url.endsWith('/'), typeof module, typeof require);
    </script>`,
    '/even.js': `import { odd } from './odd.js'; export function even(n) { return n === 0 || odd(n - 1); }`,
    '/odd.js': `import { even } from './even.js'; export function odd(n) { return n !== 0 && even(n - 1); }`,
    '/re.js': `export * from './p.js'; export { t as tt } from './tla.js';`,
    '/p.js': `export const p = 1;`,
    '/tla.js': `import * as self from './tla.js'; export const t = await Promise.resolve(5); export default 'd' + Object.keys(self).length;`,
  });
  assert.deepEqual(json('log'), [true, 'p,tt', 5, 'd2', 'export { x };', true, 'undefined', 'undefined']);
  assert.deepEqual(errors(), []);
});

await test('import() loads on demand and shares the module map; unused lazy chunks are never requested', async () => {
  const { json, errors } = await load({
    '/': `<script>log = []</script><script type=module>
      import { obj } from './shared.js'; const name = 'lazy';
      const m = await import('./' + name + '.js'); log.push(m.same(obj));
      if (false) import('./never.js');
      await import('./gone.js').catch((e) => log.push(/404/.test(e.message)));
    </script>`,
    '/shared.js': `export const obj = {};`,
    '/lazy.js': `import { obj } from './shared.js'; export const same = (o) => o === obj;`,
    '/never.js': ``,
  });
  assert.deepEqual(json('log'), [true, true]);
  assert.equal(hits['/never.js'], undefined);
  assert.deepEqual(errors(), []);
});

await test('a failing module only affects itself', async () => {
  const { json, errors } = await load({
    '/': `<script>log = []</script><script type=module src=/bad.js></script><script type=module src=/dep.js></script><script type=module>log.push('ok')</script>`,
    '/bad.js': `throw new Error('boom')`, '/dep.js': `import './missing.js'; log.push('never')`,
  });
  assert.deepEqual(json('log'), ['ok']);
  assert.match(errors().join('\n'), /boom/);
  assert.match(errors().join('\n'), /missing\.js: HTTP 404/);
});

await test('waitUntil: commit runs nothing, domcontentloaded runs modules and does not wait for async scripts', async () => {
  delays['/async.js'] = 400;
  const page = { '/': `<script>log = ['inline']</script><script async src=/async.js></script><script type=module>log.push('module')</script>`, '/async.js': `log.push('async')` };
  const commit = await load(page, { waitUntil: 'commit' });
  assert.equal(commit.p.evaluate('typeof log').result.value, 'undefined');
  const dcl = await load(page, { waitUntil: 'domcontentloaded' });
  assert.deepEqual(dcl.json('log'), ['inline', 'module']);
  await sleep(600);
  assert.deepEqual(dcl.json('log'), ['inline', 'module', 'async']);
});

await test('microtasks run between scripts, with document.currentScript still set', async () => {
  const { json } = await load({ '/': `<script id=one>log = []; Promise.resolve().then(() => log.push(document.currentScript && document.currentScript.id))</script><script>log.push('two')</script>` });
  assert.deepEqual(json('log'), ['one', 'two']);
});

await test('unhandled page errors (promise chains, animation frames) are logged and never end the process', async () => {
  const { p, errors } = await load({ '/': `<script>
    fetch('/x').then((r) => r.json());
    fetch('http://127.0.0.1:1/').then((r) => r);
    requestAnimationFrame(() => { throw new Error('raf boom'); });
    requestIdleCallback(() => { throw new Error('idle boom'); });
  </script>` });
  await sleep(100);
  assert.match(errors().join('\n'), /raf boom/);
  assert.match(errors().join('\n'), /idle boom/);
  assert.match(errors().join('\n'), /in promise/);
  p.close();
});

await test('custom elements: upgrade, lifecycle, attributes, shadow root and slots', async () => {
  const { json, errors } = await load({ '/': `<body><x-a k="1"><b>s</b></x-a><p id=p></p><script>
    log = [];
    class XA extends HTMLElement {
      static observedAttributes = ['k'];
      constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>'; }
      connectedCallback() { log.push('in:' + this.children.length); }
      disconnectedCallback() { log.push('out'); }
      attributeChangedCallback(n, a, b) { log.push(n + ':' + a + '>' + b); }
    }
    customElements.define('x-a', XA);
    const el = document.querySelector('x-a');
    el.setAttribute('k', '2');
    log.push(el instanceof XA, document.body instanceof XA, el.shadowRoot.querySelector('slot').assignedElements()[0].localName);
    el.remove();
    document.getElementById('p').innerHTML = '<x-a><i></i><i></i></x-a>';
    log.push(document.createElement('x-a') instanceof XA);
  </script>` });
  assert.deepEqual(json('log'), ['k:null>1', 'in:1', 'k:1>2', true, false, 'b', 'out', 'in:2', true]);
  assert.deepEqual(errors(), []);
});

await test('DOM members: fragments, templates, insertion, traversal, token lists', async () => {
  const { json, errors } = await load({ '/': `<body><div id=d><a>1</a><!--c--><b>2</b></div><template id=t><i>x</i></template><script>
    const d = document.getElementById('d'), out = {}, $ = () => d.innerHTML;
    const w = document.createTreeWalker(d, NodeFilter.SHOW_TEXT); let s = ''; while (w.nextNode()) s += w.currentNode.data; out.walk = s;
    const back = document.createTreeWalker(d); while (back.lastChild()) {} out.back = []; do { out.back.push(back.currentNode.nodeName); } while (back.previousNode());
    const it = document.createNodeIterator(d, NodeFilter.SHOW_COMMENT); out.comment = it.nextNode().data;
    const f = document.createDocumentFragment(); f.append('m', document.createElement('u')); d.insertBefore(f, d.lastChild); out.frag = [$(), f.childNodes.length];
    d.insertBefore(d.firstChild, d.lastChild); out.move = $();
    d.firstElementChild.replaceWith('r', document.createElement('s')); out.replace = $();
    d.insertAdjacentHTML('afterbegin', '<em></em>'); d.lastChild.after('z'); out.insert = $();
    out.template = [document.getElementById('t').content.cloneNode(true).firstChild.outerHTML, document.querySelectorAll('i').length];
    d.className = 'a b'; d.classList.toggle('a', true); d.classList.replace('b', 'c'); out.cls = [...d.classList];
    const text = document.createTextNode('q'); text.nodeValue = 'changed'; out.text = text.data;
  </script>` });
  const out = json('out');
  assert.equal(out.walk, '12');
  assert.deepEqual(out.back, ['#text', 'B', '#comment', '#text', 'A', 'DIV']);
  assert.equal(out.comment, 'c');
  assert.deepEqual(out.frag, ['<a>1</a><!--c-->m<u></u><b>2</b>', 0]);
  assert.equal(out.move, '<!--c-->m<u></u><a>1</a><b>2</b>');
  assert.equal(out.replace, '<!--c-->mr<s></s><a>1</a><b>2</b>');
  assert.equal(out.insert, '<em></em><!--c-->mr<s></s><a>1</a><b>2</b>z');
  assert.deepEqual(out.template, ['<i>x</i>', 0]);
  assert.deepEqual(out.cls, ['a', 'c']);
  assert.equal(out.text, 'changed');
  assert.deepEqual(errors(), []);
});

await test('nomodule scripts are skipped, inline and external; token lists are readable by index', async () => {
  const { json, errors } = await load({
    '/': `<body class="a b"><script nomodule>window.legacy = 'inline'</script><script nomodule src="/legacy.js"></script><script>
      const l = document.body.classList;
      var out = [typeof legacy, l[0], l[1], typeof l[2], 1 in l, 2 in l, Array.prototype.slice.call(l), [...Array.prototype.values.call(l)]];
    </script>`,
    '/legacy.js': `window.legacy = 'external'`,
  });
  assert.deepEqual(json('out'), ['undefined', 'a', 'b', 'undefined', true, false, ['a', 'b'], ['a', 'b']]);
  assert.deepEqual(errors(), []);
});

await test('scripts run while the page is read: they see what is above them', async () => {
  const { json, errors } = await load({
    '/': `<!doctype html><head><script>var out = [document.body, document.readyState, document.scripts.length];</script><script src="/x.js"></script></head>
      <body><p id="a"></p><script>out.push(document.getElementById('a').id, document.getElementById('b'), document.body.lastChild === document.currentScript);</script><p id="b"></p>
      <script defer src="/d.js"></script><script type="module">out.push('module', !!document.getElementById('end'));</script><i id="end"></i></body>`,
    '/x.js': `out.push('x', document.head.lastChild.src.endsWith('/x.js'), document.body);`,
    '/d.js': `out.push('defer', document.readyState);`,
  });
  assert.deepEqual(json('out'), [null, 'loading', 1, 'x', true, null, 'a', null, true, 'defer', 'interactive', 'module', true]);
  assert.deepEqual(errors(), []);
});

await test('document.write: into the page while it loads, with scripts, in order', async () => {
  const { json, errors, p: page } = await load({
    '/': `<body><div id="here"><script>
        var out = [];
        document.write('<b id="w">now</b><scr' + 'ipt>out.push("inner"); document.write("<i id=n></i>");</scr' + 'ipt>');
        out.push(document.getElementById('w').textContent, !!document.getElementById('n'), document.getElementById('after'));
        document.write('<scr' + 'ipt src="/w.js"></scr' + 'ipt><u id="u"></u>');
        out.push(document.getElementById('u'));
      </script><p id="after"></p></div><script>out.push('next', document.getElementById('here').querySelectorAll('b,i,u,p,s').length);</script></body>`,
    '/w.js': `out.push('external'); document.write('<s></s>');`,
  });
  assert.deepEqual(json('out'), ['inner', 'now', true, null, null, 'external', 'next', 5]);
  assert.deepEqual(json(`[...document.getElementById('here').children].map(e => e.localName).filter(n => n !== 'script')`), ['b', 'i', 's', 'u', 'p']);
  assert.equal(page.document.readyState, 'complete');
  assert.deepEqual(errors(), []);
});

await test('document.write: after the page has loaded it replaces the page; scripts from files cannot do that by accident', async () => {
  const { json, p: page } = await load({
    '/': `<body><p id="old"></p><script async src="/late.js"></script></body>`,
    '/late.js': `document.write('<p id="bad"></p>'); window.ranLate = true;`,
  });
  assert.deepEqual(json(`[ranLate, !!document.getElementById('old'), document.getElementById('bad')]`), [true, true, null]);
  page.evaluate(`window.onloadCount = 0; addEventListener('x', () => { window.heard = true; }); document.open(); document.write('<title>new</title><p id="new">text'); window.partly = document.getElementById('new').textContent;
    document.write(' more</p><script>window.inNew = document.readyState; addEventListener("load", () => { window.onloadCount++; });</scr' + 'ipt>'); document.close(); dispatchEvent(new Event('x'));`);
  await page.waitForIdle(2000);
  assert.deepEqual(json(`[document.title, partly, document.getElementById('new').textContent, inNew, onloadCount, document.readyState, document.getElementById('old'), typeof heard]`), ['new', 'text', 'text more', 'loading', 1, 'complete', null, 'undefined']);
});

await test('document.write: an iframe written by the page, with a script and relative addresses', async () => {
  const { json, errors } = await load({
    '/': `<head><base href="/dir/"></head><body><iframe id="f"></iframe><script>
        var loads = 0; const f = document.getElementById('f'), d = f.contentDocument;
        d.open(); d.write('<body><p>in</p><script src="in.js"></scr' + 'ipt></body>'); d.close();
        f.onload = () => { loads++; };
      </script></body>`,
    '/dir/in.js': `parent.fromFrame = document.querySelector('p').textContent;`,
  });
  assert.deepEqual(json(`[fromFrame, loads, f.contentDocument.body.children.length]`), ['in', 1, 2]);
  assert.deepEqual(errors(), []);
});

await test('import() works in classic scripts, relative to the page or to the script file; a method named import stays as it is', async () => {
  const { json, errors } = await load({
    '/': `<body><script src="/dir/classic.js"></script><script>
      var o = { import(x) { return 'method ' + x; } }, called = o.import(1), text = "import('no')";
      import('./own.js').then(m => { window.fromPage = m.default; });
      import('/missing.js').catch(e => { window.missing = e instanceof TypeError; });
    </script></body>`,
    '/dir/classic.js': `import('./own.js').then(m => { window.fromFile = m.default; });`,
    '/dir/own.js': `export default 'of the file';`,
    '/own.js': `export default 'of the page';`,
  });
  assert.deepEqual(json(`[called, text, fromPage, fromFile, missing]`), ['method 1', "import('no')", 'of the page', 'of the file', true]);
  assert.deepEqual(errors(), []);
});

await test('performance: times count from the start of the page, with a navigation entry', async () => {
  const { json, p: page } = await load({ '/': `<body><script>var early = performance.now(); requestAnimationFrame(t => { window.frame = t; });</script></body>` });
  await page.waitForIdle(1000);
  const [early, frame, type, order, legacy] = json(`(() => { const n = performance.getEntriesByType('navigation')[0], t = performance.timing;
    return [early, frame, n.type, [n.startTime, n.responseStart, n.domInteractive, n.domContentLoadedEventEnd, n.loadEventStart, n.loadEventEnd], t.navigationStart <= t.responseStart && t.responseStart <= t.loadEventEnd && t.loadEventEnd <= Date.now()]; })()`);
  assert.ok(early >= 0 && early < 10_000 && frame >= early, `${early} ${frame}`);
  assert.equal(type, 'navigate');
  assert.deepEqual(order, [...order].sort((a: number, b: number) => a - b));
  assert.equal(legacy, true);
});

await test('Object.defineProperty(window, ...) with flags only keeps the value or getter', async () => {
  const { json } = await load({ '/': `<body></body>` });
  assert.deepEqual(json(`(() => {
    window.kept = () => 1; Object.defineProperty(window, 'kept', { writable: false }); window.kept = 2;
    window.two = 5; Object.defineProperties(window, { two: { writable: false }, three: { value: 3 } });
    window.four = 4; Reflect.defineProperty(window, 'four', { writable: false });
    Object.defineProperty(window, 'five', { get: () => 5, configurable: true }); Object.defineProperty(window, 'five', { enumerable: true });
    const o = Object.defineProperty({}, 'x', { writable: true });
    return [typeof kept, two, three, four, five, Object.keys(window).includes('five'), Object.getOwnPropertyDescriptor(o, 'x').value === undefined];
  })()`), ['function', 5, 3, 4, 5, true, true]);
});

await test('repeated lookups answer from an index that follows every change', async () => {
  const { json } = await load({ '/': `<body>${'<p class="a b"></p><i id="x"></i>'.repeat(20)}</body>` });
  assert.deepEqual(json(`(() => {
    const ask = () => { let r; for (let i = 0; i < 6; i++) r = [document.querySelectorAll('.a').length, document.querySelectorAll('#x').length, document.querySelectorAll('p').length, document.getElementById('x') === document.querySelectorAll('i')[0]]; return r; };
    const out = [ask()];
    document.querySelector('p').className = 'b'; out.push(ask());
    document.querySelector('i').remove(); out.push(ask());
    document.body.innerHTML = '<p class="a">'; out.push(ask());
    return out;
  })()`), [[20, 20, 20, true], [19, 20, 20, true], [19, 19, 20, true], [1, 0, 1, false]]);
});

await test('<base href> added, changed and removed by a script', async () => {
  const { json } = await load({ '/': `<body><a href="x"></a></body>` });
  assert.deepEqual(json(`(() => {
    const a = document.querySelector('a'), path = () => new URL(a.href).pathname, out = [path()], b = document.createElement('base');
    b.href = '/one/'; out.push(path()); document.head.append(b); out.push(path()); b.setAttribute('href', '/two/'); out.push(path()); b.remove(); out.push(path());
    return out;
  })()`), ['/x', '/x', '/one/x', '/two/x', '/x']);
});

await test('scripts wait for the stylesheets above them, and performance lists the requests', async () => {
  const { json, p: page } = await load({
    '/': `<head><link rel="stylesheet" href="/a.css"><script>var color = getComputedStyle(document.documentElement).color, sheet = !!document.querySelector('link').sheet;</script>
      <script src="/b.js"></script></head><body><script>
      fetch('/c.js').then(r => r.text()).then(() => { const x = new XMLHttpRequest(); x.open('GET', '/d.js'); x.onload = () => { window.seen = performance.getEntriesByType('resource').map(e => [e.initiatorType, new URL(e.name).pathname, e.decodedBodySize, e.responseStatus, e.responseEnd >= e.startTime]); }; x.send(); });
    </script></body>`,
    '/a.css': 'html { color: rgb(1, 2, 3) }', '/b.js': `var own = performance.getEntriesByName(document.currentScript.src)[0]?.initiatorType;`, '/c.js': '12345', '/d.js': '1',
  });
  await page.waitForIdle(1000);
  assert.deepEqual(json(`[color, sheet, own]`), ['rgb(1, 2, 3)', true, 'script']);
  assert.deepEqual(json(`seen`).sort(), [['fetch', '/c.js', 5, 200, true], ['link', '/a.css', 28, 200, true], ['script', '/b.js', 85, 200, true], ['xmlhttprequest', '/d.js', 1, 200, true]]);
});

await test('every node has listeners, and the methods can be taken from Node.prototype', async () => {
  const { json } = await load({ '/': `<body>text</body>` });
  assert.deepEqual(json(`(() => { const out = [], add = Node.prototype.addEventListener; for (const n of [document, document.body, document.body.firstChild, document.createDocumentFragment()]) { add.call(n, 'x', e => out.push(e.target === n)); n.dispatchEvent(new Event('x')); } return out; })()`), [true, true, true, true]);
});

await test('document.fonts knows the fonts of a stylesheet of another origin, whose rules are closed to the page', async () => {
  const other = http.createServer((_, res) => { res.writeHead(200, { 'content-type': 'text/css' }); res.end('@font-face { font-family: Far; src: url(far.woff2) }'); });
  await new Promise<void>(r => other.listen(0, '127.0.0.1', () => r()));
  const { json, p: page } = await load({ '/': `<head><link rel="stylesheet" href="http://127.0.0.1:${(other.address() as any).port}/f.css"></head><body><script>
    var closed = ''; try { document.styleSheets[0].cssRules; } catch (e) { closed = e.name; }
    var check = document.fonts.check('16px Far'), loaded; document.fonts.load('16px Far').then(f => { loaded = f.length; }, e => { loaded = e.name; });
  </script></body>` });
  await page.waitForIdle(1000);
  other.close();
  const [closed, check, loaded] = json(`[closed, check, loaded]`);
  assert.deepEqual([closed, check], ['SecurityError', false]);
  assert.notEqual(loaded, 'SecurityError');
});

await test('animation frames and timers have ids of their own', async () => {
  const { json, p: page } = await load({ '/': `<body><script>function status() { return 'own'; } var n = 0; setTimeout(() => {}, 1); var id = requestAnimationFrame(() => { n++; }); clearTimeout(id); cancelAnimationFrame(requestAnimationFrame(() => { n += 10; }));</script></body>` });
  await page.waitForIdle(1000);
  assert.deepEqual(json(`[id, n, status()]`), [1, 1, 'own']);
});

await test('what CSS says follows every kind of change, whatever the selectors ask for', async () => {
  // Each step changes one thing; the answer after it must be the one of a page that was made that way from the start
  const css = `[data-off] { display: none } [data-kind="b" i] { display: none } #gone { display: none } .off { display: none } .md\\:off { display: none }
    .wrap :is(.x1, i) { display: none } .wrap > .y > :where(.z) { display: none } p:nth-child(2) { display: none } .first + .next { display: none } .box:has(.inner) { display: none }
    .void:empty { display: none } body:not(.calm) .loud { display: none } [viewBox="0 0 1 1"] { display: none } a:link.l { display: none } .late { color: red }`;
  const { json } = await load({ '/': `<!doctype html><style>${css}</style><body class="calm"><div id="t">t</div><div class="wrap" id="w"><div id="in"><b id="b">b</b></div></div><div id="list"><p>1</p></div><div class="box" id="box">b</div><div class="void" id="void"></div>
    <div class="first" id="first">f</div><div id="after">a</div><div class="loud" id="loud">l</div><svg id="svg"></svg><a class="l" id="link">a</a>
    <script>
      var out = [], $ = id => document.getElementById(id), seen = el => el.getBoundingClientRect().height > 0 || el.checkVisibility();
      // Asks before and after, so that the first answer is known when the change comes
      function step(name, el, change, undo) { var a = seen(el); change(); var b = seen(el); undo && undo(); out.push([name, a, b, undo ? seen(el) : a]); }
      var t = $('t'), b = $('b');
      step('data', t, () => t.setAttribute('data-off', ''), () => t.removeAttribute('data-off'));
      step('value', t, () => { t.dataset.kind = 'a'; seen(t); t.dataset.kind = 'B'; }, () => { t.dataset.kind = 'c'; });
      step('class', t, () => t.classList.add('off'), () => { t.className = 'other'; });
      step('escaped', t, () => { t.className = 'md:off'; }, () => { t.className = ''; });
      step('id', b, () => { b.id = 'gone'; }, () => { b.id = 'b'; });
      step('is', b, () => { b.className = 'x1'; }, () => { b.className = ''; });
      step('parent', b, () => { b.className = 'z'; seen(b); $('in').className = 'y'; }, () => { $('in').className = ''; });
      step('moved', t, () => { t.className = 'x1'; seen(t); $('w').append(t); }, () => { document.body.append(t); });
      step('made', t, () => { var d = document.createElement('div'); d.className = 'wrap'; var k = document.createElement('div'); k.className = 'x1'; k.textContent = 'k'; d.append(k); seen(k); document.body.append(d); t = k; }, null);
      out.push(['made inside', seen(t)]);
      var p = $('list').firstChild;
      step('sibling', p, () => $('list').prepend(document.createElement('p')), () => $('list').firstChild.remove());
      step('next', $('after'), () => { $('after').className = 'next'; }, () => $('first').remove());
      step('has', $('box'), () => { var i = document.createElement('u'); i.className = 'inner'; $('box').append(i); }, () => $('box').lastChild.remove());
      step('empty', $('void'), () => $('void').append('text'), () => { $('void').textContent = ''; });
      step('body', $('loud'), () => { document.body.className = ''; }, () => { document.body.className = 'calm'; });
      step('svg', $('svg'), () => $('svg').setAttribute('viewBox', '0 0 1 1'), () => $('svg').removeAttribute('viewBox'));
      step('link', $('link'), () => { $('link').href = '/x'; }, () => $('link').removeAttribute('href'));
      var late = document.createElement('style');
      step('later sheet', $('loud'), () => { $('loud').setAttribute('data-new', '1'); seen($('loud')); late.textContent = '[data-new] { display: none }'; document.head.append(late); }, () => late.remove());
    </script>` });
  const hides = (name: string) => [name, true, false, true];
  assert.deepEqual(json('out'), [...['data', 'value', 'class', 'escaped', 'id', 'is', 'parent', 'moved'].map(hides), ['made', true, true, true], ['made inside', false],
    ...['sibling', 'next', 'has'].map(hides), ['empty', false, true, false], ...['body', 'svg', 'link', 'later sheet'].map(hides)]);
});

await test('innerText is the text that is shown, and writing it makes line breaks', async () => {
  const { json } = await load({ '/': `<style>.up { text-transform: uppercase } .no { display: none }</style><div id="a">one <b>two</b>  three<p class="up">four</p><span class="no">secret</span><script>1</script><table><tr><td>a</td><td>b</td></tr><tr><td>c</td></tr></table><pre>x  y</pre><textarea>typed</textarea></div><div id="b">old</div><p>before <i id="c">c</i> after</p>
    <script>var t = document.getElementById('a').innerText, b = document.getElementById('b'), c = document.getElementById('c'), p = c.parentNode; b.innerText = 'x\\ny<'; c.outerText = 'new'; var none = document.querySelector('.no').innerText;</script>` });
  assert.deepEqual(json('[t, b.innerHTML, p.innerHTML, p.childNodes.length, none]'), ['one two three\n\nFOUR\n\na\tb\nc\nx  y', 'x<br>y&lt;', 'before new after', 1, 'secret']);
});

await test('moveBefore keeps the focus and the document of a frame; custom elements are told', async () => {
  const { json } = await load({ '/': `<div id="from"><input id="i"><iframe id="f" srcdoc="<p>in</p>"></iframe><x-one id="x"></x-one><x-two id="y"></x-two></div><div id="to"></div>
    <script>
      var log = [], $ = id => document.getElementById(id);
      customElements.define('x-one', class extends HTMLElement { connectedCallback() { log.push('in 1'); } disconnectedCallback() { log.push('out 1'); } connectedMoveCallback() { log.push('moved 1'); } });
      customElements.define('x-two', class extends HTMLElement { connectedCallback() { log.push('in 2'); } disconnectedCallback() { log.push('out 2'); } });
      log.length = 0; $('i').focus(); var blurred = 0; $('i').onblur = () => blurred++;
      var doc = $('f').contentDocument;
      for (const id of ['i', 'f', 'x', 'y']) $('to').moveBefore($(id), $('to').firstChild);
      var order = [...$('to').children].map(e => e.id).join(''), refused; try { $('to').moveBefore(document.createElement('b'), null); } catch (e) { refused = e.name; }
    </script>` });
  assert.deepEqual(json(`[order, log, document.activeElement.id, blurred, doc === $('f').contentDocument, refused]`), ['yxfi', ['moved 1', 'out 2', 'in 2'], 'i', 0, true, 'HierarchyRequestError']);
});

await test('members of nodes called on something else throw the TypeError of the page', async () => {
  const { json } = await load({ '/': `<div id="d"></div><script>
    var threw = f => { try { f(); return 'no error'; } catch (e) { return e instanceof TypeError; } }, get = (o, k) => Object.getOwnPropertyDescriptor(o, k).get;
    var r = [threw(() => HTMLInputElement.prototype.value), threw(() => get(Node.prototype, 'firstChild').call({})), threw(() => Node.prototype.appendChild.call(null, d)), threw(() => d.appendChild()), threw(() => d.setAttribute('a')),
      threw(() => get(HTMLElement.prototype, 'onclick').call({})), HTMLElement.prototype.onmouseenter === undefined, Object.keys(Node.prototype).includes('appendChild'), threw(() => { 'use strict'; Node.ELEMENT_NODE = 5; }), window.constructor === Window,
      [window, new EventTarget(), d].every(t => { var asked = false; t.addEventListener('x', null, { get passive() { asked = true; } }); return asked; }), [window, document, document.body].every(t => { var e = new WheelEvent('wheel', { cancelable: true }); t.onwheel = null; t.addEventListener('wheel', e => e.preventDefault(), { once: true }); return t.dispatchEvent(e); })];
  </script>` });
  assert.deepEqual(json('r'), Array(12).fill(true));
});

await test('the load event of a script follows it at once, and tasks keep their order with timers', async () => {
  const { json } = await load({ '/': `<body><script>
      var log = [], done = () => log.length;
      for (const n of [1, 2, 3]) { const s = document.createElement('script'); s.src = '/s' + n + '.js'; s.onload = () => { log.push('load ' + n, document.currentScript); setTimeout(() => log.push('timer'), 0); }; document.body.append(s); }
      var d = document.createElement('details'), order = []; d.ontoggle = e => order.push(e.oldState + ' ' + e.newState); d.open = true; setTimeout(() => order.push('timer'), 0);
    </script>`, '/s1.js': `log.push('run 1')`, '/s2.js': `log.push('run 2')`, '/s3.js': `log.push('run 3'); Promise.resolve().then(() => Promise.resolve()).then(() => log.push('micro 3'))` });
  const log: any[] = json('log').filter((x: any) => x !== 'timer');
  for (const n of [1, 2]) assert.deepEqual(log.slice(log.indexOf(`run ${n}`), log.indexOf(`run ${n}`) + 3), [`run ${n}`, `load ${n}`, null]);
  assert.deepEqual(log.slice(log.indexOf('run 3'), log.indexOf('run 3') + 4), ['run 3', 'micro 3', 'load 3', null]);
  assert.deepEqual(json('order'), ['closed open', 'timer']);
});

await test('of <details> with the same name one is open', async () => {
  const { json } = await load({ '/': `<div id="w"><details name="a" id="d1" open></details><details name="a" id="d2" open></details><details name="a" id="d3"><p id="in">x</p></details><details name="b" id="d4" open></details></div>
    <script>
      var $ = id => document.getElementById(id), now = () => ['d1', 'd2', 'd3', 'd4'].map(id => +$(id).open).join(''), steps = [now()], events = [];
      for (const d of document.querySelectorAll('details')) d.addEventListener('toggle', e => events.push(d.id + e.newState));
      $('d2').setAttribute('open', ''); steps.push(now());
      $('d4').name = 'a'; steps.push(now());
      var late = document.createElement('details'); late.name = 'a'; late.open = true; $('w').append(late); steps.push(now() + +late.open);
      location.hash = 'in'; steps.push(now());
    </script>` });
  assert.deepEqual(json('steps'), ['1001', '0101', '0100', '01000', '0010']);
  assert.ok(json('events').includes('d3open') && json('events').includes('d2closed'));
});

await test('document.name finds images and objects, document.body can be replaced, submit() is replaced by the button', async () => {
  const { json } = await load({ '/': `<head></head><body><img id="i1" name="n1"><img id="i2"><object id="o1"></object><iframe name="f1" id="f1"></iframe><iframe name="f2" id="f2"></iframe>
    <form id="f" target="f1" action="/got"><input type="hidden" name="a" value="1"><button id="b">go</button></form>
    <script>
      var r = [document.i1 && document.i1 === document.n1, document.i2 === undefined, !!document.o1], threw; try { document.body = document.createElement('div'); } catch (e) { threw = e.name; }
      var other = document.implementation.createHTMLDocument('t'), b = other.createElement('body'); other.body = b; r.push(other.body === b, other.querySelectorAll('body').length === 1, threw === 'HierarchyRequestError');
      onload = () => { f.onclick = () => { f.submit(); f.target = 'f2'; }; document.getElementById('b').click(); };
    </script>`, '/got': '<p>got</p>' });
  assert.deepEqual(json('r'), Array(6).fill(true));
  for (let i = 0; i < 40 && !json(`document.getElementById('f2').contentWindow.location.href.includes('/got')`); i++) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(json(`['f1', 'f2'].map(id => document.getElementById(id).contentWindow.location.href.includes('/got?a=1'))`), [false, true]);
});

await test('videos have text tracks, and a canvas says that it has no drawing context', async () => {
  const { json, errors } = await load({ '/': `<video id="v"><track id="a" kind="captions" srclang="en" label="En" default><track id="b"></video><canvas id="c"></canvas><script>
      var log = [], t = v.textTracks[0], is = f => { try { f(); return false; } catch (e) { return e instanceof TypeError; } };
      v.textTracks.onchange = () => log.push('change'); v.textTracks.onaddtrack = e => log.push('add ' + e.track.label);
      var r = [v.textTracks === v.textTracks, v.textTracks.length, t.kind, t.label, t.language, t.mode, t.cues.length, v.textTracks[1].cues, a.track === t];
      t.mode = 'hidden'; t.mode = 'bad';
      var n = v.addTextTrack('metadata', 'M'); n.addCue(new VTTCue(5, 6, 'z')); n.addCue(new VTTCue(1, 2, 'y'));
      r.push(t.mode, n.cues[0].text, n.cues.length, v.textTracks.length); b.remove();
      r.push(v.textTracks.length, c.getContext('2d'), c.toDataURL(), is(() => new TextTrack()), is(() => v.addTextTrack('x')), is(() => c.getContext())); c.toBlob(x => log.push('blob ' + x));
    </script>` });
  await sleep(50);
  assert.deepEqual(json('r'), [true, 2, 'captions', 'En', 'en', 'showing', 0, null, true, 'hidden', 'y', 2, 3, 2, null, 'data:,', true, true, true]);
  assert.deepEqual(json('log').sort(), ['add M', 'blob null', 'change']);
  assert.deepEqual(errors(), []);
});

await browser.close();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed`);
