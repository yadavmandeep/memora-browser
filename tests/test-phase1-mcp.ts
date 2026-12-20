/**
 * Phase 1 agent-browser surface of the MCP server and CLI: memora_act action types, memora_navigate,
 * memora_tabs, memora_wait, memora_dialog, memora_emulate, memora_download, memora_pdf, memora_screenshot
 * options, firewall capabilities, --mask-pii, and the Chrome / emulation CLI flags.
 *   npx tsx tests/test-phase1-mcp.ts
 *
 * Runs against a fake engine that records calls, so it does not depend on Chrome or the native engine.
 */

import assert from 'node:assert/strict';
import { MCPServer, ACTION_TYPES, type MCPServerOptions } from '../src/mcp/server.js';
import { parseAgentBrowserOptions } from '../src/cli/agent-options.js';
import type { EmulationState, TabInfo, DialogRecord, DialogPolicy } from '../src/engine/agent-api.js';

process.env.ORBIS_NO_TELEMETRY = '1';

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

const EMAIL = 'jane.doe@example.com';

class FakeEngine {
  calls: Array<{ method: string; args: any[] }> = [];
  url = 'https://shop.test/start';
  title = 'Start';
  pageText = `Contact ${EMAIL} for help`;
  tabs: TabInfo[] = [{ id: 't1', url: 'https://shop.test/start', title: 'Start', active: true }];
  dialogs: DialogRecord[] = [];
  policy: DialogPolicy = { action: 'accept' };
  waitOk = true;
  moved = true;
  target: { tag: string; type: string | null; inForm: boolean } | null = { tag: 'button', type: 'submit', inForm: true };
  emulation: EmulationState = {
    viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, userAgent: 'UA',
    locale: 'en-US', timezoneId: 'UTC', geolocation: null, colorScheme: 'light', reducedMotion: 'no-preference', offline: false,
  };

  private rec(method: string, ...args: any[]) { this.calls.push({ method, args }); }
  last(method: string) { return [...this.calls].reverse().find((c) => c.method === method); }
  count(method: string) { return this.calls.filter((c) => c.method === method).length; }

  async goto(url: string) { this.rec('goto', url); this.url = url; return { status: 200, url }; }
  async getSemanticSnapshot(opts?: any) {
    this.rec('getSemanticSnapshot', opts);
    return { url: this.url, title: this.title, actionMapText: `@1 [input] email (value: ${EMAIL})\n${this.pageText}`, interactiveCount: 1, tokenEstimate: 10, markdown: this.pageText, actions: [] };
  }
  async getMarkdown() { return this.pageText; }
  async diff() { return {}; }
  async fillForm(o: any) { this.rec('fillForm', o); return { fieldsFilled: Object.keys(o.fields).length, submitted: !!o.submitActionId, url: this.url, title: this.title }; }
  async act(target: string, type: string, text?: string, opts?: any) { this.rec('act', target, type, text, opts); return { success: true, url: this.url, title: this.title }; }
  async inspect() { return {}; }
  async extract() { return [{ text: this.pageText }]; }
  async storage(_t: string, action: string, key?: string, value?: string) { this.rec('storage', action, key, value); return 'ok'; }
  async cookies(action: string, name?: string, value?: string) { this.rec('cookies', action, name, value); return 'ok'; }
  getLogs() { return [{ type: 'log', text: `user ${EMAIL}`, timestamp: 0 }]; }
  async reload() { this.rec('reload'); return { status: 200, url: this.url }; }
  async html(sel?: string) { this.rec('html', sel); return `<html><body>${this.pageText}</body></html>`; }
  async evaluate() { return 1; }
  async getStructuredData() { return {}; }
  async fork() { return 'forked'; }
  async saveSession() {}
  async loadSession() {}
  async close() { this.rec('close'); }
  async describeTarget(t: string) { this.rec('describeTarget', t); return this.target; }

  async goBack() { this.rec('goBack'); this.url = 'https://shop.test/prev'; return { url: this.url, moved: this.moved }; }
  async goForward() { this.rec('goForward'); this.url = 'https://shop.test/next'; return { url: this.url, moved: this.moved }; }
  async listTabs() { this.rec('listTabs'); return this.tabs; }
  async newTab(url?: string) {
    this.rec('newTab', url);
    this.tabs.forEach((t) => (t.active = false));
    const tab = { id: `t${this.tabs.length + 1}`, url: url || 'about:blank', title: 'New', active: true };
    this.tabs.push(tab);
    this.url = tab.url;
    return tab;
  }
  async switchTab(id: string) {
    this.rec('switchTab', id);
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) throw new Error(`No tab "${id}"`);
    this.tabs.forEach((t) => (t.active = t === tab));
    this.url = tab.url;
    return tab;
  }
  async closeTab(id?: string) {
    this.rec('closeTab', id);
    this.tabs = this.tabs.filter((t) => t.id !== (id ?? this.tabs.find((x) => x.active)?.id));
    if (this.tabs.length) this.tabs[0].active = true;
    return this.tabs;
  }
  async wait(spec: any) { this.rec('wait', spec); return { ok: this.waitOk, elapsedMs: 12, detail: this.waitOk ? 'matched' : 'timeout' }; }
  setDialogPolicy(p: DialogPolicy) { this.rec('setDialogPolicy', p); this.policy = p; }
  getDialogs(clear?: boolean) { this.rec('getDialogs', clear); const d = this.dialogs; if (clear) this.dialogs = []; return d; }
  async emulate(o: any) { this.rec('emulate', o); if (o.viewport) this.emulation.viewport = o.viewport; if (o.locale) this.emulation.locale = o.locale; return this.emulation; }
  getEmulation() { return this.emulation; }
  async download(o: any) { this.rec('download', o); return { path: '/tmp/a.zip', filename: 'a.zip', bytes: 3, mimeType: 'application/zip', url: o.url || 'https://shop.test/a.zip' }; }
  async pdf(o: any) { this.rec('pdf', o); return { path: '/tmp/p.pdf', bytes: 9, source: 'print' as const }; }
  async screenshot(o: any) { this.rec('screenshot', o); return Buffer.from(`img ${EMAIL}`); }
}

