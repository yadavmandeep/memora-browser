/**
 * Auto-declutter: consent banners (by platform markup), blocking overlays and notice bars (by layout),
 * scroll unlock, reject mode, things that must be kept, and --declutter on every page load.
 * Native engine always; Chrome engine when Chrome is installed.
 *   npm run test:declutter
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MCPServer } from '../src/mcp/server.js';
import { buildDeclutterModule, parseDeclutterMode } from '../src/declutter/module.js';
import { parseAgentBrowserOptions } from '../src/cli/agent-options.js';
import { findSystemChrome } from '../src/engine/chrome-engine.js';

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

const page = (body: string, extra = '') => `<!DOCTYPE html><html lang="en"><head><title>T</title>${extra}</head><body>${body}</body></html>`;
const ARTICLE = '<main><h1>Real article</h1><p>The actual content the agent came for.</p></main>';
const PAGES: Record<string, string> = {
  '/onetrust': page(`${ARTICLE}<div id="onetrust-consent-sdk"><div id="onetrust-banner-sdk"><p>Cookie banner text</p><button>Accept all</button></div></div>
    <script>window.OneTrust = { RejectAll: function () { window.__rejected = (window.__rejected || 0) + 1; } };</script>`, '<style>body{overflow:hidden}</style>'),
  '/overlay': page(`${ARTICLE}<div class="nl-overlay" style="position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,.5);z-index:9999"><div><p>Newsletter popup text</p><input type="email"><button>×</button></div></div>`),
  '/bar': page(`${ARTICLE}<div class="notice" style="position:fixed;left:0;bottom:0;width:100%;height:80px;background:#222"><p>इस साइट पर कुकीज़ का उपयोग होता है</p><button>ठीक है</button></div>`),
  '/keep': page(`<header style="position:fixed;top:0;left:0;width:100%;height:60px"><a href="/1">1</a><a href="/2">2</a><a href="/3">3</a><a href="/4">4</a><a href="/5">5</a><a href="/6">6</a></header>
    ${ARTICLE}<div class="login" style="position:fixed;top:0;left:0;width:100%;height:100%"><form><input type="text"><input type="password"><button>Sign in</button></form></div>
    <div style="position:sticky;top:0">sticky note</div>`),
  '/opener': page(`${ARTICLE}<button id="open" onclick="var d = document.createElement('div'); d.className = 'signin'; d.setAttribute('style', 'position:fixed;top:0;left:0;width:100%;height:100%;background:#fff'); d.innerHTML = '<p>Enter your email to continue</p><input type=email><button>Continue</button>'; document.body.appendChild(d);">Log in</button>`),
  '/late': page(`${ARTICLE}<script>setTimeout(function () { var d = document.createElement('div'); d.id = 'CybotCookiebotDialog'; d.innerHTML = '<p>Late banner text</p><button>OK</button>'; document.body.appendChild(d); }, 300);</script>`),
};
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(PAGES[(req.url || '/').split('?')[0]] ?? page(ARTICLE));
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const call = async (mcp: any, name: string, args: any) => {
  const r = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: r.result.content[0].text as string, isError: !!r.result.isError };
};

console.log('\nOptions');
await test('modes and --declutter parsing', () => {
  assert.equal(parseDeclutterMode(undefined), 'hide');
  assert.equal(parseDeclutterMode('reject'), 'reject');
  assert.throws(() => parseDeclutterMode('accept'), /use hide or reject/);
  assert.deepEqual(parseAgentBrowserOptions({ declutter: true }).declutter, { mode: 'hide' });
  assert.deepEqual(parseAgentBrowserOptions({ declutter: 'reject' }).declutter, { mode: 'reject' });
  assert.equal(parseAgentBrowserOptions({}).declutter, undefined);
  assert.throws(() => parseAgentBrowserOptions({ declutter: 'accept' }), /Invalid --declutter/);
});

async function suite(engine: 'native' | 'chrome') {
  console.log(`\n${engine} engine`);
  const mcp = new MCPServer({}, engine, { toolModules: [buildDeclutterModule()] });
  const auto = new MCPServer({}, engine, { toolModules: [buildDeclutterModule({ mode: 'hide' })] });
  try {
    await test(`${engine}: consent platform banner is hidden by its markup; scroll lock removed; content stays`, async () => {
      const before = await call(mcp, 'memora_browse', { url: `${base}/onetrust` });
      assert.match(before.text, /Cookie banner text/);
      const r = await call(mcp, 'memora_declutter', {});
      assert.equal(r.isError, false, r.text);
      assert.match(r.text, /consent:OneTrust: <div id="onetrust-consent-sdk">/);
      assert.match(r.text, /Nothing was accepted or rejected/);
      // The native engine neither paints nor scrolls (its snapshot reads the whole DOM), so only Chrome has a scroll lock to undo
      if (engine === 'chrome') assert.match(r.text, /scrolling[^\n]*restored/);
      assert.doesNotMatch(r.text, /onetrust-banner-sdk/, 'the banner inside the container is not reported separately');
      const after = await call(mcp, 'memora_snapshot', {});
      assert.doesNotMatch(after.text, /Cookie banner text/);
      assert.match(after.text, /The actual content the agent came for/);
      assert.equal(String(await call(mcp, 'memora_eval', { code: 'String(window.__rejected || 0)' }).then((x) => x.text)).includes('1'), false, 'hide mode must not call the reject API');
      assert.match((await call(mcp, 'memora_declutter', {})).text, /^Nothing to declutter/, 'idempotent');
    });

    await test(`${engine}: reject mode calls the platform's reject-all, then hides`, async () => {
      await call(mcp, 'memora_browse', { url: `${base}/onetrust` });
      const r = await call(mcp, 'memora_declutter', { mode: 'reject' });
      assert.match(r.text, /Rejected all optional cookies through the platform's own API: OneTrust/);
      assert.match(r.text, /Nothing was accepted\./);
      assert.match((await call(mcp, 'memora_eval', { code: 'String(window.__rejected)' })).text, /1/);
    });

    await test(`${engine}: full-screen overlay and a bottom notice bar (Hindi) are found by layout`, async () => {
      await call(mcp, 'memora_browse', { url: `${base}/overlay` });
      assert.match((await call(mcp, 'memora_declutter', {})).text, /overlay: <div class="nl-overlay">/);
      assert.doesNotMatch((await call(mcp, 'memora_snapshot', {})).text, /Newsletter popup text/);
      await call(mcp, 'memora_browse', { url: `${base}/bar` });
      assert.match((await call(mcp, 'memora_declutter', {})).text, /bar: <div class="notice">/);
      assert.doesNotMatch((await call(mcp, 'memora_snapshot', {})).text, /कुकीज़/);
      await call(mcp, 'memora_browse', { url: `${base}/overlay` });
      assert.match((await call(mcp, 'memora_declutter', { structural: false })).text, /^Nothing to declutter/, 'structural: false only handles consent platforms');
    });

    await test(`${engine}: navigation header, login dialog and sticky elements are kept`, async () => {
      await call(mcp, 'memora_browse', { url: `${base}/keep` });
      assert.match((await call(mcp, 'memora_declutter', {})).text, /^Nothing to declutter/);
    });

    await test(`${engine}: --declutter hides banners as the page loads, before the agent reads it`, async () => {
      const r = await call(auto, 'memora_browse', { url: `${base}/onetrust` });
      assert.doesNotMatch(r.text, /Cookie banner text/);
      assert.match(r.text, /The actual content the agent came for/);
      // A page without any script of its own is decluttered too
      const plain = await call(auto, 'memora_browse', { url: `${base}/overlay` });
      assert.doesNotMatch(plain.text, /Newsletter popup text/);
      await call(auto, 'memora_browse', { url: `${base}/onetrust` });
      assert.match((await call(auto, 'memora_declutter', {})).text, /Auto-declutter had already hidden \d+ element\(s\)/);
    });

    if (engine === 'chrome') {
      await test('chrome: a banner injected after load is hidden too', async () => {
        await call(auto, 'memora_browse', { url: `${base}/late` });
        await call(auto, 'memora_wait', { kind: 'time', value: '1200' });
        assert.doesNotMatch((await call(auto, 'memora_snapshot', {})).text, /Late banner text/);
      });

      await test('chrome: a dialog the agent opens (email-only login) is not auto-hidden', async () => {
        await call(auto, 'memora_browse', { url: `${base}/opener` });
        assert.equal((await call(auto, 'memora_act', { actionId: '#open', type: 'click' })).isError, false);
        await call(auto, 'memora_wait', { kind: 'time', value: '800' });
        assert.match((await call(auto, 'memora_snapshot', {})).text, /Enter your email to continue/);
      });
    }
  } finally {
    await mcp.close();
    await auto.close();
  }
}

try {
  await suite('native');
  if (findSystemChrome()) await suite('chrome');
  else console.log('\n(Chrome not found: Chrome-engine tests skipped)');
} finally {
  site.close();
}

console.log(`\n${passed} passed\n`);
process.exit(0);
