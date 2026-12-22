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
  assert.deepEqual(out.frag, ['<a>1</a>m<u></u><b>2</b>', 0]);
  assert.equal(out.move, 'm<u></u><a>1</a><b>2</b>');
  assert.equal(out.replace, 'mr<s></s><a>1</a><b>2</b>');
  assert.equal(out.insert, '<em></em>mr<s></s><a>1</a><b>2</b>z');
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

await browser.close();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed`);
