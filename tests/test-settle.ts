/**
 * Reading a page after its slow API calls, without being held up by pages that never stop
 *   npm run test:settle      (the Chrome part needs Chrome or Edge)
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ChromeEngine } from '../src/engine/chrome-engine.js';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';

const shell = (script: string) => `<title>App</title><div id="root"><p id="out">Loading</p><button id="go">Go</button></div><script>
  const out = document.getElementById('out'), get = (u) => fetch(u).then(r => r.text());
  ${script}</script>`;
const PAGES: Record<string, string> = {
  // First the user, then their data: 3.2 s together
  '/chain': shell(`get('/api/1600/user').then(() => get('/api/1600/data')).then(() => { out.textContent = 'Dashboard ready'; });`),
  '/click': shell(`document.getElementById('go').onclick = () => get('/api/2800/save').then(() => { out.textContent = 'Saved'; });`),
  '/longpoll': shell(`out.textContent = 'Shown'; get('/hold');`),
  '/ticker': shell(`out.textContent = 'Shown'; setInterval(() => { document.title = String(Date.now()); out.dataset.n = Date.now(); out.append(' '); }, 30);`),
  '/plain': shell(`out.textContent = 'Shown';`),
};
const site = http.createServer((req, res) => {
  const api = /^\/api\/(\d+)\//.exec(req.url!);
  if (api) { setTimeout(() => res.end('ok'), Number(api[1])); return; }
  if (req.url === '/hold') return; // never answers
  res.setHeader('content-type', 'text/html');
  res.end(PAGES[req.url!] ?? 'missing');
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  const t0 = Date.now();
  await fn();
  passed++;
  console.log(`  ✓ ${name} (${Date.now() - t0} ms)`);
}
const timed = async (fn: () => Promise<unknown>) => { const t0 = Date.now(); await fn(); return Date.now() - t0; };

const engines = { native: () => new NativeEngineAdapter(), chrome: () => new ChromeEngine({}) };
// The engines, and the pages of one engine, do not depend on each other
await Promise.all(Object.entries(engines).map(async ([name, make]) => {
  const engine: any = make();
  const text = async () => JSON.stringify(await engine.evaluate(`document.getElementById('out').textContent`));
  await test(`${name}: opens`, () => engine.goto(`${base}/plain`));
  await test(`${name}: data of a second call that follows the first is on the page`, async () => {
    await engine.goto(`${base}/chain`);
    assert.match(await text(), /Dashboard ready/);
  });
  await test(`${name}: the answer to a click is on the page`, async () => {
    await engine.goto(`${base}/click`);
    await engine.act('#go', 'click');
    assert.match(await text(), /Saved/);
  });
  await test(`${name}: a page without open work is read at once`, async () => {
    const ms = await timed(() => engine.goto(`${base}/plain`));
    assert.ok(ms < 1200, `${ms} ms`);
  });
  if (name === 'chrome') {
    await test('chrome: a request the server holds open delays the first visit only', async () => {
      const first = await timed(() => engine.goto(`${base}/longpoll`));
      const second = await timed(() => engine.goto(`${base}/longpoll`));
      assert.ok(first < 8500, `first ${first} ms`);
      assert.ok(second < 1500, `second ${second} ms`);
    });
    await test('chrome: a page that keeps changing is read after 1.5 s', async () => {
      const ms = await timed(() => engine.goto(`${base}/ticker`));
      assert.ok(ms < 3000, `${ms} ms`);
    });
  }
  await engine.close();
}));

site.closeAllConnections();
site.close();
console.log(`\n${passed} passed`);
process.exit(0);
