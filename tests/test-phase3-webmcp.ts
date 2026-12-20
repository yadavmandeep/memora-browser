/**
 * Phase 3: WebMCP polyfill, discovery and invocation on the native engine (and Chrome when installed),
 * plus firewall classification of memora_webmcp.
 *   npx tsx tests/test-phase3-webmcp.ts
 *
 * The first suite injects the shim with engine.evaluate() into an already loaded page (the fallback the
 * tool module uses); the "init script" suite installs it with engine.addInitScript() (Hook 2) and checks
 * that a page and its iframe that feature-detect while loading see it.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { ChromeEngine, findSystemChrome } from '../src/engine/chrome-engine.js';
import { WEBMCP_SHIM_SOURCE } from '../src/webmcp/shim.js';
import { callWebMCPTool, ensureWebMCP, listWebMCPTools, webmcpCallIsReadOnly } from '../src/webmcp/client.js';
import { createPhase3Tools } from '../src/mcp/phase3-tools.js';

let passed = 0;
let skipped = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}

// A shop that feature-detects WebMCP (current spec) and also offers an explainer-era tool
const SHOP = `<!doctype html><html><head><title>Shop</title></head><body>
<ul id="cart"></ul>
<script>
  window.cart = [];
  window.registerSiteTools = function () {
    if (!('toolManager' in window)) return 'no-webmcp';
    window.toolManager.registerTool({
      name: 'search_products',
      naturalLanguageProperties: {
        title: 'Search', description: 'Search the catalog',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        outputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      },
      execute: async ({ q }) => ({ results: ['red ' + q, 'blue ' + q] }),
    });
    window.toolManager.registerTool({
      name: 'add_to_cart',
      naturalLanguageProperties: {
        description: 'Add an item to the cart',
        inputSchema: { type: 'object', properties: { sku: { type: 'string' } } },
        outputSchema: { type: 'object' },
      },
      execute: async ({ sku }) => { window.cart.push(sku); document.getElementById('cart').textContent = window.cart.join(','); return { count: window.cart.length }; },
    });
    window.toolManager.registerTool({
      name: 'checkout',
      naturalLanguageProperties: {
        description: 'Place the order', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
        annotations: { readOnlyHint: true, consequentialHint: true },
      },
      execute: async () => { throw new Error('payment declined'); },
    });
    // Not exposed to agents: no natural language properties
    window.toolManager.registerTool({ name: 'internal_debug', execute: () => 1 });
    if (navigator.modelContext) {
      navigator.modelContext.registerTool({
        name: 'legacy_lookup', description: 'Old explainer style',
        inputSchema: { type: 'object', properties: { id: { type: 'number' } } },
        annotations: { readOnlyHint: true },
        execute: async ({ id }, client) => ({ id, hasClient: typeof client.requestUserInteraction === 'function' }),
      });
    }
    return 'registered';
  };
</script></body></html>`;

// Feature-detects once while loading (top document and an iframe), and reports what it saw
const LOAD_PAGE = `<!doctype html><html><head><title>Load</title></head><body><script>
  var has = 'toolManager' in window;
  fetch('/report?doc=top&has=' + has);
  if (has) window.toolManager.registerTool({ name: 'at_load', naturalLanguageProperties: { description: 'registered during load',
    inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }, execute: async () => ({ loaded: true }) });
</script><iframe src="/frame"></iframe></body></html>`;
const FRAME_PAGE = `<!doctype html><html><body><script>fetch('/report?doc=frame&has=' + ('toolManager' in window));</script>frame</body></html>`;
const reports: Record<string, string> = {};

const server = createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  res.setHeader('content-type', 'text/html');
  if (u.pathname === '/report') { reports[u.searchParams.get('doc') || ''] = u.searchParams.get('has') || ''; res.end('ok'); return; }
  if (u.pathname === '/load') { res.end(LOAD_PAGE); return; }
  if (u.pathname === '/frame') { res.end(FRAME_PAGE); return; }
  res.end(SHOP);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

async function suite(label: string, engine: any) {
  console.log(`WebMCP on ${label}`);
  await engine.goto(url);

  await test(`${label}: before the shim the page sees no WebMCP`, async () => {
    assert.equal(await engine.evaluate('window.registerSiteTools()'), 'no-webmcp');
  });

  await test(`${label}: shim installs spec-shaped APIs once`, async () => {
    assert.equal(await ensureWebMCP(engine), 'installed');
    assert.equal(await ensureWebMCP(engine), 'present');
    const shape = JSON.parse(await engine.evaluate(`JSON.stringify({
      tm: typeof window.toolManager.registerTool, wfu: typeof window.toolManager.waitForToolsUntil,
      gt: typeof document.modelContext.getTools, ev: typeof document.modelContext.addEventListener,
      legacy: typeof navigator.modelContext.provideContext })`));
    assert.deepEqual(shape, { tm: 'function', wfu: 'function', gt: 'function', ev: 'function', legacy: 'function' });
    assert.equal(await engine.evaluate('window.registerSiteTools()'), 'registered');
  });

  await test(`${label}: duplicate names are rejected, toolchange fires, abort unregisters`, async () => {
    const r = JSON.parse(await engine.evaluate(`(async () => {
      let changes = 0; document.modelContext.ontoolchange = () => changes++;
      let dup = '';
      try { await window.toolManager.registerTool({ name: 'add_to_cart', naturalLanguageProperties: { description: 'x', inputSchema: {}, outputSchema: {} }, execute: () => 1 }); } catch (e) { dup = e.name; }
      const ac = new AbortController();
      await window.toolManager.registerTool({ name: 'temp', naturalLanguageProperties: { description: 't', inputSchema: {}, outputSchema: {} }, execute: () => 1 }, { signal: ac.signal });
      const before = (await document.modelContext.getTools()).some((t) => t.name === 'temp');
      ac.abort();
      const after = (await document.modelContext.getTools()).some((t) => t.name === 'temp');
      document.modelContext.ontoolchange = null;
      return JSON.stringify({ dup, before, after, changes });
    })()`));
    assert.deepEqual(r, { dup: 'InvalidStateError', before: true, after: false, changes: 2 });
  });

  await test(`${label}: discovery lists exposed tools with schemas and annotations`, async () => {
    const tools = await listWebMCPTools(engine);
    assert.deepEqual(tools.map((t) => t.name).sort(), ['add_to_cart', 'checkout', 'legacy_lookup', 'search_products']);
    const search = tools.find((t) => t.name === 'search_products')!;
    assert.equal(search.title, 'Search');
    assert.deepEqual(search.inputSchema, { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] });
    assert.equal(search.origin, new URL(url).origin);
    assert.equal(webmcpCallIsReadOnly(search), true);
    assert.equal(webmcpCallIsReadOnly(tools.find((t) => t.name === 'add_to_cart')), false);
    assert.equal(webmcpCallIsReadOnly(tools.find((t) => t.name === 'checkout')), false); // consequential
  });

  await test(`${label}: calls run the page's code and return parsed JSON`, async () => {
    assert.deepEqual((await callWebMCPTool(engine, 'search_products', { q: 'shoes' })).value, { results: ['red shoes', 'blue shoes'] });
    assert.deepEqual((await callWebMCPTool(engine, 'add_to_cart', { sku: 'A1' })).value, { count: 1 });
    assert.equal(await engine.evaluate('document.getElementById("cart").textContent'), 'A1');
    assert.deepEqual((await callWebMCPTool(engine, 'legacy_lookup', { id: 7 })).value, { id: 7, hasClient: true });
    await assert.rejects(callWebMCPTool(engine, 'checkout', {}), /payment declined/);
    await assert.rejects(callWebMCPTool(engine, 'nope', {}), /No WebMCP tool named "nope".*search_products/);
    await assert.rejects(callWebMCPTool(engine, 'add_to_cart', [] as any), /JSON object/);
    // Arguments cannot break out into code
    const odd = await callWebMCPTool(engine, 'search_products', { q: '"); window.pwned = 1; ("' });
    assert.ok((odd.value as any).results[0].includes('pwned'));
    assert.equal(await engine.evaluate('typeof window.pwned'), 'undefined');
  });

  await test(`${label}: memora_webmcp tool module (list → read, call → interact/submit)`, async () => {
    const mod = createPhase3Tools({});
    const ctx = { engine, currentUrl: async () => url, log: () => {} };
    assert.equal((await mod.classify('memora_webmcp', { action: 'list' }, ctx as any)).capability, 'read');
    assert.equal((await mod.classify('memora_webmcp', { action: 'call', name: 'search_products' }, ctx as any)).capability, 'interact');
    assert.equal((await mod.classify('memora_webmcp', { action: 'call', name: 'add_to_cart' }, ctx as any)).capability, 'submit');
    assert.equal((await mod.classify('memora_webmcp', { action: 'call', name: 'checkout' }, ctx as any)).capability, 'submit');
    assert.equal((await mod.classify('memora_webmcp', { action: 'call', name: 'missing' }, ctx as any)).capability, 'submit');
    const listed = await mod.call('memora_webmcp', { action: 'list' }, ctx as any);
    assert.match(listed, /search_products/);
    assert.match(listed, /read-only/);
    const called = await mod.call('memora_webmcp', { action: 'call', name: 'add_to_cart', args: { sku: 'B2' } }, ctx as any);
    assert.match(called, /"count":\s*2/);
    assert.equal(mod.returnsPageContent?.('memora_webmcp', { action: 'call' }), true);
    assert.equal(mod.changesPage?.('memora_webmcp', { action: 'call' }), true);
    assert.equal(mod.changesPage?.('memora_webmcp', { action: 'list' }), false);
    await mod.close?.();
  });
}

async function initScriptSuite(label: string, engine: any) {
  console.log(`WebMCP init script on ${label}`);
  await test(`${label}: addInitScript puts the shim in the page and its iframe before their scripts`, async () => {
    for (const k of Object.keys(reports)) delete reports[k];
    await engine.addInitScript(WEBMCP_SHIM_SOURCE);
    await engine.goto(new URL('/load', url).href);
    const deadline = Date.now() + 10000;
    while ((!reports.top || !reports.frame) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual({ top: reports.top, frame: reports.frame }, { top: 'true', frame: 'true' });
    const tools = await listWebMCPTools(engine);
    assert.deepEqual(tools.map((t) => t.name), ['at_load']);
    assert.deepEqual((await callWebMCPTool(engine, 'at_load', {})).value, { loaded: true });
    // Every later navigation gets it too
    for (const k of Object.keys(reports)) delete reports[k];
    await engine.goto(new URL('/load?again=1', url).href);
    const d2 = Date.now() + 10000;
    while (!reports.top && Date.now() < d2) await new Promise((r) => setTimeout(r, 100));
    assert.equal(reports.top, 'true');
  });
}

try {
  const native = new NativeEngineAdapter();
  try { await suite('native', native); } finally { await native.close(); }
  const native2 = new NativeEngineAdapter();
  try { await initScriptSuite('native', native2); } finally { await native2.close(); }

  if (findSystemChrome()) {
    const chrome = new ChromeEngine({}, { headless: true });
    try { await suite('chrome', chrome); } finally { await chrome.close(); }
    const chrome2 = new ChromeEngine({}, { headless: true });
    try { await initScriptSuite('chrome', chrome2); } finally { await chrome2.close(); }
  } else {
    skipped++;
    console.log('  - chrome: SKIP (no Chrome or Edge installed)');
  }
  assert.ok(WEBMCP_SHIM_SOURCE.length > 0);
} finally {
  server.close();
}

console.log(`\n${passed} passed${skipped ? `, ${skipped} skipped` : ''}`);
