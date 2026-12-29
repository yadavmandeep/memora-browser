/**
 * Scripts, modules and stylesheets are cached per browser context, as their response headers allow
 *   npm run test:resource-cache
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoraBrowser } from '../src/engine/browser.js';
import { NetworkMonitor } from '../src/network/network-log.js';
import { ResourceCache } from '../src/network/resource-cache.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}

const CACHED = { 'cache-control': 'public, max-age=600' };
const hits: Record<string, number> = {};
let headers: Record<string, string> = CACHED;
const files: Record<string, [string, string]> = {
  '/': ['text/html', '<script src="/a.js"></script><script type="module" src="/m.js"></script><link rel="stylesheet" href="/s.css"><p>x</p>'],
  '/a.js': ['text/javascript', 'window.a = (window.a || 0) + 1'],
  '/m.js': ['text/javascript', 'import { v } from "/dep.js"; window.m = v'],
  '/dep.js': ['text/javascript', 'export const v = 7'],
  '/s.css': ['text/css', 'p { display: none }'],
  '/r': ['text/html', '<script src="/moved.js"></script>'],
};
const site = http.createServer((req, res) => {
  const path = req.url!;
  hits[path] = (hits[path] ?? 0) + 1;
  if (path === '/moved.js') { res.writeHead(302, { location: '/a.js', ...CACHED }); res.end(); return; }
  const [type, body] = files[path] ?? ['text/plain', ''];
  res.writeHead(files[path] ? 200 : 404, { 'content-type': type, ...(type === 'text/html' ? {} : headers) });
  res.end(body);
});
await new Promise<void>(r => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
const browser = new MemoraBrowser();
const reset = (h: Record<string, string> = CACHED) => { headers = h; for (const k of Object.keys(hits)) delete hits[k]; };
const value = (page: any, code: string) => page.evaluate(code).result.value;
const fresh = () => browser.newPage({ isolated: true });

await test('a second visit downloads no script, module or stylesheet again, and all of them still apply', async () => {
  reset();
  const page = await fresh();
  for (let i = 0; i < 3; i++) {
    await page.goto(base);
    assert.deepEqual(await value(page, '[a, m, getComputedStyle(document.querySelector("p")).display].join()'), '1,7,none');
  }
  assert.deepEqual(hits, { '/': 3, '/a.js': 1, '/m.js': 1, '/dep.js': 1, '/s.css': 1 });
});

for (const [name, h] of Object.entries<Record<string, string>>({
  'no headers': {}, 'no-store': { 'cache-control': 'no-store, max-age=600' }, 'no-cache': { 'cache-control': 'no-cache' }, 'max-age=0': { 'cache-control': 'max-age=0' },
  'only s-maxage (for proxies)': { 'cache-control': 's-maxage=600' }, 'an old Expires': { expires: 'Thu, 01 Jan 2015 00:00:00 GMT' }, 'used-up age': { 'cache-control': 'max-age=60', age: '60' },
  'Vary: Cookie': { ...CACHED, vary: 'Accept-Encoding, Cookie' }, 'Vary: *': { ...CACHED, vary: '*' },
})) {
  await test(`not cached: ${name}`, async () => {
    reset(h);
    const page = await fresh();
    await page.goto(base); await page.goto(base);
    assert.equal(hits['/a.js'], 2);
    assert.equal(hits['/s.css'], 2);
  });
}

await test('a changed script arrives once the entry has expired', async () => {
  reset({ 'cache-control': 'max-age=1' });
  const page = await fresh();
  await page.goto(base);
  await new Promise(r => setTimeout(r, 1100));
  files['/a.js'][1] = 'window.a = "new"';
  await page.goto(base);
  files['/a.js'][1] = 'window.a = (window.a || 0) + 1';
  assert.equal(await value(page, 'a'), 'new');
});

await test('browser contexts do not share entries', async () => {
  reset();
  for (let i = 0; i < 2; i++) await (await fresh()).goto(base);
  assert.equal(hits['/a.js'], 2);
});

await test('another user agent gets its own copy', async () => {
  reset();
  const page = await fresh();
  await page.goto(base);
  page.fetcher.setEmulation({ userAgent: 'Other/1.0' });
  await page.goto(base);
  assert.equal(hits['/a.js'], 2);
});

await test('a redirected script is requested again', async () => {
  reset();
  const page = await fresh();
  await page.goto(`${base}r`); await page.goto(`${base}r`);
  assert.equal(hits['/moved.js'], 2);
});

await test('mocks and offline emulation win over the cache; the network log lists cached scripts', async () => {
  reset();
  const page = await fresh();
  const monitor = (page.fetcher.monitor = new NetworkMonitor());
  await page.goto(base); await page.goto(base);
  assert.equal(monitor.filtered('/a.js').length, 2);
  assert.equal(monitor.filtered('/a.js')[1].status, 200);
  monitor.addMock({ urlPattern: '**/a.js', body: 'window.a = "mocked"', contentType: 'text/javascript' });
  await page.goto(base);
  assert.equal(await value(page, 'a'), 'mocked');
  monitor.removeMocks();
  page.fetcher.setEmulation({ offline: true });
  await assert.rejects(page.fetcher.fetchResource(`${base}a.js`), /DISCONNECTED/);
});

await test('the cache stays within its size, dropping what was used longest ago', () => {
  const cache = new ResourceCache();
  const put = (url: string, chars: number) => cache.store(url, url, { url, status: 200, statusText: 'OK', headers: CACHED, body: 'x'.repeat(chars), contentType: 'text/javascript' });
  for (const k of ['a', 'b', 'c', 'd']) put(k, 5_000_000);
  assert.ok(cache.get('a'));
  put('e', 5_000_000);
  put('huge', 5_000_001);
  assert.deepEqual(['a', 'b', 'c', 'd', 'e', 'huge'].map(k => !!cache.get(k)), [true, false, true, true, true, false]);
});

await browser.close();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed`);
process.exit(0);
