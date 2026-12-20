/**
 * Firewall: a form post started by a page script during an "interact" action (a <select> or checkbox whose
 * change handler submits the form) is held before it leaves the browser and put through the "submit"
 * gate: denied → clear error, nothing posted; confirm → the person is asked; allowed / firewall off → posted.
 * Native always; Chrome when installed.
 *   npx tsx tests/test-submit-guard.ts
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MCPServer } from '../src/mcp/server.js';
import { findSystemChrome } from '../src/engine/chrome-engine.js';

let passed = 0;
let skipped = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}

const posts: string[] = [];
const gets: string[] = [];
const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const site = createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  if (req.method === 'POST') posts.push(u.pathname);
  else gets.push(u.pathname + u.search);
  res.setHeader('content-type', 'text/html');
  switch (u.pathname) {
    case '/select': res.end(page('Select', `<form method="post" action="/done"><select id="s" name="s" onchange="this.form.submit()"><option value="1">One</option><option value="2">Two</option></select></form>`)); return;
    case '/check': res.end(page('Check', `<form method="post" action="/done"><input type="checkbox" id="c" name="c" onchange="this.form.requestSubmit()"><label for="c">Agree</label></form>`)); return;
    case '/getform': res.end(page('Sort', `<form method="get" action="/list"><select id="sort" name="sort" onchange="this.form.submit()"><option value="a">A</option><option value="b">B</option></select></form>`)); return;
    case '/plain': res.end(page('Plain', `<form method="post" action="/done"><select id="s" name="s"><option value="1">One</option><option value="2">Two</option></select></form>`)); return;
    case '/done': res.end(page('Done', '<h1>Posted</h1>')); return;
    default: res.end(page('List', '<h1>List</h1>'));
  }
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

function server(engine: 'native' | 'chrome', submit: 'allow' | 'confirm' | 'deny' | 'off', answer?: () => boolean, extra: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const mcp = new MCPServer({}, engine, {
    firewall: submit === 'off' ? undefined : { preset: 'standard', actions: { submit }, domains: { blockPrivateNetwork: false } },
    ...(answer ? { confirm: async (req: any) => { asked.push(`${req.capability}:${req.summary}`); return answer(); } } : {}),
    ...extra,
  } as any);
  const call = async (name: string, args: any) => {
    const r = await (mcp as any).handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return { text: String(r.result?.content?.[0]?.text ?? r.error?.message ?? ''), isError: !!r.result?.isError || !!r.error };
  };
  return { mcp, call, asked };
}

const settle = () => new Promise((r) => setTimeout(r, 800));

async function suite(engine: 'native' | 'chrome') {
  console.log(`Submit guard on ${engine}`);

  await test(`${engine}: select whose onchange posts the form is blocked when "submit" is denied`, async () => {
    const { mcp, call } = server(engine, 'deny');
    try {
      assert.equal((await call('memora_browse', { url: `${BASE}/select` })).isError, false);
      posts.length = 0;
      const r = await call('memora_act', { actionId: '#s', type: 'select', value: '2' });
      await settle();
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /made the page submit a form \(POST http:\/\/127\.0\.0\.1:\d+\/done\)/);
      assert.match(r.text, /needs the "submit" permission/);
      assert.deepEqual(posts, [], 'the form post reached the server');
    } finally { await mcp.close(); }
  });

  await test(`${engine}: checkbox whose onchange calls requestSubmit() is blocked too`, async () => {
    const { mcp, call } = server(engine, 'deny');
    try {
      await call('memora_browse', { url: `${BASE}/check` });
      posts.length = 0;
      const r = await call('memora_act', { actionId: '#c', type: 'check' });
      await settle();
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /submit a form/);
      assert.deepEqual(posts, []);
    } finally { await mcp.close(); }
  });

  await test(`${engine}: under "confirm" the person is asked; declined blocks, approved posts`, async () => {
    let yes = false;
    const { mcp, call, asked } = server(engine, 'confirm', () => yes);
    try {
      await call('memora_browse', { url: `${BASE}/select` });
      posts.length = 0;
      const no = await call('memora_act', { actionId: '#s', type: 'select', value: '2' });
      await settle();
      assert.equal(no.isError, true);
      assert.match(no.text, /the user declined it/);
      assert.ok(asked.some((a) => /^submit:.*form post/.test(a)), asked.join(' | '));
      assert.deepEqual(posts, []);
      yes = true;
      await call('memora_browse', { url: `${BASE}/select` });
      const ok = await call('memora_act', { actionId: '#s', type: 'select', value: '2' });
      await settle();
      assert.equal(ok.isError, false, ok.text);
      assert.deepEqual(posts, ['/done']);
    } finally { await mcp.close(); }
  });

  await test(`${engine}: "confirm" with no confirmation channel fails closed`, async () => {
    const { mcp, call } = server(engine, 'confirm');
    try {
      await call('memora_browse', { url: `${BASE}/select` });
      posts.length = 0;
      const r = await call('memora_act', { actionId: '#s', type: 'select', value: '2' });
      await settle();
      assert.equal(r.isError, true);
      assert.match(r.text, /no confirmation channel/);
      assert.deepEqual(posts, []);
    } finally { await mcp.close(); }
  });

  await test(`${engine}: "submit" allowed, or the firewall off: the post goes through without asking`, async () => {
    for (const mode of ['allow', 'off'] as const) {
      const { mcp, call, asked } = server(engine, mode, () => false);
      try {
        await call('memora_browse', { url: `${BASE}/select` });
        posts.length = 0;
        const r = await call('memora_act', { actionId: '#s', type: 'select', value: '2' });
        await settle();
        assert.equal(r.isError, false, `${mode}: ${r.text}`);
        assert.deepEqual(posts, ['/done'], mode);
        assert.equal(asked.length, 0, mode);
      } finally { await mcp.close(); }
    }
  });

  await test(`${engine}: a GET form auto-submit and a select with no handler are plain interactions`, async () => {
    const { mcp, call } = server(engine, 'deny');
    try {
      await call('memora_browse', { url: `${BASE}/getform` });
      gets.length = 0;
      const r = await call('memora_act', { actionId: '#sort', type: 'select', value: 'b' });
      await settle();
      assert.equal(r.isError, false, r.text);
      assert.ok(gets.some((g) => g.startsWith('/list?sort=b')), gets.join(','));
      await call('memora_browse', { url: `${BASE}/plain` });
      posts.length = 0;
      assert.equal((await call('memora_act', { actionId: '#s', type: 'select', value: '2' })).isError, false);
      assert.deepEqual(posts, []);
    } finally { await mcp.close(); }
  });
}

try {
  await suite('native');
  await test('native: a blocked post is not retried in Chrome by --chrome-retry', async () => {
    if (!findSystemChrome()) { skipped++; return; }
    const { mcp, call } = server('native', 'deny', undefined, { chromeRetry: true });
    try {
      await call('memora_browse', { url: `${BASE}/select` });
      posts.length = 0;
      const r = await call('memora_act', { actionId: '#s', type: 'select', value: '2' });
      await new Promise((res) => setTimeout(res, 2000));
      assert.equal(r.isError, true);
      assert.doesNotMatch(r.text, /Chrome retry/);
      assert.deepEqual(posts, []);
    } finally { await mcp.close(); }
  });
  if (findSystemChrome()) await suite('chrome');
  else { skipped++; console.log('  - chrome: SKIP (no Chrome or Edge installed)'); }
} finally {
  site.close();
}
console.log(`\n${passed} passed${skipped ? `, ${skipped} skipped` : ''}`);
