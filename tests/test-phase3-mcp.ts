/**
 * Phase 3 module registered in the real MCP server (native engine, firewall "standard" preset):
 * tools listed, firewall gates applied per classification, outputs masked.
 *   npx tsx tests/test-phase3-mcp.ts
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MCPServer } from '../src/mcp/server.js';
import { createPhase3Tools } from '../src/mcp/phase3-tools.js';
import { CredentialVault, EnvCredentialProvider } from '../src/auth/credentials.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}

const PAGE = `<!doctype html><html><head><title>P3</title></head><body><input id="pw" type="password"><script>
// Feature-detected once at load: only works when the server's init script put the shim in first
if ('toolManager' in window) {
  window.toolManager.registerTool({ name: 'read_it', naturalLanguageProperties: { description: 'r', inputSchema: {}, outputSchema: {}, annotations: { readOnlyHint: true } }, execute: () => ({ ok: 1 }) });
  window.toolManager.registerTool({ name: 'change_it', naturalLanguageProperties: { description: 'c', inputSchema: {}, outputSchema: {} }, execute: () => ({ changed: true }) });
}
</script></body></html>`;
const site = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(PAGE); });
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
const origin = new URL(url).origin;

process.env.ORBIS_SECRET_P3_PW = 'mcp-Secret-998877';
const asked: string[] = [];
let answer = true;
const mcp = new MCPServer({}, 'native', {
  firewall: { preset: 'standard', domains: { blockPrivateNetwork: false } },
  confirm: async (req: any) => { asked.push(`${req.capability}:${req.summary}`); return answer; },
  toolModules: [createPhase3Tools({ vault: new CredentialVault({ providers: [new EnvCredentialProvider()], bindings: { 'env:P3_*': [origin] } }) })],
} as any);
const call = async (name: string, args: any) => {
  const r = await (mcp as any).handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: String(r.result?.content?.[0]?.text ?? r.error?.message ?? ''), isError: !!r.result?.isError || !!r.error };
};

try {
  await test('tools/list includes the Phase 3 tools', async () => {
    const r = await (mcp as any).handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = r.result.tools.map((t: any) => t.name);
    for (const n of ['memora_webmcp', 'memora_vault_fill', 'memora_totp', 'memora_otp', 'memora_passkey', 'memora_live', 'memora_record_video', 'memora_pay']) assert.ok(names.includes(n), n);
  });

  await test('WebMCP list runs without confirmation; a state-changing call is confirmed', async () => {
    assert.equal((await call('memora_browse', { url })).isError, false);
    asked.length = 0;
    const list = await call('memora_webmcp', { action: 'list' });
    assert.match(list.text, /read_it/);
    assert.equal(asked.length, 0);
    await call('memora_webmcp', { action: 'call', name: 'read_it', args: {} });
    assert.equal(asked.length, 0);
    const changed = await call('memora_webmcp', { action: 'call', name: 'change_it', args: {} });
    assert.match(changed.text, /"changed": true/);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /^submit:/);
    answer = false;
    const blocked = await call('memora_webmcp', { action: 'call', name: 'change_it', args: {} });
    assert.equal(blocked.isError, true);
    answer = true;
  });

  await test('vault fill asks for the credential use and never shows the value', async () => {
    asked.length = 0;
    const r = await call('memora_vault_fill', { actionId: '#pw', ref: 'env:P3_PW' });
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Filled ••••/);
    assert.ok(!r.text.includes('mcp-Secret-998877'));
    assert.ok(asked.some((a) => a.startsWith('session:')));
    assert.equal(await (mcp as any).engine.evaluate('document.getElementById("pw").value'), 'mcp-Secret-998877');
  });
} finally {
  await (mcp as any).close?.().catch(() => {});
  await (mcp as any).engine?.close?.().catch(() => {});
  site.close();
}
console.log(`\n${passed} passed`);
