/**
 * What makes pages with scripts load faster must not change what they do: direct selector matching agrees with css-select,
 * settling ignores keepalive requests and long timers, timezone and locale emulation still work when set late
 *   npm run test:script-speed
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as CSSselect from 'css-select';
import { MemoraBrowser } from '../src/engine/browser.js';
import { parseHTML } from '../src/dom/parser.js';
import { fastSelector } from '../src/dom/fast-selector.js';
import { matchesSelector, memoraAdapter, selectAll, selectOne } from '../src/dom/selector.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
// Same numbers on every run
let seed = 42;
const random = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
const pick = <T>(list: T[]): T => list[random(list.length)];

const TAGS = ['div', 'p', 'span', 'a', 'section'];
const CLASSES = ['a', 'b', 'c-d', 'a-b', 'A'];
const VALUES = ['x', 'x y', 'xy', 'X', '', 'y  x'];
function html(depth: number): string {
  let out = '';
  for (let i = 0; i < 1 + random(4); i++) {
    const tag = pick(TAGS);
    const cls = random(3) ? ` class="${pick([' ', '', '\n'])}${pick(CLASSES)}${pick([' ', '\t', '  '])}${pick(CLASSES)}"` : '';
    const attrs = `${random(4) ? '' : ` id="${pick(['i', 'j', 'I'])}"`}${random(2) ? '' : ` data-k="${pick(VALUES)}"`}${random(4) ? '' : ' hidden'}${random(4) ? '' : ` type="${pick(['text', 'TEXT'])}"`}`;
    out += `${pick(['', 'text', '<!--c-->'])}<${tag}${cls}${attrs}>${depth ? html(depth - 1) : 't'}</${tag}>`;
  }
  return out;
}
const simple = () => pick([() => `.${pick(CLASSES)}`, () => `#${pick(['i', 'j', 'I'])}`, () => pick(['[hidden]', '[data-k]', '[ data-k ]']),
  () => `[data-k${pick(['=', '~=', '^=', '$=', '*='])}${pick(['"x"', "'y'", 'x', '"x y"', '""', '"xy"'])}]`, () => pick(['[type=text]', '[type="TEXT"]', ':first-child', ':empty'])])();
const compound = () => {
  let out = pick([...TAGS, '*', 'DIV', '', '', '']);
  for (let i = random(3); i > 0; i--) out += simple();
  if (!random(5)) out += `:not(${pick([simple(), pick(TAGS), `${simple()}, ${simple()}`])})`;
  return out || pick(TAGS);
};
const selector = () => {
  const complex = () => { let out = compound(); for (let i = random(3); i > 0; i--) out += pick([' ', ' > ', '>', ' + ', '~', '  ']) + compound(); return out; };
  return random(5) ? complex() : `${complex()}, ${complex()}`;
};

await test('an empty word matches nothing, comments leave an element empty, and without a doctype class names have no case', () => {
  assert.equal(selectAll('p:empty', parseHTML('<!DOCTYPE html><p><!--c--></p><p></p><p> </p>')).length, 2);
  assert.equal(selectAll('[data-k~=""]', parseHTML('<!DOCTYPE html><p data-k=""></p><p data-k="x y"></p>')).length, 0);
  assert.equal(selectAll('.a', parseHTML('<p class="A"></p>')).length, 1);
  assert.equal(selectAll('.a', parseHTML('<!DOCTYPE html><p class="A"></p>')).length, 0);
});

await test('direct matching finds exactly what css-select finds (20 documents, 4000 selectors)', () => {
  let direct = 0;
  for (let d = 0; d < 20; d++) {
    const doc = parseHTML(`<!DOCTYPE html><body>${html(4)}</body>`);
    const all = selectAll('*', doc);
    for (let s = 0; s < 200; s++) {
      const css = selector();
      // Two things css-select does differently from browsers (checked on their own above)
      if (css.includes('~=""') || css.includes(':empty')) continue;
      if (fastSelector(css)) direct++;
      const root = random(3) ? doc : pick(all);
      let wanted: any[];
      try { wanted = CSSselect.selectAll(css, doc._kids, { adapter: memoraAdapter }).filter((e: any) => root === doc || (e !== root && root.contains(e))); } catch { wanted = []; }
      assert.deepEqual(selectAll(css, root).map(e => all.indexOf(e)), wanted.map(e => all.indexOf(e)), css);
      assert.equal(selectOne(css, root), wanted[0] ?? null, css);
      const el = pick(all);
      let hit = false;
      try { hit = CSSselect.is(el, css, { adapter: memoraAdapter }); } catch { /* invalid */ }
      assert.equal(matchesSelector(el, css), hit, css);
    }
  }
  assert.ok(direct > 1500, `only ${direct} selectors took the direct way`);
});

