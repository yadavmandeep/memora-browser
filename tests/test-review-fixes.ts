/**
 * Regression tests for issues found in the December 2026 code review of the agent-browser branch:
 * price headers signed for page requests, secret network headers behind a "read" gate, "\n" key presses
 * gated as Space, downloads posting a form from a non-submit control, native key handling on non-text
 * inputs, a page cancelling Enter, and stored secrets typed into another site's iframe.
 *   npm run test:review-fixes
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signRequest } from '../src/network/fetcher.js';
import { createRequestSigner, payIntentHeader, PAY_INTENT_HEADER } from '../src/auth/web-bot-auth.js';
import { generateSigningKey } from '../src/auth/keys.js';
import { redactHeaders } from '../src/network/network-log.js';
import { MCPServer } from '../src/mcp/server.js';
import { MemoraPage } from '../src/engine/page.js';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { ChromeEngine, findSystemChrome } from '../src/engine/chrome-engine.js';
import { isNewerVersion } from '../src/cli/version-check.js';
import { cleanUrlForLLM } from '../src/distiller/semantic-tree.js';
import { HumanHandoff } from '../src/challenge/handoff.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

const PAGES: Record<string, string> = {
  '/autosubmit': '<!doctype html><html><body><form action="/done"><label><input id="c" name="c" type="checkbox" onchange="this.form.requestSubmit()">Agree</label><input id="r" type="checkbox" onclick="return false"></form></body></html>',
  '/ids': `<!doctype html><html><body><main>${['Alpha', 'Bravo', 'Charlie'].map((n) => `<button onclick="hits.push('${n}')">${n}</button>`).join('')}</main><script>window.hits = [];</script></body></html>`,
  '/form': `<!doctype html><html><head><title>Form</title></head><body>
    <form id="f" method="post" action="/post"><input id="q" name="q" value="hello"><button id="send">Send</button></form></body></html>`,
  '/keys': `<!doctype html><html><head><title>Keys</title></head><body>
    <form id="f" action="/next"><input id="box" type="checkbox" name="c">
    <input id="noenter" name="t" onkeypress="if (event.key === 'Enter') event.preventDefault()"></form>
    <script>window.submits = 0; document.getElementById('f').addEventListener('submit', function (e) { e.preventDefault(); window.submits++; });</script></body></html>`,
};
// A client-rendered app like Memora: a spinner first, each route's code from its own slow file
PAGES['/app'] = `<!doctype html><html><head><title>App</title></head><body><div id="root"><div role="status"><svg></svg></div></div><script>
  window.show = (h) => { document.getElementById('root').innerHTML = h; };
  window.route = (n) => { const s = document.createElement('script'); s.src = '/slow/' + n + '.js'; document.head.appendChild(s); };
  setTimeout(() => route('login'), 50);</script></body></html>`;
PAGES['/polling'] = `<!doctype html><html><head><title>Polling</title></head><body><button onclick="this.textContent='Clicked'">Press</button>
  <script>(function poll() { fetch('/hang').then(poll, () => {}); })();</script></body></html>`;
let posts = 0;
const site = createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/hang') return; // a long poll: never answered
  if (path.startsWith('/slow/')) {
    const view = path.includes('login') ? '<a href="/forgot" onclick="event.preventDefault(); route(\'forgot\')">Forgot password?</a>' : '<button>Send reset link</button>';
    setTimeout(() => { res.setHeader('content-type', 'text/javascript'); res.end(`show(${JSON.stringify(view)})`); }, 700);
    return;
  }
  if (path === '/post') { posts++; res.end('posted'); return; }
  if (path === '/top') {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><html><head><title>Top</title></head><body><input id="toppw" type="password" placeholder="top password">
      <iframe src="${String(req.headers['x-frame-src'] || frameUrl)}"></iframe></body></html>`);
    return;
  }
  if (path === '/frame') {
    res.setHeader('content-type', 'text/html');
    res.end('<!doctype html><html><body><input id="framepw" type="password" placeholder="frame password"></body></html>');
    return;
  }
  res.setHeader('content-type', 'text/html');
  res.end(PAGES[path] ?? '<p>ok</p>');
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const port = (site.address() as AddressInfo).port;
const base = `http://127.0.0.1:${port}`;
// Another origin for the iframe: same server, other host name
const frameUrl = `http://localhost:${port}/frame`;

const call = async (mcp: any, name: string, args: any) => {
  const r = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: String(r.result.content[0].text), isError: !!r.result.isError };
};

try {
  console.log('\nPay-per-crawl price headers');

  await test('a page cannot get a price header signed; the payment service can', async () => {
    const signer = createRequestSigner({ key: generateSigningKey() });
    const fromPage: Record<string, string> = { 'Crawler-Max-Price': 'USD 50', accept: '*/*' };
    signRequest(signer, 'GET', 'https://paid.example/x', fromPage);
    assert.equal(Object.keys(fromPage).some((k) => /crawler-/i.test(k)), false, 'price header dropped');
    assert.doesNotMatch(fromPage['Signature-Input'], /crawler-/);

    const forged: Record<string, string> = { 'crawler-exact-price': 'USD 1.00', [PAY_INTENT_HEADER]: 'guess' };
    signRequest(signer, 'GET', 'https://paid.example/x', forged);
    assert.equal(forged['crawler-exact-price'], undefined, 'a wrong marker does not help');
    assert.equal(forged[PAY_INTENT_HEADER], undefined, 'the marker never leaves');

    const paid: Record<string, string> = { 'crawler-exact-price': 'USD 1.00', ...payIntentHeader() };
    signRequest(signer, 'GET', 'https://paid.example/x', paid);
    assert.equal(paid['crawler-exact-price'], 'USD 1.00');
    assert.match(paid['Signature-Input'], /"crawler-exact-price"/);
    assert.equal(paid[PAY_INTENT_HEADER], undefined);

    const noSigner: Record<string, string> = { 'crawler-max-price': 'USD 5', ...payIntentHeader() };
    signRequest(undefined, 'GET', 'https://paid.example/x', noSigner);
    assert.equal(noSigner[PAY_INTENT_HEADER], undefined, 'marker removed even without a signer');
  });

  await test('the network log never shows the payment marker, even with includeSecrets', () => {
    const h = { Authorization: 'Bearer t', [PAY_INTENT_HEADER]: 'secret-marker', accept: '*/*' };
    assert.deepEqual(redactHeaders(h), { Authorization: '[REDACTED]', accept: '*/*' });
    assert.deepEqual(redactHeaders(h, true), { Authorization: 'Bearer t', accept: '*/*' });
  });

  console.log('\nFirewall gates (MCP server, native engine)');
  const mcp = new MCPServer({}, 'native', { firewall: { preset: 'standard', actions: { submit: 'deny', download: 'allow' } } });
  try {
    await test('memora_network with includeSecrets needs the "cookies" permission', async () => {
      await call(mcp, 'memora_browse', { url: `${base}/form` });
      const plain = await call(mcp, 'memora_network', { action: 'log' });
      assert.equal(plain.isError, false, plain.text);
      const secret = await call(mcp, 'memora_network', { action: 'log', includeSecrets: true });
      assert.equal(secret.isError, true);
      assert.match(secret.text, /cookies/);
    });

    await test('pressing "\\n" in a form field is gated as Enter (submit), not as Space', async () => {
      await call(mcp, 'memora_browse', { url: `${base}/form` });
      for (const key of ['\n', '\r', 'Shift+\n']) {
        const r = await call(mcp, 'memora_act', { type: 'press', key, actionId: '#q' });
        assert.equal(r.isError, true, `${JSON.stringify(key)}: ${r.text}`);
        assert.match(r.text, /submit/);
      }
      assert.equal(posts, 0);
    });

    await test('download from a text field inside a POST form is refused and posts nothing', async () => {
      await call(mcp, 'memora_browse', { url: `${base}/form` });
      const r = await call(mcp, 'memora_download', { actionId: '#q' });
      assert.equal(r.isError, true);
      assert.match(r.text, /not a link/);
      const viaButton = await call(mcp, 'memora_download', { actionId: '#send' });
      assert.equal(viaButton.isError, true, 'a submit button needs the submit permission');
      assert.match(viaButton.text, /submit/);
      assert.equal(posts, 0);
    });
  } finally {
    await mcp.close();
  }

  console.log('\nNative keyboard');
  await test('Space toggles a focused checkbox; Enter cancelled by keypress does not submit', async () => {
    const m = new MCPServer({}, 'native', {});
    try {
      await call(m, 'memora_browse', { url: `${base}/keys` });
      await call(m, 'memora_act', { type: 'press', key: ' ', actionId: '#box' });
      assert.match((await call(m, 'memora_eval', { code: 'String(document.getElementById("box").checked) + "|" + document.getElementById("box").value' })).text, /^true\|on$/, 'checked, and its value is still "on" (no space typed into it)');
      await call(m, 'memora_act', { type: 'press', key: 'Enter', actionId: '#noenter' });
      assert.match((await call(m, 'memora_eval', { code: '"submits=" + window.submits' })).text, /submits=0/);
    } finally {
      await m.close();
    }
  });

  console.log('\nAction IDs of elements that are gone');
  await test('an @id never acts on another element', async () => {
    const page = new MemoraPage();
    const html = (attr: (n: string) => string) => `<main>${['A', 'B', 'C'].map((n) => `<button ${attr(n)} onclick="hits.push('${n}')">${n} button</button>`).join('')}</main><script>window.hits=[]</script>`;
    for (const attr of [(n: string) => `id="${n}"`, () => '']) {
      const load = () => { page.setContent(html(attr), 'https://ids.test/'); page.evaluate('hits.length = 0'); page.getSemanticSnapshot(); };
      const hits = () => page.evaluate('hits.join()').result.value;
      load();
      page.evaluate('document.querySelector("button").remove()');
      assert.equal(await page.click('@1'), false, 'removed, no new snapshot');
      page.getSemanticSnapshot();
      assert.equal(await page.click('@1'), false, 'removed, new snapshot');
      assert.equal(hits(), '');
      assert.equal(await page.click('@3'), true);
      assert.equal(hits(), 'C');
      // Moved by an element inserted before it
      load();
      page.evaluate('document.querySelector("main").insertAdjacentHTML("afterbegin", "<button>Banner</button>")');
      assert.equal(await page.click('@2'), true);
      assert.equal(hits(), 'B');
      // Replaced by an identical node (framework re-render)
      load();
      page.evaluate('{ const m = document.querySelector("main"); m.innerHTML = m.innerHTML; }');
      assert.equal(await page.click('@2'), true);
      assert.equal(hits(), 'B');
      assert.equal(await page.click('@99'), false, 'never shown');
    }
  });
  const value = (r: any) => String(r?.result?.value ?? r?.value ?? r ?? '');
  async function goneCase(engine: NativeEngineAdapter | ChromeEngine, label: string) {
    await test(`${label}: an @id whose element was removed fails`, async () => {
      await engine.goto(`${base}/ids`);
      await engine.getSemanticSnapshot();
      await engine.evaluate('document.querySelector("button").remove()');
      await engine.getSemanticSnapshot();
      await assert.rejects(() => engine.act('@1', 'click'));
      assert.equal(value(await engine.evaluate('window.hits.join()')), '');
      await engine.act('@2', 'click');
      assert.equal(value(await engine.evaluate('window.hits.join()')), 'Bravo');
    });
  }
  const goneNative = new NativeEngineAdapter();
  try { await goneCase(goneNative, 'native'); } finally { await goneNative.close(); }
  if (findSystemChrome()) {
    const goneChrome = new ChromeEngine({});
    try {
      await goneCase(goneChrome, 'chrome');
      await test('chrome: checking a box that submits its form is not reported as a failure', async () => {
        for (let i = 0; i < 5; i++) {
          await goneChrome.goto(`${base}/autosubmit`);
          await goneChrome.act('#c', 'check');
        }
        await goneChrome.goto(`${base}/autosubmit`);
        await assert.rejects(() => goneChrome.act('#r', 'check'), /did not check it/);
      });
    } finally { await goneChrome.close(); }
  }

  console.log('\nUpdate notice');
  await test('only a higher version counts as an update', () => {
    for (const [latest, current, expected] of [
      ['0.5.2', '0.5.1', true], ['0.10.0', '0.9.9', true], ['1.0.0', '0.99.0', true], ['0.5.2', '0.5.2-rc.1', true], ['0.5.2-rc.10', '0.5.2-rc.9', true],
      ['0.5.0', '0.5.1', false], ['0.5.2', '0.5.2', false], ['0.9.9', '0.10.0', false], ['0.5.2-rc.1', '0.5.2', false],
      [undefined, '0.5.2', false], ['latest', '0.5.2', false],
    ] as Array<[unknown, string, boolean]>) {
      assert.equal(isNewerVersion(latest, current), expected, `${latest} vs ${current}`);
    }
  });

  console.log('\nLinks and handoff');
  await test('mailto: and tel: links keep their scheme', () => {
    assert.equal(cleanUrlForLLM('mailto:support@example.com'), 'mailto:support@example.com');
    assert.equal(cleanUrlForLLM('tel:+15550100'), 'tel:+15550100');
    assert.equal(cleanUrlForLLM('https://example.com/a?utm_source=x&b=1'), 'https://example.com/a?b=1');
    assert.equal(cleanUrlForLLM('/pricing'), '/pricing');
  });
  await test('starting a handoff writes nothing to stdout (the MCP stream)', async () => {
    const written: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: any) => { written.push(String(chunk)); return true; }) as any;
    const window: any = { navigationCount: 0, openForHuman: async () => {}, isClosed: () => false, currentChallenge: async () => null, close: async () => {} };
    const handoff = new HumanHandoff({}, { available: () => null, engineFactory: () => window });
    try { await handoff.start('https://example.com/'); } finally { process.stdout.write = write; }
    await handoff.close();
    assert.deepEqual(written, []);
  });

  console.log('\nStored secrets and iframes');
  async function frameCase(engine: NativeEngineAdapter | ChromeEngine, label: string) {
    await test(`${label}: a stored secret is not typed into an iframe from another origin`, async () => {
      await engine.goto(`${base}/top`);
      await new Promise((r) => setTimeout(r, 300));
      const snap: any = await engine.getSemanticSnapshot({ maxActions: Infinity } as any);
      const inFrame = snap.actions.find((a: any) => a.frame && /frame password/.test(`${a.name ?? ''} ${a.text ?? ''} ${a.placeholder ?? ''} ${a.selector ?? ''} ${JSON.stringify(a)}`));
      const top = snap.actions.find((a: any) => !a.frame && /toppw|top password/.test(JSON.stringify(a)));
      assert.ok(inFrame && top, JSON.stringify(snap.actions).slice(0, 600));
      await assert.rejects(() => (engine as any).fillSecret(inFrame.actionId, 'S3cret-value', base), (e: any) => /Refusing to fill a stored secret/.test(e.message) && !e.message.includes('S3cret-value'));
      await (engine as any).fillSecret(top.actionId, 'S3cret-value', base);
      await assert.rejects(() => (engine as any).fillSecret(top.actionId, 'S3cret-value', 'https://other.example'), /Refusing to fill/);
    });
  }
  async function settleCase(engine: NativeEngineAdapter | ChromeEngine, label: string) {
    const names = async () => JSON.stringify(((await engine.getSemanticSnapshot({ maxActions: Infinity } as any)) as any).actions);
    await test(`${label}: a page that shows a spinner first is read once its content is there`, async () => {
      await engine.goto(`${base}/app`);
      assert.match(await names(), /Forgot password/);
    });
    await test(`${label}: after a click the reply shows the new view, not the old one`, async () => {
      await engine.act('a', 'click');
      assert.match(await names(), /Send reset link/);
      assert.doesNotMatch(await names(), /Forgot password/);
    });
    await test(`${label}: a page with an open long poll does not hold up a click`, async () => {
      await engine.goto(`${base}/polling`);
      const t0 = Date.now();
      await engine.act('button', 'click');
      assert.ok(Date.now() - t0 < 1500, `click took ${Date.now() - t0} ms`);
      assert.match(await names(), /Clicked/);
    });
  }
  const native = new NativeEngineAdapter();
  try { await frameCase(native, 'native'); await settleCase(native, 'native'); } finally { await native.close(); }
  if (findSystemChrome()) {
    const chrome = new ChromeEngine({});
    try { await frameCase(chrome, 'chrome'); await settleCase(chrome, 'chrome'); } finally { await chrome.close(); }
  } else {
    console.log('  (Chrome not found: Chrome case skipped)');
  }
} finally {
  site.close();
}

console.log(`\n${passed} passed\n`);
process.exit(0);
