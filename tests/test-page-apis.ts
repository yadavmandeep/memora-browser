/**
 * Small page APIs (XPath, <dialog>, media elements, focus(), cookieStore, computed styles...): the native engine has to
 * give the answers Chrome gave
 *   npm run test:page-apis                       (needs no Chrome: its answers are in tests/fixtures/page-apis.json)
 *   npx tsx tests/test-page-apis.ts --record     (asks an installed Chrome or Edge again)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ChromeEngine } from '../src/engine/chrome-engine.js';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { DIFFERENT, NAVIGATIONS, PAGE, SNIPPETS } from './page-api-snippets.js';

const FIXTURE = new URL('./fixtures/page-apis.json', import.meta.url);
const server = http.createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); });
await new Promise<void>(done => server.listen(0, 'localhost', done));
const ALL = [...Object.entries(SNIPPETS), ...Object.entries(NAVIGATIONS)];
const url = `http://localhost:${(server.address() as AddressInfo).port}/`;

async function answers(engine: any, snippets = ALL): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [name, code] of snippets) {
    await engine.goto(url);
    if (Object.hasOwn(NAVIGATIONS, name)) {
      await engine.evaluate(`{ ${code} } 0`).catch(() => {});
      await new Promise(r => setTimeout(r, 200));
      out[name] = await engine.evaluate('location.pathname + location.search');
      continue;
    }
    await engine.evaluate(`window.answer = undefined; (async () => { const wait = ms => new Promise(r => setTimeout(r, ms)); ${code} })()
      .then(v => { window.answer = JSON.stringify({ v }) }, e => { window.answer = JSON.stringify({ v: 'THROWS ' + e }) }); 0`);
    let text: unknown = '';
    for (const end = Date.now() + 5000; !text && Date.now() < end; await new Promise(r => setTimeout(r, text ? 0 : 5))) text = await engine.evaluate("window.answer || ''");
    out[name] = text ? JSON.parse(String(text)).v ?? null : 'NO ANSWER';
  }
  await engine.close();
  return out;
}

if (process.argv.includes('--record')) {
  // Three browsers at a time
  const all = ALL;
  const parts = await Promise.all([0, 1, 2].map(n => answers(new ChromeEngine({}), all.filter((_s, i) => i % 3 === n))));
  const merged = Object.assign({}, ...parts);
  fs.writeFileSync(FIXTURE, JSON.stringify(Object.fromEntries(all.map(([name]) => [name, merged[name]])), null, 1) + '\n');
}
const expected: Record<string, unknown> = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
assert.deepEqual(Object.keys(expected), ALL.map(([name]) => name), 'the recorded answers are out of date: run with --record');
const got = await answers(new NativeEngineAdapter({}));
// node:vm of Node.js 20 calls every global of the page an own property of the window
if (Number(process.versions.node.split('.')[0]) < 22) (got['elements as variables'] as unknown[])[4] = false;
const compared = ALL.length - Object.keys(DIFFERENT).length;
const different = ALL.map(([name]) => name).filter(name => { if (name in DIFFERENT) return false; try { assert.deepEqual(got[name], expected[name]); return false; } catch { return true; } });
console.log(`${compared - different.length} of ${compared} answers are the same as in Chrome, ${Object.keys(DIFFERENT).length} are known to differ`);
for (const name of different) console.log(`  ✗ ${name}\n    native ${JSON.stringify(got[name])}\n    chrome ${JSON.stringify(expected[name])}`);

// ---- What the engine does with the same parts of a page
const engine: any = new NativeEngineAdapter({});
const js = (code: string) => engine.evaluate(code);
await engine.goto(url);
await js(`g.showModal(); window.log = []; g.addEventListener('cancel', e => { log.push('cancel'); if (log.length === 1) e.preventDefault(); }); 0`);
await engine.act('#b', 'press', 'Escape');
assert.equal(await js('g.open'), true, 'a prevented cancel keeps the dialog');
await engine.act('#b', 'press', 'Escape');
assert.deepEqual([await js('g.open'), await js('log.length')], [false, 2], 'Escape closes a modal dialog');
await engine.act('#lb', 'click');
assert.equal(await js('c.checked'), true, 'a click on a label checks its box');
await js(`document.body.addEventListener('click', e => { window.seen = [e.constructor.name, e.isTrusted].join() }); 0`);
await engine.act('#su', 'click');
assert.deepEqual([await js('dt.open'), await js('seen')], [true, 'PointerEvent,true'], 'a click opens <details>');
await engine.act('#fl', 'click');
assert.equal(await js('location.hash'), '#frag', 'a click on a link to a place in the page');
await js('g2.showModal(); 0');
await engine.act('#ok', 'click');
assert.deepEqual([await js('g2.open'), await js('g2.returnValue'), await js('location.pathname')], [false, 'yes', '/'], 'a dialog form is not sent');
await engine.act('#go', 'click');
assert.equal(await js('location.pathname + location.search'), '/sub?q=1&rg=b', 'a form is sent once');
await engine.close();
console.log('Escape, labels, <details>, fragment links and dialog forms work for engine clicks');
// ---- Popovers, pointer capture and emulated browsers for engine clicks
const again: any = new NativeEngineAdapter({});
const run = (code: string) => again.evaluate(code);
await again.goto(url);
await run(`document.body.insertAdjacentHTML('beforeend', '<button id=opens popovertarget=pop>o</button><div id=pop popover>p<button id=within>w</button></div><div id=track><i id=thumb>t</i></div><div id=away>a</div>'); window.log = [];
  for (const t of ['pointerup', 'click', 'beforetoggle']) document.addEventListener(t, e => log.push(t + '@' + e.target.id), true); 0`);
const open = () => run("pop.matches(':popover-open')");
await again.act('#opens', 'click');
assert.equal(await open(), true, 'a button opens its popover');
await again.act('#within', 'click');
assert.equal(await open(), true, 'a click inside keeps it');
await run('log.length = 0');
await again.act('#away', 'click');
assert.deepEqual([await open(), await run('log.join()')], [false, 'pointerup@away,beforetoggle@pop,click@away'], 'a click beside it closes it, before the click is told');
await again.act('#opens', 'click');
await again.act('#opens', 'click');
assert.equal(await open(), false, 'its button closes it again');
await again.act('#opens', 'click');
await again.act('#opens', 'press', 'Escape');
assert.equal(await open(), false, 'Escape closes it');
await run(`log.length = 0; for (const t of ['pointerdown', 'gotpointercapture', 'pointermove', 'pointerup', 'mouseup', 'lostpointercapture', 'pointerout']) window.addEventListener(t, e => { const last = t + '@' + e.target.id + e.buttons; if (log.at(-1) !== last) log.push(last); }, true);
  track.addEventListener('pointerdown', e => track.setPointerCapture(e.pointerId)); 0`);
await again.act('#thumb', 'click');
assert.equal(await run("log.filter(l => /capture|up|click/.test(l)).join()"), 'gotpointercapture@track0,pointerup@track0,pointerup@track,mouseup@track0,lostpointercapture@track0,click@track', 'a captured pointer belongs to the element that took it');
await run('log.length = 0');
await again.act('#thumb', 'drag', undefined, { toTarget: '#away' });
assert.equal(await run("[log.some(l => /^pointer(move|up)@away/.test(l)), log.includes('pointermove@track1'), track.hasPointerCapture(1)].join()"), 'false,true,false', 'also while it is dragged elsewhere');
await again.close();
console.log('Popovers and pointer capture work for engine clicks');
server.close();
server.closeAllConnections();
process.exit(different.length ? 1 : 0);