function makeServer(options: MCPServerOptions = {}): { mcp: MCPServer; engine: FakeEngine } {
  const mcp = new MCPServer({}, 'native', options);
  const engine = new FakeEngine();
  (mcp as any).engine = engine;
  (mcp as any).currentUrl = engine.url;
  return { mcp, engine };
}

let nextId = 1;
async function call(mcp: MCPServer, name: string, args: any = {}): Promise<{ text: string; isError: boolean }> {
  const res = await (mcp as any).handleMessage({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } });
  return { text: res.result.content[0].text, isError: !!res.result.isError };
}

// ── Tool schemas ────────────────────────────────────────────────────────────
console.log('\nTool schemas');

await test('tools/list has every new tool with its parameters; memora_act lists all action types', async () => {
  const { mcp } = makeServer();
  const res = await (mcp as any).handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const tools = new Map<string, any>(res.result.tools.map((t: any) => [t.name, t]));
  for (const n of ['memora_navigate', 'memora_tabs', 'memora_wait', 'memora_dialog', 'memora_emulate', 'memora_download', 'memora_pdf', 'memora_reload', 'memora_smart_wait', 'memora_fill_form']) {
    assert.ok(tools.has(n), n);
  }
  const act = tools.get('memora_act').inputSchema;
  assert.deepEqual(act.properties.type.enum, ACTION_TYPES);
  assert.deepEqual(act.required, ['type']);
  for (const p of ['key', 'value', 'files', 'toActionId', 'modifiers', 'button', 'clickCount', 'direction', 'amount']) assert.ok(act.properties[p], p);
  assert.doesNotMatch(tools.get('memora_act').description, /append/);
  for (const n of ['memora_pdf', 'memora_download']) assert.match(tools.get(n).description, /ORBIS_OUTPUT_DIR/);
  assert.deepEqual(tools.get('memora_navigate').inputSchema.properties.action.enum, ['back', 'forward', 'reload']);
  assert.deepEqual(tools.get('memora_tabs').inputSchema.properties.action.enum, ['list', 'new', 'switch', 'close']);
  assert.deepEqual(tools.get('memora_wait').inputSchema.properties.kind.enum, ['selector', 'text', 'url', 'load', 'function', 'time']);
  assert.ok(tools.get('memora_emulate').inputSchema.properties.listDevices);
  const shot = tools.get('memora_screenshot').inputSchema.properties;
  assert.ok(shot.fullPage && shot.actionId);
  await mcp.close();
});

// ── memora_act ──────────────────────────────────────────────────────────────
console.log('\nmemora_act');

await test('per-type validation gives clear errors and never reaches the engine', async () => {
  const { mcp, engine } = makeServer();
  const cases: Array<[any, RegExp]> = [
    [{ type: 'press', actionId: '@1' }, /"press" needs "key"/],
    [{ type: 'select', actionId: '@1' }, /"select" needs "value"/],
    [{ type: 'select', actionId: '@1', value: [] }, /"select" needs "value"/],
    [{ type: 'upload', actionId: '@1' }, /"upload" needs "files"/],
    [{ type: 'drag', actionId: '@1' }, /"drag" needs "toActionId"/],
    [{ type: 'type', actionId: '@1' }, /"type" needs "text"/],
    [{ type: 'fill', actionId: '@1' }, /"fill" needs "text"/],
    [{ type: 'click' }, /"click" needs "actionId"/],
    [{ type: 'swipe', actionId: '@1' }, /Unsupported action type "swipe"/],
    [{ type: 'click', actionId: '@1', modifiers: ['Ctrl'] }, /"modifiers" must be an array of Alt, Control, Meta, Shift/],
    [{ type: 'click', actionId: '@1', button: 'side' }, /"button" must be left, right or middle/],
    [{ type: 'click', actionId: '@1', clickCount: 0 }, /"clickCount"/],
    [{ type: 'scroll', direction: 'sideways' }, /"direction"/],
    [{ type: 'select', actionId: '@1', value: [1] }, /"value" must be a string or an array of strings/],
  ];
  for (const [args, re] of cases) {
    const r = await call(mcp, 'memora_act', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.text, re);
  }
  assert.equal(engine.count('act'), 0);
  await mcp.close();
});