await test('all standard selectors take the direct way, the extensions of css-select do not; broken selectors match nothing', () => {
  for (const css of ['a:hover', 'p:nth-child(2)', ':is(a, b)', 'a\\:b', '[data-k="x" i]', '[type=text]', ':not(a b)', ':scope > a']) assert.ok(fastSelector(css), css);
  for (const css of ['svg|a', 'p:contains("x")']) assert.equal(fastSelector(css), null, css);
  const doc = parseHTML('<p class="a">x</p>');
  for (const css of ['', '.', 'p >', '> p', 'p,', '[', '.a..b', 'p $', ':not(']) { assert.equal(fastSelector(css), null, css); }
  assert.deepEqual(selectAll('p >', doc), []);
});

const hanging: http.ServerResponse[] = [];
const pages: Record<string, string> = {
  '/keepalive': `<p id="t">x</p><script>var t = document.querySelector("p"); fetch('/hang', { method: 'POST', body: 'x', keepalive: true }); fetch(new Request('/hang', { keepalive: true }));</script>`,
  '/fetch': `<p id="t">x</p><script>var t = document.querySelector("p"); fetch('/slow').then(r => r.text()).then(v => { t.textContent = v; });</script>`,
  '/timers': `<p id="t">x</p><script>var t = document.querySelector("p"); setTimeout(() => { t.textContent = 'short'; }, 400); setTimeout(() => { t.textContent = 'long'; }, 900);</script>`,
  '/plain': '<p id="t">x</p><script>var t = document.querySelector("p"); var before = Date; var d = new Date(Date.UTC(2026, 0, 1, 12));</script>',
  '/clock': '<p id="t">x</p><script>var t = document.querySelector("p"); class Fake extends Date {} Date = Fake;</script>',
};
const site = http.createServer((req, res) => {
  if (req.url === '/hang') { hanging.push(res); return; }
  if (req.url === '/slow') { setTimeout(() => res.end('data'), 700); return; }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(pages[req.url!] ?? '');
});
await new Promise<void>(r => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
const browser = new MemoraBrowser();
const run = (page: any, code: string) => page.evaluate(code).result.value;
const timed = async (path: string) => { const page = await browser.newPage(); const t = Date.now(); await page.goto(base + path); return { page, ms: Date.now() - t }; };

await test('keepalive requests are sent but do not hold up the page', async () => {
  const { ms } = await timed('/keepalive');
  assert.ok(ms < 1500, `${ms} ms`);
  for (let i = 0; i < 50 && hanging.length < 2; i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(hanging.length, 2);
});

await test('ordinary requests still do: their result is on the page', async () => {
  const { page } = await timed('/fetch');
  assert.equal(run(page, 't.textContent'), 'data');
});

await test('timers up to 500 ms are waited for, longer ones are not', async () => {
  const { page, ms } = await timed('/timers');
  assert.equal(run(page, 't.textContent'), 'short');
  assert.ok(ms < 850, `${ms} ms`);
});

await test('timezone and locale emulation set after the page loaded reach dates the page already has', async () => {
  const { page } = await timed('/plain');
  assert.equal(run(page, 'Date === before && Date.name'), 'Date');
  const env = page.sandbox.getEnv();
  page.sandbox.setEnv({ ...env, timezoneId: 'Asia/Tokyo', locale: 'de-DE' });
  assert.equal(run(page, '[d.getHours(), new Date(2026, 0, 1).toISOString(), Intl.DateTimeFormat().resolvedOptions().timeZone, (1234.5).toLocaleString()].join("|")'), '21|2025-12-31T15:00:00.000Z|Asia/Tokyo|1.234,5');
  page.sandbox.setEnv({ ...env, timezoneId: 'America/New_York', locale: null });
  assert.equal(run(page, 'd.getHours()'), 7);
});

await test('a clock the page installed itself stays', async () => {
  const { page } = await timed('/clock');
  page.sandbox.setEnv({ ...page.sandbox.getEnv(), timezoneId: 'Asia/Tokyo' });
  assert.equal(run(page, 'Date === Fake'), true);
});

for (const res of hanging) res.destroy();
await browser.close();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed`);
process.exit(0);
