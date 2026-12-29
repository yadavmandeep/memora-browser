/**
 * waitUntil 'ready': returns early only when what is still pending cannot be the page's own content
 *   npm run test:ready
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoraBrowser } from '../src/engine/browser.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
const SLOW = 1500;
let files: Record<string, string> = {};
// One server under two names: "localhost" is the page's site, 127.0.0.1 another one
const server = http.createServer(async (req, res) => {
  const path = req.url!.split('?')[0];
  if (path.startsWith('/slow')) await new Promise(r => setTimeout(r, SLOW));
  const body = files[path] ?? (path.startsWith('/slow') ? '{"text":"late content"}' : undefined);
  res.writeHead(body === undefined ? 404 : 200, { 'content-type': path === '/' ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' });
  if (path === '/body') { res.write('{"text":'); setTimeout(() => res.end('"late content"}'), SLOW); return; }
  res.end(body ?? '');
});
await new Promise<void>(r => server.listen(0, r));
const { port } = server.address() as AddressInfo;
const own = `http://localhost:${port}`;
const other = `http://127.0.0.1:${port}`;
const browser = new MemoraBrowser();

async function load(page: Record<string, string>, opts: any = { waitUntil: 'ready' }, b = browser) {
  files = page;
  const p: any = b.newPage();
  const start = Date.now();
  await p.goto(`${own}/`, opts);
  const ms = Date.now() - start;
  const text: string = p.document.body.textContent;
  p.close();
  return { ms, text };
}
const fast = (ms: number) => assert.ok(ms < SLOW - 400, `took ${ms} ms`);
const waited = (r: { text: string }) => assert.match(r.text, /late content/);
const show = `.then(r => r.json()).then(d => { document.getElementById('out').textContent = d.text; })`;
const html = (script: string) => `<body><h1>Title</h1><div id="out"></div>${script}</body>`;

await test("the page's own request is waited for", async () => {
  waited(await load({ '/': html(`<script>fetch('/slow')${show}</script>`) }));
});
await test("the page's own request to another site (an API) is waited for", async () => {
  waited(await load({ '/': html(`<script src="/app.js"></script>`), '/app.js': `fetch('${other}/slow')${show}` }));
  waited(await load({ '/': html(`<script>fetch('${other}/slow')${show}</script>`) }));
});
await test('XMLHttpRequest and a slow response body are waited for', async () => {
  waited(await load({ '/': html(`<script>const x = new XMLHttpRequest(); x.open('GET', '/slow'); x.onload = () => { document.getElementById('out').textContent = JSON.parse(x.responseText).text; }; x.send();</script>`) }));
  waited(await load({ '/': html(`<script>fetch('/body')${show}</script>`), '/body': '-' }));
});
await test('a script of a CDN that loads content from the page\'s site is waited for', async () => {
  waited(await load({ '/': html(`<script src="${other}/lib.js"></script>`), '/lib.js': `fetch('${own}/slow')${show}` }));
});
await test('a request that renders through a timer is waited for', async () => {
  waited(await load({ '/': html(`<script>fetch('/quick').then(() => setTimeout(() => { document.getElementById('out').textContent = 'late content'; }, 400))</script>`), '/quick': '{}' }));
});
await test("another site's script asking another site is not waited for; 'load' still does", async () => {
  const page = { '/': html(`<script src="${other}/analytics.js"></script>`), '/analytics.js': `fetch('${other}/slow')${show}` };
  const r = await load(page);
  fast(r.ms);
  assert.match(r.text, /Title/);
  waited(await load(page, {}));
});
await test('prefetches are not waited for', async () => {
  for (const header of [`'next-router-prefetch': '1'`, `purpose: 'prefetch'`, `'sec-purpose': 'prefetch;prerender'`]) {
    fast((await load({ '/': html(`<script>fetch('/slow', { headers: { ${header} } })</script>`) })).ms);
  }
});
await test('an empty page and one marked aria-busy keep waiting', async () => {
  waited(await load({ '/': `<body><div id="out"></div><script src="${other}/w.js"></script></body>`, '/w.js': `fetch('${other}/slow')${show}` }));
  waited(await load({ '/': `<body><p>Menu</p><div id="out" aria-busy="true"></div><script src="${other}/w.js"></script></body>`, '/w.js': `fetch('${other}/slow')${show}` }));
});
await test('content that keeps changing is not reported as ready', async () => {
  const r = await load({ '/': html(`<script src="${other}/w.js"></script>`), '/w.js': `fetch('${other}/slow'); let n = 0; const t = setInterval(() => { document.getElementById('out').textContent = 'step ' + (++n); if (n === 12) clearInterval(t); }, 50)` });
  assert.match(r.text, /step 12/);
});
await test('a timer that restarts itself without changing the page is not waited for', async () => {
  const page = { '/': html(`<script>const again = () => setTimeout(again, 200); again();</script>`) };
  fast((await load(page)).ms);
  assert.ok((await load(page, {})).ms > SLOW);
});
await test('settleTimeoutMs still limits the wait, and network.waitUntil sets the default', async () => {
  fast((await load({ '/': html(`<script>fetch('/slow')${show}</script>`) }, { waitUntil: 'ready', settleTimeoutMs: 200 })).ms);
  const b = new MemoraBrowser({ network: { waitUntil: 'ready' } });
  const page = { '/': html(`<script>fetch('/slow', { headers: { purpose: 'prefetch' } })</script>`) };
  fast((await load(page, {}, b)).ms);
  assert.ok((await load(page, { waitUntil: 'load' }, b)).ms >= SLOW - 100);
  await b.close();
});
await test('text nodes made from numbers hold text, as in browsers', async () => {
  const r = await load({ '/': html(`<script>const t = document.createTextNode(42); document.body.append(t); document.getElementById('out').textContent = typeof t.data + typeof document.createTextNode(null).data;</script>`) });
  assert.match(r.text, /stringstring/);
});

await browser.close();
server.closeAllConnections();
server.close();
console.log(`\n${passed} passed`);