await test('arguments map onto act(target, type, text, ActOptions)', async () => {
  const { mcp, engine } = makeServer();
  let r = await call(mcp, 'memora_act', { type: 'press', key: 'Control+A' });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(engine.last('act')!.args, ['', 'press', undefined, { key: 'Control+A' }]);
  assert.match(r.text, /Successfully performed "press" on the page\./);

  await call(mcp, 'memora_act', { type: 'drag', actionId: '@2', toActionId: '#bin' });
  assert.deepEqual(engine.last('act')!.args, ['@2', 'drag', undefined, { toTarget: '#bin' }]);

  await call(mcp, 'memora_act', { type: 'select', actionId: '@3', value: ['Red', 'Blue'] });
  assert.deepEqual(engine.last('act')!.args[3], { value: ['Red', 'Blue'] });

  await call(mcp, 'memora_act', { type: 'upload', actionId: '@4', files: ['a.txt', '/b.png'] });
  assert.deepEqual(engine.last('act')!.args[3], { files: ['a.txt', '/b.png'] });

  await call(mcp, 'memora_act', { type: 'click', actionId: '@5', modifiers: ['Control', 'Shift'], button: 'middle', clickCount: 2 });
  assert.deepEqual(engine.last('act')!.args[3], { modifiers: ['Control', 'Shift'], button: 'middle', clickCount: 2 });

  await call(mcp, 'memora_act', { type: 'scroll', direction: 'down', amount: 400 });
  assert.deepEqual(engine.last('act')!.args, ['', 'scroll', undefined, { direction: 'down', amount: 400 }]);

  r = await call(mcp, 'memora_act', { type: 'type', actionId: '@1', text: 'hi' });
  assert.deepEqual(engine.last('act')!.args.slice(0, 3), ['@1', 'type', 'hi']);
  assert.match(r.text, /Successfully performed "type" on @1\.\nCurrent URL: https:\/\/shop\.test\/start\nPage Title: "Start"/);
  await mcp.close();
});

// ── New tools ───────────────────────────────────────────────────────────────
console.log('\nNavigation, tabs, waits, dialogs, emulation, downloads, PDF, screenshots');

