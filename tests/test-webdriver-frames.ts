/**
 * Selenium on the native engine: shadow roots, frames, dialogs, printing
 *   npm run test:webdriver-frames
 */
process.env.ORBIS_NO_TELEMETRY = '1';
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Builder, By, until, error, type WebDriver } from 'selenium-webdriver';
import { Options } from 'selenium-webdriver/chrome.js';
import { WebDriverServer } from '../src/webdriver/server.js';
import { findSystemChrome } from '../src/engine/chrome-engine.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
const PAGES: Record<string, string> = {
  '/shadow': `<title>Shadow</title><my-card id=c><b slot=t>Slotted</b><i id=lost>Lost</i></my-card><div id=closed></div><p id=plain>x</p>
    <script>const r = document.getElementById('c').attachShadow({ mode: 'open' }); r.innerHTML = '<slot name=t></slot><input id=q><button>Go</button><span hidden>no</span><div id=in></div><p id=out></p>';
    r.querySelector('button').onclick = () => { r.getElementById('out').textContent = 'hi ' + r.getElementById('q').value; };
    r.getElementById('in').attachShadow({ mode: 'open' }).innerHTML = '<em>deep</em>'; document.getElementById('closed').attachShadow({ mode: 'closed' }).innerHTML = '<u>secret</u>';</script>`,
  '/frames': `<title>Top</title><h1>Top page</h1><iframe id=one name=one src=/inner></iframe><iframe id=two srcdoc="<p>two</p>"></iframe><div id=late></div>`,
  '/inner': `<title>Inner</title><p id=where>inner</p><a href=/next>next</a><iframe src=/deep></iframe><script>var here = 'inner';</script>`,
  '/deep': `<p id=where>deep</p>`, '/next': `<p id=where>next</p>`,
  '/dialogs': `<button id=a onclick="alert('Hello'); document.title = 'alerted'">a</button><button id=c onclick="document.title = String(confirm('Sure?'))">c</button>
    <button id=p onclick="document.title = String(prompt('Name?', 'Bob'))">p</button><button id=t onclick="setTimeout(() => alert('later'), 200)">t</button><button id=two onclick="alert(1); alert(2)">2</button>`,
};
const site = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGES[req.url!] ?? 'missing'); });
await new Promise<void>(r => site.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
const probe = net.createServer(); await new Promise<void>(r => probe.listen(0, '127.0.0.1', r)); const { port } = probe.address() as AddressInfo; await new Promise(r => probe.close(r));
const server = new WebDriverServer({ port, host: '127.0.0.1' });
await server.start();
const open = (caps: Record<string, any> = {}) => { const b = new Builder().forBrowser('chrome').setChromeOptions(new Options()).usingServer(`http://127.0.0.1:${port}`); for (const [k, v] of Object.entries(caps)) b.getCapabilities().set(k, v); return b.build(); };
const driver: WebDriver = await open();
const text = async (css: string, d: { findElement(by: any): any } = driver) => (await d.findElement(By.css(css))).getText();

await test('shadow roots: find, type, click, nested, closed, from scripts, stale', async () => {
  await driver.get(`${origin}/shadow`);
  const host = await driver.findElement(By.id('c'));
  const root = await host.getShadowRoot();
  await (await root.findElement(By.css('#q'))).sendKeys('you');
  await (await root.findElement(By.css('button'))).click();
  assert.equal(await text('#out', root), 'hi you');
  assert.equal((await root.findElements(By.css('button, input'))).length, 2);
  assert.equal(await text('em', await (await root.findElement(By.css('#in'))).getShadowRoot()), 'deep');
  assert.equal(await text('u', await driver.findElement(By.id('closed')).getShadowRoot()), 'secret');
  assert.equal(await (await root.findElement(By.css('span'))).isDisplayed(), false);
  // Slots: what no slot shows is not displayed
  assert.equal(await driver.findElement(By.css('b')).isDisplayed(), true);
  assert.equal(await driver.findElement(By.id('lost')).isDisplayed(), false);
  assert.match(await host.getText(), /Slotted[\s\S]*Go[\s\S]*deep[\s\S]*hi you/);
  await assert.rejects(driver.findElement(By.id('plain')).getShadowRoot(), (e: any) => e instanceof error.NoSuchShadowRootError || /no shadow root/.test(e.message));
  const again: any = await driver.executeScript('return arguments[0].shadowRoot', host);
  assert.equal(await text('#out', again), 'hi you');
  await driver.executeScript('arguments[0].remove()', host);
  await assert.rejects(root.findElement(By.css('button')), /no longer attached/);
});

await test('frames: by number, element and name, nested, parent, links inside, reset by navigation', async () => {
  await driver.get(`${origin}/frames`);
  await driver.switchTo().frame(0);
  assert.equal(await text('#where'), 'inner');
  assert.equal(await driver.executeScript('return here'), 'inner');
  assert.equal(await driver.getTitle(), 'Top');
  assert.equal(await driver.getCurrentUrl(), `${origin}/frames`);
  assert.match(await driver.getPageSource(), /inner/);
  await driver.switchTo().frame(await driver.findElement(By.css('iframe')));
  assert.equal(await text('#where'), 'deep');
  await driver.switchTo().parentFrame();
  assert.equal(await text('#where'), 'inner');
  await driver.findElement(By.css('a')).click();
  assert.equal(await text('#where'), 'next');
  await driver.switchTo().defaultContent();
  assert.equal(await text('h1'), 'Top page');
  await driver.wait(until.ableToSwitchToFrame(By.id('two')), 2000);
  assert.equal(await text('p'), 'two');
  await driver.switchTo().defaultContent();
  await assert.rejects(driver.switchTo().frame(9), (e: any) => e instanceof error.NoSuchFrameError);
  await assert.rejects(driver.switchTo().frame(await driver.findElement(By.css('h1'))), (e: any) => e instanceof error.NoSuchFrameError);
  // A frame added by a script
  await driver.executeScript(`document.getElementById('late').innerHTML = '<iframe src=/deep></iframe>'`);
  await driver.switchTo().frame(await driver.findElement(By.css('#late iframe')));
  assert.equal(await text('#where'), 'deep');
  await driver.switchTo().defaultContent();
  const late = await driver.findElement(By.css('#late iframe'));
  await driver.switchTo().frame(late);
  await driver.switchTo().parentFrame();
  assert.equal(await late.getTagName(), 'iframe');
  await driver.switchTo().frame(0);
  await driver.get(`${origin}/frames`);
  assert.equal(await text('h1'), 'Top page');
});

await test('a frame that is removed while it is selected', async () => {
  await driver.get(`${origin}/frames`);
  await driver.switchTo().frame(0);
  await driver.executeScript(`parent.document.getElementById('one').remove()`);
  await assert.rejects(driver.findElement(By.css('p')), (e: any) => e instanceof error.NoSuchWindowError);
  await driver.switchTo().defaultContent();
  assert.equal(await text('h1'), 'Top page');
});

await test('dialogs: text, accept, later ones, several, none', async () => {
  await driver.get(`${origin}/dialogs`);
  await assert.rejects(Promise.resolve(driver.switchTo().alert()), (e: any) => e instanceof error.NoSuchAlertError);
  await driver.findElement(By.id('a')).click();
  const alert = await driver.switchTo().alert();
  assert.equal(await alert.getText(), 'Hello');
  await alert.accept();
  assert.equal(await driver.getTitle(), 'alerted');
  await assert.rejects(Promise.resolve(driver.switchTo().alert()), (e: any) => e instanceof error.NoSuchAlertError);
  await driver.findElement(By.id('t')).click();
  await driver.wait(until.alertIsPresent(), 3000);
  assert.equal(await (await driver.switchTo().alert()).getText(), 'later');
  await (await driver.switchTo().alert()).dismiss();
  await driver.findElement(By.id('two')).click();
  for (const n of ['1', '2']) { const d = await driver.switchTo().alert(); assert.equal(await d.getText(), n); await d.accept(); }
  await driver.findElement(By.id('c')).click();
  await (await driver.switchTo().alert()).accept();
  assert.equal(await driver.getTitle(), 'true');
});

await test('dialogs: an answer the page did not get is an error; it can be set before', async () => {
  await driver.findElement(By.id('c')).click();
  await assert.rejects((await driver.switchTo().alert()).dismiss(), /already got its answer.*orbis:dialogAnswer/);
  const answer = (value: any) => fetch(`http://127.0.0.1:${port}/session/${id}/orbis/dialog-answer`, { method: 'POST', body: JSON.stringify(value) });
  const id = (await driver.getSession()).getId();
  assert.equal((await answer({ accept: false })).status, 200);
  await driver.findElement(By.id('c')).click();
  await (await driver.switchTo().alert()).dismiss();
  assert.equal(await driver.getTitle(), 'false');
  await answer({ accept: true, promptText: 'Ann' });
  await driver.findElement(By.id('p')).click();
  const d = await driver.switchTo().alert();
  await d.sendKeys('Ann');
  await d.accept();
  assert.equal(await driver.getTitle(), 'Ann');
  assert.equal((await answer({ accept: 'yes' })).status, 400);
  const other = await open({ 'orbis:dialogAnswer': { accept: false } });
  try {
    await other.get(`${origin}/dialogs`);
    await other.findElement(By.id('p')).click();
    await (await other.switchTo().alert()).dismiss();
    assert.equal(await other.getTitle(), 'null');
  } finally { await other.quit(); }
});

await test('printing to PDF (needs Chrome or Edge)', async () => {
  const print = () => (driver as any).printPage({ orientation: 'landscape', background: true });
  if (findSystemChrome()) assert.equal(Buffer.from(await print(), 'base64').subarray(0, 5).toString(), '%PDF-');
  else await assert.rejects(print(), /Chrome/);
});

await driver.quit();
await server.stop();
site.closeAllConnections();
site.close();
console.log(`\n${passed} passed\n`);
process.exit(0);
