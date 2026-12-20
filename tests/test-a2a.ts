/**
 * A2A 1.0 server: Agent Card, bearer auth, SendMessage → tool calls, one browser per contextId,
 * firewall confirmations refused, unsupported methods, and the `orbis a2a` CLI.
 *   npm run test:a2a
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { A2AServer } from '../src/a2a/server.js';
import { MCPServer } from '../src/mcp/server.js';
import { PromptFirewall } from '../src/firewall/firewall.js';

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

const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<html><head><title>Shop</title></head><body><h1>Widget ${req.url}</h1><button>Buy</button></body></html>`);
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const TOKEN = 'test-token-0123456789abcdef';
async function startA2A(opts: { firewall?: PromptFirewall; maxSessions?: number } = {}) {
  const server = new A2AServer({
    port: 0, host: '127.0.0.1', token: TOKEN, maxSessions: opts.maxSessions,
    createMcp: async (write) => new MCPServer({}, 'native', { write, ...(opts.firewall ? { firewall: opts.firewall } : {}) }),
  });
  await server.start();
  return server;
}

let seq = 0;
async function rpc(server: A2AServer, method: string, params: unknown, token: string | null = TOKEN) {
  const r = await fetch(`${server.url}/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }),
  });
  return { status: r.status, headers: r.headers, body: r.status === 200 ? await r.json() as any : await r.text() };
}
const send = (server: A2AServer, parts: unknown[], contextId?: string) =>
  rpc(server, 'SendMessage', { message: { messageId: `m${seq + 1}`, role: 'ROLE_USER', parts, ...(contextId ? { contextId } : {}) } });
const textOf = (body: any) => { assert.ok(body?.result?.message, JSON.stringify(body).slice(0, 500)); return body.result.message.parts.map((p: any) => p.text).join('\n'); };

try {
  console.log('\nA2A server');
  const server = await startA2A();

  await test('Agent Card: 1.0 fields, JSONRPC interface, bearer scheme, one skill per tool', async () => {
    const r = await fetch(`${server.url}/.well-known/agent-card.json`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('a2a-version'), '1.0');
    const card: any = await r.json();
    for (const k of ['name', 'description', 'supportedInterfaces', 'version', 'capabilities', 'defaultInputModes', 'defaultOutputModes', 'skills']) assert.ok(card[k] !== undefined, k);
    assert.deepEqual(card.supportedInterfaces, [{ url: `${server.url}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
    assert.equal(card.capabilities.streaming, false);
    assert.equal(card.securitySchemes.bearer.httpAuthSecurityScheme.scheme, 'Bearer');
    assert.deepEqual(card.securityRequirements, [{ schemes: { bearer: { list: [] } } }]);
    const browse = card.skills.find((s: any) => s.id === 'browse');
    assert.ok(browse && browse.description && Array.isArray(browse.tags) && browse.tags.length);
    assert.ok(card.skills.length >= 20, `skills ${card.skills.length}`);
  });

  await test('JSON-RPC needs the bearer token', async () => {
    assert.equal((await rpc(server, 'SendMessage', {}, null)).status, 401);
    assert.equal((await rpc(server, 'SendMessage', {}, 'wrong')).status, 401);
    assert.equal((await fetch(`${server.url}/a2a`)).status, 405);
  });

  let ctx = '';
  await test('SendMessage with a data part runs the tool; the reply is a ROLE_AGENT message with a contextId', async () => {
    const r = await send(server, [{ data: { tool: 'browse', args: { url: `${siteUrl}/one` } } }]);
    assert.equal(r.status, 200);
    const m = r.body.result.message;
    assert.equal(m.role, 'ROLE_AGENT');
    assert.ok(m.messageId && m.contextId);
    assert.match(textOf(r.body), /Widget \/one/);
    assert.equal(m.metadata['orbis.isError'], false);
    ctx = m.contextId;
  });

  await test('the same contextId is the same browser; a new context is a new browser', async () => {
    const same = await send(server, [{ text: JSON.stringify({ tool: 'snapshot' }) }], ctx);
    assert.equal(same.body.result.message.contextId, ctx);
    assert.match(textOf(same.body), /Widget \/one/);
    const other = await send(server, [{ data: { tool: 'browse', args: { url: `${siteUrl}/two` } } }]);
    assert.notEqual(other.body.result.message.contextId, ctx);
    assert.match(textOf((await send(server, [{ data: { tool: 'snapshot' } }], ctx)).body), /Widget \/one/);
  });

  await test('bad requests: no tool, unknown skill, bad args, missing message', async () => {
    const help = await send(server, [{ text: 'please open example.com' }]);
    assert.equal(help.body.result.message.metadata['orbis.isError'], true);
    assert.match(textOf(help.body), /Send a data part/);
    assert.match(textOf((await send(server, [{ data: { tool: 'teleport' } }])).body), /Unknown skill "teleport"/);
    assert.match(textOf((await send(server, [{ data: { tool: 'browse', args: [1] } }])).body), /"args" must be a JSON object/);
    assert.equal((await rpc(server, 'SendMessage', {})).body.error.code, -32602);
  });

  await test('task, streaming and unknown methods answer with the spec error codes', async () => {
    assert.equal((await rpc(server, 'GetTask', { id: 'x' })).body.error.code, -32001);
    assert.deepEqual((await rpc(server, 'ListTasks', {})).body.result, { tasks: [] });
    assert.equal((await rpc(server, 'SendStreamingMessage', {})).body.error.code, -32004);
    assert.equal((await rpc(server, 'GetExtendedAgentCard', {})).body.error.code, -32004);
    assert.equal((await rpc(server, 'message/send', {})).body.error.code, -32601);
    const bad = await fetch(`${server.url}/a2a`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{oops' });
    assert.equal(((await bad.json()) as any).error.code, -32700);
  });
  await server.stop();

  await test('firewall "confirm" actions are refused over A2A (nobody to ask)', async () => {
    const fw = await startA2A({ firewall: new PromptFirewall({ preset: 'standard' }) });
    try {
      const open = await send(fw, [{ data: { tool: 'browse', args: { url: `${siteUrl}/fw` } } }]);
      const c = open.body.result.message.contextId;
      const r = await send(fw, [{ data: { tool: 'eval', args: { code: '1+1' } } }], c);
      assert.equal(r.body.result.message.metadata['orbis.isError'], true);
      assert.match(textOf(r.body), /no confirmation channel/);
    } finally {
      await fw.stop();
    }
  });

  await test('maxSessions: the least recently used context is closed', async () => {
    const small = await startA2A({ maxSessions: 1 });
    try {
      const a = (await send(small, [{ data: { tool: 'browse', args: { url: `${siteUrl}/a` } } }])).body.result.message.contextId;
      await send(small, [{ data: { tool: 'browse', args: { url: `${siteUrl}/b` } } }]);
      assert.doesNotMatch(textOf((await send(small, [{ data: { tool: 'snapshot' } }], a)).body), /Widget \/a/);
    } finally {
      await small.stop();
    }
  });

  await test('concurrent first messages of a context share one session; a session that failed to start is retried', async () => {
    let built = 0;
    let failNext = false;
    const s = new A2AServer({
      port: 0, host: '127.0.0.1', token: TOKEN, maxSessions: 1,
      createMcp: async (write) => {
        built++;
        if (failNext) { failNext = false; throw new Error('engine did not start'); }
        // A slow close (as a real browser has) widens the window the eviction awaits
        const m = new MCPServer({}, 'native', { write });
        const close = m.close.bind(m);
        m.close = async () => { await new Promise((r) => setTimeout(r, 400)); return close(); };
        return m;
      },
    });
    await s.start();
    try {
      await send(s, [{ data: { tool: 'browse', args: { url: `${siteUrl}/y` } } }], 'y');
      const before = built;
      const [r1, r2] = await Promise.all([
        send(s, [{ data: { tool: 'browse', args: { url: `${siteUrl}/x` } } }], 'x'),
        send(s, [{ data: { tool: 'snapshot' } }], 'x'),
      ]);
      textOf(r1.body);
      textOf(r2.body);
      assert.equal(built - before, 1, 'both messages use one new session (the at-capacity eviction must not let a second one in)');
      assert.equal((s as any).sessions.size, 1);
      failNext = true;
      const bad = await send(s, [{ data: { tool: 'snapshot' } }], 'z');
      assert.equal(bad.body.error?.code, -32603, JSON.stringify(bad.body));
      assert.match(bad.body.error.message, /engine did not start/);
      assert.match(textOf((await send(s, [{ data: { tool: 'browse', args: { url: `${siteUrl}/z` } } }], 'z')).body), /Widget \/z/);
    } finally {
      await s.stop();
    }
  });

  await test('orbis a2a CLI: serves the card; refuses a public address without ORBIS_A2A_TOKEN', async () => {
    const cli = path.resolve('src/cli/index.ts');
    const env = { ...process.env };
    delete env.ORBIS_A2A_TOKEN;
    const refused = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const c = spawn(process.execPath, ['--import', 'tsx', cli, 'a2a', '--host', '0.0.0.0', '--port', '0'], { env });
      let err = '';
      c.stderr.on('data', (d) => { err += d; });
      c.on('close', (code) => resolve({ code, err }));
    });
    assert.notEqual(refused.code, 0);
    assert.match(refused.err, /Set ORBIS_A2A_TOKEN/);

    const child = spawn(process.execPath, ['--import', 'tsx', cli, 'a2a', '--port', '0'], { env });
    try {
      let err = '';
      const url = await new Promise<string>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`no URL in time: ${err}`)), 60_000);
        child.stderr.on('data', (d) => {
          err += d;
          const m = err.match(/Agent Card: (\S+)/);
          if (m) { clearTimeout(t); resolve(m[1]); }
        });
      });
      assert.match(err, /Generated bearer token/);
      const card: any = await (await fetch(url)).json();
      assert.equal(card.name, 'Orbis browser');
      const token = err.match(/Generated bearer token[^:]*: ([0-9a-f]+)/)![1];
      const r = await fetch(card.supportedInterfaces[0].url, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'x', role: 'ROLE_USER', parts: [{ data: { tool: 'browse', args: { url: `${siteUrl}/cli` } } }] } } }),
      });
      assert.match(((await r.json()) as any).result.message.parts[0].text, /Widget \/cli/);
    } finally {
      child.kill();
    }
  });
} finally {
  site.close();
}

console.log(`\n${passed} passed\n`);
process.exit(0);