await test('memora_navigate: back / forward return the new view and reset the diff baseline; reload delegates', async () => {
  const { mcp, engine } = makeServer();
  let r = await call(mcp, 'memora_navigate', { action: 'back' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^Went back to https:\/\/shop\.test\/prev\.\nPage Title: "Start"/);
  assert.equal((mcp as any).currentUrl, 'https://shop.test/prev');
  assert.ok((mcp as any).diffBaseline);
  await call(mcp, 'memora_navigate', { action: 'forward' });
  assert.equal(engine.count('goForward'), 1);
  r = await call(mcp, 'memora_navigate', { action: 'reload' });
  assert.equal(engine.count('reload'), 1);
  assert.match(r.text, /^Page reloaded in/);
  engine.moved = false;
  r = await call(mcp, 'memora_navigate', { action: 'back' });
  assert.match(r.text, /No previous page in this tab's history/);
  r = await call(mcp, 'memora_navigate', { action: 'sideways' });
  assert.equal(r.isError, true);
  await mcp.close();
});

await test('memora_tabs: list / new / switch / close', async () => {
  const { mcp, engine } = makeServer();
  let r = await call(mcp, 'memora_tabs', { action: 'new', url: 'https://shop.test/cart' });
  assert.deepEqual(engine.last('newTab')!.args, ['https://shop.test/cart']);
  assert.match(r.text, /^Opened tab \[t2\] at https:\/\/shop\.test\/cart; it is now active\./);
  assert.equal((mcp as any).currentUrl, 'https://shop.test/cart');
  r = await call(mcp, 'memora_tabs', { action: 'list' });
  assert.match(r.text, /2 tab\(s\)/);
  assert.match(r.text, /^\* \[t2\] New - https:\/\/shop\.test\/cart$/m);
  r = await call(mcp, 'memora_tabs', { action: 'switch' });
  assert.equal(r.isError, true);
  assert.match(r.text, /"switch" needs "id"/);
  r = await call(mcp, 'memora_tabs', { action: 'switch', id: 't1' });
  assert.match(r.text, /^Switched to tab \[t1\]/);
  (mcp as any).diffBaseline = { stale: true };
  const snaps = engine.count('getSemanticSnapshot');
  r = await call(mcp, 'memora_tabs', { action: 'close', id: 't2' });
  assert.deepEqual(engine.last('closeTab')!.args, ['t2']);
  assert.match(r.text, /Closed tab \[t2\]/);
  assert.equal(engine.count('getSemanticSnapshot'), snaps + 1, 'fresh @IDs for the new active tab');
  assert.equal((mcp as any).diffBaseline.url, 'https://shop.test/start');
  assert.match(r.text, /@1 \[input\]/);
  await mcp.close();
});

await test('memora_wait: spec mapping, validation, failure is an error', async () => {
  const { mcp, engine } = makeServer();
  let r = await call(mcp, 'memora_wait', { kind: 'selector', value: '#done', state: 'hidden', timeoutMs: 500 });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(engine.last('wait')!.args[0], { kind: 'selector', value: '#done', state: 'hidden', timeoutMs: 500 });
  assert.match(r.text, /satisfied after 12ms/);
  await call(mcp, 'memora_wait', { kind: 'load' });
  assert.deepEqual(engine.last('wait')!.args[0], { kind: 'load' });
  for (const [args, re] of [
    [{ kind: 'text' }, /wait "text" needs "value"/],
    [{ kind: 'time', value: 'soon' }, /milliseconds/],
    [{ kind: 'url', value: '/x', state: 'visible' }, /"state" only applies/],
    [{ kind: 'load', value: 'idle' }, /load, domcontentloaded or networkidle/],
    [{ kind: 'nap' }, /Unsupported wait kind/],
  ] as Array<[any, RegExp]>) {
    const e = await call(mcp, 'memora_wait', args);
    assert.equal(e.isError, true);
    assert.match(e.text, re);
  }
  engine.waitOk = false;
  r = await call(mcp, 'memora_wait', { kind: 'text', value: 'Thanks' });
  assert.equal(r.isError, true);
  assert.match(r.text, /did not succeed after 12ms: timeout/);
  await mcp.close();
});

await test('memora_dialog: status lists dialogs, policy sets accept / dismiss', async () => {
  const { mcp, engine } = makeServer();
  assert.equal((await call(mcp, 'memora_dialog', {})).text, 'No dialogs recorded.');
  engine.dialogs = [{ type: 'prompt', message: 'Name?', handled: 'accepted', response: 'Bo', url: 'https://shop.test/start', timestamp: 0 }];
  let r = await call(mcp, 'memora_dialog', { action: 'status', clear: true });
  assert.match(r.text, /prompt "Name\?" -> accepted with "Bo"/);
  assert.deepEqual(engine.last('getDialogs')!.args, [true]);
  r = await call(mcp, 'memora_dialog', { action: 'policy', accept: false });
  assert.deepEqual(engine.policy, { action: 'dismiss' });
  r = await call(mcp, 'memora_dialog', { action: 'policy', accept: true, promptText: 'yes' });
  assert.deepEqual(engine.policy, { action: 'accept', promptText: 'yes' });
  assert.equal((await call(mcp, 'memora_dialog', { action: 'policy' })).isError, true);
  await mcp.close();
});

await test('memora_emulate: options mapping, resolved state, device list', async () => {
  const { mcp, engine } = makeServer();
  let r = await call(mcp, 'memora_emulate', {
    device: 'iPhone 15', width: 390, locale: 'de-DE', timezone: 'Europe/Berlin', latitude: 52.5, longitude: 13.4, accuracy: 10,
    colorScheme: 'dark', reducedMotion: 'reduce', offline: true, headers: { 'X-Test': 1 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, userAgent: 'Bot',
  });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(engine.last('emulate')!.args[0], {
    device: 'iPhone 15', viewport: { width: 390, height: 800 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, offline: true, userAgent: 'Bot',
    locale: 'de-DE', timezoneId: 'Europe/Berlin', geolocation: { latitude: 52.5, longitude: 13.4, accuracy: 10 }, colorScheme: 'dark',
    reducedMotion: 'reduce', extraHTTPHeaders: { 'X-Test': '1' },
  });
  assert.match(r.text, /Viewport: 390x800/);
  assert.match(r.text, /Locale: de-DE/);
  await call(mcp, 'memora_emulate', { clearGeolocation: true });
  assert.deepEqual(engine.last('emulate')!.args[0], { geolocation: null });
  r = await call(mcp, 'memora_emulate', {});
  assert.equal(engine.count('emulate'), 2, 'no options: report the state without changing it');
  assert.match(r.text, /^Emulation in effect:/);
  assert.equal((await call(mcp, 'memora_emulate', { latitude: 100, longitude: 0 })).isError, true);
  assert.equal((await call(mcp, 'memora_emulate', { colorScheme: 'blue' })).isError, true);
  r = await call(mcp, 'memora_emulate', { listDevices: true });
  assert.match(r.text, /^\d+ device\(s\):/);
  assert.match(r.text, /iPhone/);
  await mcp.close();
});

await test('memora_download / memora_pdf / memora_screenshot map their options', async () => {
  const { mcp, engine } = makeServer();
  assert.match((await call(mcp, 'memora_download', {})).text, /Provide "url".*or "actionId"/);
  let r = await call(mcp, 'memora_download', { actionId: '@7', dir: 'out', filename: 'r.zip' });
  assert.deepEqual(engine.last('download')!.args[0], { target: '@7', dir: 'out', filename: 'r.zip' });
  assert.match(r.text, /Downloaded "a\.zip" \(3 bytes, application\/zip\)\.\nSaved to: \/tmp\/a\.zip/);
  await call(mcp, 'memora_download', { url: 'https://shop.test/f.csv' });
  assert.deepEqual(engine.last('download')!.args[0], { url: 'https://shop.test/f.csv' });
  r = await call(mcp, 'memora_pdf', { path: 'x.pdf', format: 'A4', landscape: true, printBackground: false });
  assert.deepEqual(engine.last('pdf')!.args[0], { path: 'x.pdf', format: 'A4', landscape: true, printBackground: false });
  assert.match(r.text, /Printed the page to PDF \(9 bytes\): \/tmp\/p\.pdf/);
  r = await call(mcp, 'memora_screenshot', { fullPage: true, actionId: '@2', format: 'jpeg', quality: 50 });
  assert.deepEqual(engine.last('screenshot')!.args[0], { format: 'jpeg', quality: 50, fullPage: true, target: '@2' });
  assert.match(r.text, /^data:image\/jpeg;base64,/);
  await mcp.close();
});

// ── Firewall ────────────────────────────────────────────────────────────────
console.log('\nFirewall');

await test('classify(): capability of every new tool and act variant', async () => {
  const { mcp, engine } = makeServer();
  const cap = async (tool: string, args: any) => (await (mcp as any).classify(tool, args)).capability;
  engine.target = { tag: 'input', type: 'text', inForm: true };
  const table: Array<[string, any, string]> = [
    ['memora_navigate', { action: 'back' }, 'navigate'],
    ['memora_navigate', { action: 'reload' }, 'navigate'],
    ['memora_tabs', { action: 'list' }, 'read'],
    ['memora_tabs', { action: 'new', url: 'https://x.test' }, 'navigate'],
    ['memora_tabs', { action: 'switch', id: 't1' }, 'navigate'],
    ['memora_act', { type: 'press', actionId: '@1', key: 'NumpadEnter' }, 'submit'],
    ['memora_act', { type: 'press', actionId: '@1', key: 'Shift+enter' }, 'submit'],
    ['memora_act', { type: 'press', actionId: '@1', key: 'Control+NUMPADENTER' }, 'submit'],
    ['memora_act', { type: 'press', actionId: '@1', key: 'Space' }, 'interact'],
    ['memora_act', { type: 'type', actionId: '@1', text: 'hello' }, 'interact'],
    ['memora_act', { type: 'type', actionId: '@1', text: 'hello\n' }, 'submit'],
    ['memora_act', { type: 'fill', actionId: '@1', text: 'a\rb' }, 'submit'],
    ['memora_download', { actionId: '@1' }, 'download'],
    ['memora_tabs', { action: 'close', id: 't1' }, 'navigate'],
    ['memora_wait', { kind: 'selector', value: '#a' }, 'read'],
    ['memora_wait', { kind: 'function', value: 'window.ready' }, 'script'],
    ['memora_dialog', { action: 'status' }, 'read'],
    ['memora_dialog', { action: 'policy', accept: true }, 'interact'],
    ['memora_emulate', { locale: 'de-DE' }, 'session'],
    ['memora_emulate', { listDevices: true }, 'read'],
    ['memora_download', { url: 'https://x.test/a' }, 'download'],
    ['memora_pdf', {}, 'download'],
    ['memora_screenshot', { fullPage: true }, 'read'],
    ['memora_act', { type: 'upload', actionId: '@1', files: ['a'] }, 'submit'],
    ['memora_act', { type: 'press', actionId: '@1', key: 'Enter' }, 'submit'],
    ['memora_act', { type: 'press', key: 'Enter' }, 'submit'],
    ['memora_act', { type: 'press', actionId: '@1', key: 'Tab' }, 'interact'],
    ['memora_act', { type: 'fill', actionId: '@1', text: 'x' }, 'interact'],
    ['memora_act', { type: 'select', actionId: '@1', value: 'a' }, 'interact'],
    ['memora_act', { type: 'drag', actionId: '@1', toActionId: '@2' }, 'interact'],
    ['memora_act', { type: 'hover', actionId: '@1' }, 'interact'],
    ['memora_act', { type: 'click', actionId: '@1' }, 'interact'],
  ];
  for (const [tool, args, expected] of table) assert.equal(await cap(tool, args), expected, `${tool} ${JSON.stringify(args)}`);
  engine.target = { tag: 'textarea', type: null, inForm: true };
  assert.equal(await cap('memora_act', { type: 'press', actionId: '@1', key: 'Enter' }), 'interact', 'Enter in a textarea is a newline');
  assert.equal(await cap('memora_act', { type: 'type', actionId: '@1', text: 'line1\nline2' }), 'interact', '\\n in a textarea is a newline');
  assert.equal(await cap('memora_act', { type: 'type', actionId: '@1', text: 'x\r' }), 'submit');
  assert.equal(await cap('memora_act', { type: 'press', actionId: '@1', key: 'Control+Enter' }), 'submit');
  engine.target = { tag: 'input', type: 'text', inForm: false };
  assert.equal(await cap('memora_act', { type: 'press', actionId: '@1', key: 'Enter' }), 'interact');
  assert.equal(await cap('memora_act', { type: 'fill', actionId: '@1', text: 'x\n' }), 'interact', 'outside a form a line break submits nothing');
  engine.target = { tag: 'button', type: 'button', inForm: true };
  assert.equal(await cap('memora_act', { type: 'press', actionId: '@1', key: ' ' }), 'interact', 'Space on type=button');
  engine.target = null;
  assert.equal(await cap('memora_act', { type: 'press', actionId: '@1', key: 'Space' }), 'submit', 'undescribable target fails closed');
  assert.equal(await cap('memora_act', { type: 'press', key: ' ' }), 'submit', 'no target fails closed');
  engine.target = { tag: 'button', type: 'submit', inForm: true };
  assert.equal(await cap('memora_act', { type: 'click', actionId: '@1' }), 'submit');
  assert.equal(await cap('memora_act', { type: 'dblclick', actionId: '@1' }), 'submit');
  assert.equal(await cap('memora_act', { type: 'hover', actionId: '@1' }), 'interact');
  for (const key of [' ', 'Space', 'Spacebar', 'space']) assert.equal(await cap('memora_act', { type: 'press', actionId: '@1', key }), 'submit', `press ${JSON.stringify(key)} on a submit button`);
  engine.target = { tag: 'button', type: null, inForm: true };
  assert.equal(await cap('memora_act', { type: 'press', actionId: '@1', key: 'Spacebar' }), 'submit', 'default button in a form');
  // A download started from a submit control needs the submit gate too
  engine.target = { tag: 'button', type: 'submit', inForm: true };
  const dl = await (mcp as any).classify('memora_download', { actionId: '@9' });
  assert.equal(dl.capability, 'download');
  assert.deepEqual(dl.also.map((r: any) => r.capability), ['submit']);
  await mcp.close();
});

await test('memora_tabs switch is checked against the destination tab URL', async () => {
  const { mcp, engine } = makeServer({ firewall: { domains: { allow: ['shop.test'] } } });
  engine.tabs.push({ id: 't2', url: 'https://evil.test/x', title: 'Evil', active: false });
  const req = await (mcp as any).classify('memora_tabs', { action: 'switch', id: 't2' });
  assert.equal(req.url, 'https://evil.test/x');
  const r = await call(mcp, 'memora_tabs', { action: 'switch', id: 't2' });
  assert.equal(r.isError, true);
  assert.match(r.text, /Blocked by Orbis firewall/);
  assert.equal(engine.count('switchTab'), 0);
  assert.equal((await call(mcp, 'memora_tabs', { action: 'switch', id: 't1' })).isError, false);
  await mcp.close();
});

await test('download from a submit button needs both gates; memora_pdf is gated as download', async () => {
  const asked: string[] = [];
  const { mcp, engine } = makeServer({ firewall: { preset: 'standard', actions: { download: 'allow' } }, confirm: (req) => { asked.push(req.capability); return false; } });
  engine.target = { tag: 'button', type: 'submit', inForm: true };
  let r = await call(mcp, 'memora_download', { actionId: '@3' });
  assert.equal(r.isError, true);
  assert.deepEqual(asked, ['submit']);
  assert.equal(engine.count('download'), 0);
  engine.target = { tag: 'a', type: null, inForm: false };
  r = await call(mcp, 'memora_download', { actionId: '@4' });
  assert.equal(r.isError, false, r.text);
  await mcp.close();
  const std = makeServer({ firewall: { preset: 'standard' } });
  r = await call(std.mcp, 'memora_pdf', { path: '../../evil.pdf' });
  assert.equal(r.isError, true);
  assert.match(r.text, /Blocked by Orbis firewall/);
  assert.equal(std.engine.count('pdf'), 0);
  await std.mcp.close();
});

await test('standard preset: download denied, upload / Enter-submit / wait-function need a confirmation that is not available', async () => {
  const { mcp, engine } = makeServer({ firewall: { preset: 'standard' } });
  let r = await call(mcp, 'memora_download', { url: 'https://shop.test/a.zip' });
  assert.equal(r.isError, true);
  assert.match(r.text, /Blocked by Orbis firewall/);
  assert.equal(engine.count('download'), 0);
  r = await call(mcp, 'memora_act', { type: 'upload', actionId: '@1', files: ['secret.txt'] });
  assert.equal(r.isError, true);
  assert.match(r.text, /no confirmation channel/);
  r = await call(mcp, 'memora_act', { type: 'press', actionId: '@1', key: 'Enter' });
  assert.equal(r.isError, true);
  r = await call(mcp, 'memora_wait', { kind: 'function', value: 'window.x' });
  assert.equal(r.isError, true);
  assert.equal(engine.count('act') + engine.count('wait'), 0);
  // Allowed tools still run, with page output fenced as untrusted content
  r = await call(mcp, 'memora_navigate', { action: 'back' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /<untrusted_content_[0-9a-f]+>/);
  await mcp.close();
});

await test('confirm handler sees an accurate summary for an upload; approved upload runs', async () => {
  const asked: string[] = [];
  const { mcp, engine } = makeServer({ firewall: { preset: 'standard' }, confirm: (req) => { asked.push(req.summary); return true; } });
  const r = await call(mcp, 'memora_act', { type: 'upload', actionId: '@1', files: ['report.pdf'] });
  assert.equal(r.isError, false, r.text);
  assert.match(asked[0], /^upload 1 file\(s\) \(report\.pdf\) to @1/);
  assert.equal(engine.count('act'), 1);
  await mcp.close();
});

await test('page-changing new tools trigger the hidden-HTML rescan', async () => {
  const { mcp, engine } = makeServer({ firewall: { preset: 'standard' } });
  for (const [tool, args] of [['memora_navigate', { action: 'forward' }], ['memora_tabs', { action: 'new' }], ['memora_wait', { kind: 'time', value: '1' }], ['memora_emulate', { listDevices: true }]] as const) {
    const before = engine.count('html');
    const r = await call(mcp, tool, args);
    assert.equal(r.isError, false, `${tool}: ${r.text}`);
    assert.equal(engine.count('html'), before + 1, tool);
  }
  const before = engine.count('html');
  await call(mcp, 'memora_tabs', { action: 'list' });
  assert.equal(engine.count('html'), before + 1, 'memora_tabs is page-changing for every action');
  const b2 = engine.count('html');
  await call(mcp, 'memora_pdf', {});
  assert.equal(engine.count('html'), b2, 'memora_pdf does not rescan');
  await mcp.close();
});

// ── PII masking ─────────────────────────────────────────────────────────────
console.log('\n--mask-pii');

await test('page output is masked; screenshots exempt; off by default', async () => {
  const off = makeServer();
  assert.match((await call(off.mcp, 'memora_inspect', {})).text, new RegExp(EMAIL.replace(/\./g, '\\.')));
  await off.mcp.close();

  const { mcp } = makeServer({ maskPII: true });
  for (const [tool, args] of [['memora_inspect', {}], ['memora_act', { type: 'click', actionId: '@1' }], ['memora_console', {}], ['memora_extract', { selector: 'p' }], ['memora_html', {}], ['memora_navigate', { action: 'back' }]] as const) {
    const r = await call(mcp, tool, args);
    assert.equal(r.isError, false, r.text);
    assert.doesNotMatch(r.text, /jane\.doe@example\.com/, tool);
    assert.match(r.text, /\[PII:EMAIL:1\]/, tool);
  }
  const shot = await call(mcp, 'memora_screenshot', {});
  assert.equal(Buffer.from(shot.text.split(',')[1], 'base64').toString(), `img ${EMAIL}`);
  await mcp.close();
});

await test('placeholders typed back are restored before reaching the engine; stable across calls', async () => {
  const { mcp, engine } = makeServer({ maskPII: true });
  await call(mcp, 'memora_inspect', {});
  await call(mcp, 'memora_act', { type: 'fill', actionId: '@1', text: 'to: [PII:EMAIL:1]' });
  assert.equal(engine.last('act')!.args[2], `to: ${EMAIL}`);
  await call(mcp, 'memora_act', { type: 'select', actionId: '@2', value: ['[PII:EMAIL:1]', 'x'] });
  assert.deepEqual(engine.last('act')!.args[3].value, [EMAIL, 'x']);
  await call(mcp, 'memora_fill_form', { fields: { '@1': '[PII:EMAIL:1]', '@2': 'plain' }, submitActionId: '@3' });
  assert.deepEqual(engine.last('fillForm')!.args[0], { fields: { '@1': EMAIL, '@2': 'plain' }, submitActionId: '@3' });
  // Same value -> same placeholder on a later call
  assert.match((await call(mcp, 'memora_console', {})).text, /user \[PII:EMAIL:1\]/);
  await mcp.close();
});

await test('masking works with the firewall on, and the audit log keeps the placeholder', async () => {
  const { mcp, engine } = makeServer({ maskPII: true, firewall: { preset: 'standard', audit: { includeArgs: 'full' } } as any });
  const r = await call(mcp, 'memora_inspect', {});
  assert.match(r.text, /untrusted_content_/);
  assert.doesNotMatch(r.text, /jane\.doe@example\.com/);
  await call(mcp, 'memora_act', { type: 'type', actionId: '@1', text: '[PII:EMAIL:1]' });
  assert.equal(engine.last('act')!.args[2], EMAIL);
  const audit = mcp.firewall.audit.recent(5).map((e: any) => JSON.stringify(e)).join('\n');
  assert.doesNotMatch(audit, /jane\.doe@example\.com/);
  await mcp.close();
});

await test('error messages are masked, in the reply and in the audit log', async () => {
  const { mcp, engine } = makeServer({ maskPII: true, firewall: { preset: 'standard', audit: { includeArgs: 'full' } } as any });
  (engine as any).extract = async () => { throw new Error(`no element near ${EMAIL}`); };
  const r = await call(mcp, 'memora_extract', { selector: 'p' });
  assert.equal(r.isError, true);
  assert.doesNotMatch(r.text, /jane\.doe@example\.com/);
  assert.match(r.text, /no element near \[PII:EMAIL:1\]/);
  assert.doesNotMatch(JSON.stringify(mcp.firewall.audit.recent(5)), /jane\.doe@example\.com/);
  await mcp.close();
  const off = makeServer({ maskPII: true });
  (off.engine as any).html = async () => { throw new Error(`bad ${EMAIL}`); };
  assert.match((await call(off.mcp, 'memora_html', {})).text, /bad \[PII:EMAIL:1\]/);
  await off.mcp.close();
});

await test('memora_wait value and memora_download url are unmasked', async () => {
  const { mcp, engine } = makeServer({ maskPII: true });
  await call(mcp, 'memora_inspect', {});
  await call(mcp, 'memora_wait', { kind: 'text', value: 'Hi [PII:EMAIL:1]' });
  assert.equal(engine.last('wait')!.args[0].value, `Hi ${EMAIL}`);
  await call(mcp, 'memora_download', { url: 'https://shop.test/u?e=[PII:EMAIL:1]' });
  assert.equal(engine.last('download')!.args[0].url, `https://shop.test/u?e=${EMAIL}`);
  await mcp.close();
});

await test('engine trace masking is switched on and shares the server masker (no second placeholder set)', async () => {
  const { PIIMasker } = await import('../src/firewall/pii/masker.js');
  const engineMasker = new PIIMasker();
  const calls: boolean[] = [];
  // The engine is built in the constructor: give NativeEngineAdapter the Chrome engine's masking hooks
  const { NativeEngineAdapter } = await import('../src/engine/native-adapter.js');
  const na = NativeEngineAdapter.prototype as any;
  const had = [na.setPIIMasking, na.getPIIMasker];
  na.setPIIMasking = (on: boolean) => { calls.push(on); };
  na.getPIIMasker = () => engineMasker;
  try {
    const mcp = new MCPServer({}, 'native', { maskPII: true });
    assert.deepEqual(calls, [true]);
    assert.equal((mcp as any).piiMasker, engineMasker);
    const off = new MCPServer({}, 'native', {});
    assert.deepEqual(calls, [true], 'not enabled without maskPII');
    await mcp.close();
    await off.close();
  } finally {
    na.setPIIMasking = had[0];
    na.getPIIMasker = had[1];
  }
  // Already-masked text passes through the shared masker unchanged (no double masking)
  const once = engineMasker.mask(`a ${EMAIL}`).text;
  assert.equal(engineMasker.mask(once).text, once);
});

// ── Server options & CLI flags ──────────────────────────────────────────────
console.log('\nServer options and CLI flags');

await test('Chrome options with --engine native are refused', () => {
  assert.throws(() => new MCPServer({}, 'native', { chrome: { cdpUrl: 'http://127.0.0.1:9222' } }), /need the Chrome engine/);
  assert.throws(() => new MCPServer({}, 'native', { chrome: { headless: false } }), /need the Chrome engine/);
});

await test('parseAgentBrowserOptions: Chrome flags imply the chrome engine', () => {
  assert.deepEqual(parseAgentBrowserOptions({}), { engine: 'auto', maskPII: false });
  assert.deepEqual(parseAgentBrowserOptions({ engine: 'native', maskPii: true }), { engine: 'native', maskPII: true });
  assert.deepEqual(parseAgentBrowserOptions({ cdpUrl: 'http://127.0.0.1:9222' }), { engine: 'chrome', chrome: { cdpUrl: 'http://127.0.0.1:9222' }, maskPII: false });
  assert.deepEqual(parseAgentBrowserOptions({ engine: 'auto', chromeProfile: 'C:/profiles/work', headed: true }), { engine: 'chrome', chrome: { userDataDir: 'C:/profiles/work', headless: false }, maskPII: false });
  assert.deepEqual(parseAgentBrowserOptions({ cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' }).chrome, { cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/abc' });
  assert.throws(() => parseAgentBrowserOptions({ engine: 'native', cdpUrl: 'http://127.0.0.1:9222' }), /--cdp-url needs the Chrome engine/);
  assert.throws(() => parseAgentBrowserOptions({ engine: 'native', headed: true }), /--headed needs the Chrome engine/);
  assert.throws(() => parseAgentBrowserOptions({ cdpUrl: 'not a url' }), /Invalid --cdp-url/);
  assert.throws(() => parseAgentBrowserOptions({ cdpUrl: 'ftp://x' }), /Invalid --cdp-url/);
  assert.throws(() => parseAgentBrowserOptions({ cdpUrl: 'http://127.0.0.1:9222', chromeProfile: 'p' }), /drop --chrome-profile/);
  assert.throws(() => parseAgentBrowserOptions({ engine: 'firefox' }), /Invalid --engine/);
});

await test('parseAgentBrowserOptions: emulation flags', () => {
  const o = parseAgentBrowserOptions({ device: 'Pixel 7', viewport: '1440x900', locale: 'hi-IN', timezone: 'Asia/Kolkata', geolocation: '28.61, 77.21', colorScheme: 'dark' });
  assert.equal(o.engine, 'auto');
  assert.deepEqual(o.emulation, {
    device: 'Pixel 7', viewport: { width: 1440, height: 900 }, locale: 'hi-IN', timezoneId: 'Asia/Kolkata',
    geolocation: { latitude: 28.61, longitude: 77.21 }, colorScheme: 'dark',
  });
  assert.deepEqual(parseAgentBrowserOptions({ geolocation: '1,2,30' }).emulation, { geolocation: { latitude: 1, longitude: 2, accuracy: 30 } });
  for (const [flags, re] of [
    [{ viewport: '1440' }, /Invalid --viewport/],
    [{ viewport: '0x900' }, /Invalid --viewport/],
    [{ timezone: 'Mars/Olympus' }, /Invalid --timezone/],
    [{ geolocation: '91,0' }, /Invalid --geolocation/],
    [{ geolocation: 'a,b' }, /Invalid --geolocation/],
    [{ geolocation: '1' }, /Invalid --geolocation/],
    [{ colorScheme: 'sepia' }, /Invalid --color-scheme/],
  ] as Array<[any, RegExp]>) assert.throws(() => parseAgentBrowserOptions(flags), re);
});

console.log(`\n${passed} passed`);
process.exit(0);
