/**
 * Form input reaches the state of real React and Vue pages, on every path that fills a field
 *   npm run test:frameworks
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as esbuild from 'esbuild';
import { Builder, By } from 'selenium-webdriver';
import { insertText } from '../src/cdp/input.js';
import { MemoraBrowser } from '../src/engine/browser.js';
import { performAction } from '../src/engine/native-actions.js';
import type { MemoraPage } from '../src/engine/page.js';
import { WebDriverServer } from '../src/webdriver/server.js';

const REACT = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
function App() {
  const [s, set] = useState({ t: '', a: '', c: false, r: '', sel: 'x', changes: 0 });
  const up = (k, v) => set(o => ({ ...o, [k]: v, changes: o.changes + 1 }));
  return <form>
    <input id="t" value={s.t} onChange={e => up('t', e.target.value)} />
    <textarea id="a" value={s.a} onChange={e => up('a', e.target.value)} />
    <input id="c" type="checkbox" checked={s.c} onChange={e => up('c', e.target.checked)} />
    <input id="r1" type="radio" name="r" checked={s.r === '1'} onChange={() => up('r', '1')} />
    <input id="r2" type="radio" name="r" checked={s.r === '2'} onChange={() => up('r', '2')} />
    <select id="s" value={s.sel} onChange={e => up('sel', e.target.value)}><option value="x">X</option><option value="y">Y</option></select>
    <p id="out">{JSON.stringify(s)}</p>
    <button id="again" type="button" onClick={() => set(o => ({ ...o }))}>render</button>
  </form>;
}
createRoot(document.getElementById('root')).render(<App />);`;

const VUE = `
import { createApp, h, reactive, vModelText, vModelCheckbox, vModelSelect, vModelRadio, withDirectives } from 'vue';
const s = reactive({ t: '', a: '', c: false, r: '', sel: 'x', n: 0 });
const model = (dir, k, tag, props, kids) => withDirectives(h(tag, { ...props, 'onUpdate:modelValue': v => { s[k] = v; } }, kids), [[dir, s[k]]]);
createApp({ render: () => h('form', [
  model(vModelText, 't', 'input', { id: 't', type: 'text' }), model(vModelText, 'a', 'textarea', { id: 'a' }),
  model(vModelCheckbox, 'c', 'input', { id: 'c', type: 'checkbox' }),
  model(vModelRadio, 'r', 'input', { id: 'r1', type: 'radio', name: 'r', value: '1' }), model(vModelRadio, 'r', 'input', { id: 'r2', type: 'radio', name: 'r', value: '2' }),
  model(vModelSelect, 'sel', 'select', { id: 's' }, [h('option', { value: 'x' }, 'X'), h('option', { value: 'y' }, 'Y')]),
  h('p', { id: 'out' }, JSON.stringify(s)), h('button', { id: 'again', type: 'button', onClick: () => { s.n++; } }, 'render'),
]) }).mount('#root');`;

const bundle = async (contents: string) => (await esbuild.build({
  stdin: { contents, loader: 'jsx', resolveDir: process.cwd() }, bundle: true, write: false, logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
})).outputFiles[0].text;
const scripts: Record<string, string> = { react: await bundle(REACT), vue: await bundle(VUE) };

const site = http.createServer((req, res) => {
  const name = req.url!.slice(1);
  if (name.endsWith('.js')) { res.setHeader('content-type', 'text/javascript'); res.end(scripts[name.slice(0, -3)]); return; }
  res.setHeader('content-type', 'text/html');
  res.end(`<title>${name}</title><div id="root"></div><script src="/${name}.js"></script>`);
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

const act = (kind: string, target: string, text?: string) => (p: MemoraPage) => performAction(p, target, kind as any, text, {});
const WAYS: Array<[name: string, run: (p: MemoraPage) => unknown, want: Record<string, unknown>]> = [
  ['act fill, input', act('fill', '#t', 'hello'), { t: 'hello', changes: 1 }],
  ['act fill, textarea', act('fill', '#a', 'hello'), { a: 'hello', changes: 1 }],
  ['act type, input', act('type', '#t', 'hello'), { t: 'hello', changes: 5 }],
  ['act type, textarea', act('type', '#a', 'hello'), { a: 'hello', changes: 5 }],
  ['fill twice, then empty', async (p) => { for (const v of ['one', 'two', '']) await act('fill', '#t', v)(p); }, { t: '', changes: 3 }],
  ['act check', act('check', '#c'), { c: true, changes: 1 }],
  ['act check, radio', async (p) => { await act('check', '#r1')(p); await act('check', '#r2')(p); }, { r: '2', changes: 2 }],
  ['act select', act('select', '#s', 'y'), { sel: 'y', changes: 1 }],
  ['page.type', (p) => p.type('#t', 'hello'), { t: 'hello', changes: 1 }],
  ['fillForm', (p) => p.fillForm({ fields: { '#t': 'hello', '#a': 'area', '#c': 'true', '#r2': 'true', '#s': 'y' } }), { t: 'hello', a: 'area', c: true, r: '2', sel: 'y', changes: 5 }],
  ['fillForm leaves a box that is already right', (p) => p.fillForm({ fields: { '#c': 'false' } }), { c: false, changes: 0 }],
  ['Input.insertText (Playwright fill)', (p) => { (p.document.querySelector('#t') as any).focus(); insertText(p, 'hello'); }, { t: 'hello', changes: 1 }],
  ['page script using the native setter', (p) => p.evaluate(`(() => { const el = document.getElementById('t');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, 'hello'); el.dispatchEvent(new Event('input', { bubbles: true })); })()`), { t: 'hello', changes: 1 }],
];

const browser = new MemoraBrowser();
const settle = () => new Promise((r) => setTimeout(r, 40));
for (const framework of ['react', 'vue']) {
  for (const [name, run, want] of WAYS) {
    await test(`${framework}: ${name}`, async () => {
      const page = await browser.newPage();
      await page.goto(`${base}/${framework}`);
      await run(page);
      await settle();
      await performAction(page, '#again', 'click', undefined, {}); // a new render shows what the framework really has
      await settle();
      const state = JSON.parse(page.document.querySelector('#out')!.textContent);
      for (const [key, value] of Object.entries(want)) {
        if (key === 'changes' && framework === 'vue') continue; // v-model does not count
        assert.deepEqual(state[key], value, `${key} in ${JSON.stringify(state)}`);
      }
      for (const id of ['t', 'a']) assert.equal((page.document.querySelector(`#${id}`) as any).value, state[id], 'the field shows the state');
      await page.close();
    });
  }
}

await test('handler properties exist as in Chrome on a device without a touch screen', async () => {
  const page = await browser.newPage();
  await page.goto('about:blank');
  const r: any = await page.evaluate(`JSON.stringify(['oninput' in document, 'onclick' in document.createElement('div'), 'ontransitionend' in document, 'ontouchstart' in document, document.onclick])`);
  assert.equal(r.result.value, '[true,true,true,false,null]');
  await page.close();
});

const server = new WebDriverServer({ port: 0, host: '127.0.0.1' } as any);
await server.start();
const driver = await new Builder().usingServer(`http://127.0.0.1:${((server as any).server.address() as AddressInfo).port}`).withCapabilities({ browserName: 'orbis' }).build();
for (const framework of ['react', 'vue']) {
  await test(`${framework}: WebDriver sendKeys and clear`, async () => {
    await driver.get(`${base}/${framework}`);
    const field = await driver.findElement(By.id('t'));
    await field.sendKeys('first');
    await field.clear();
    await field.sendKeys('hello');
    await settle();
    await driver.findElement(By.id('again')).click();
    await settle();
    assert.equal(JSON.parse(await driver.findElement(By.id('out')).getText()).t, 'hello');
  });
}
await driver.quit();
await server.stop();
await browser.close();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed`);
process.exit(0);
