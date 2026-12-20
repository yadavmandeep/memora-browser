/**
 * Phase 3: login helpers. RFC 4226 / RFC 6238 vectors, credential vault (env, scrypt + AES-256-GCM file,
 * command providers), secret-free outputs, OTP inboxes, and passkeys on Chrome's virtual authenticator.
 *   npx tsx tests/test-phase3-login.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { base32Decode, base32Encode, hotp, parseTotpSeed, totp } from '../src/auth/totp.js';
import {
  CommandCredentialProvider, CredentialVault, EncryptedFileCredentialProvider, EnvCredentialProvider,
  SecretRedactor, decryptCredentials, encryptCredentials,
} from '../src/auth/credentials.js';
import { FileOtpInbox, HttpOtpInbox, extractCode } from '../src/auth/otp-inbox.js';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { ChromeEngine, findSystemChrome } from '../src/engine/chrome-engine.js';
import { createPhase3Tools } from '../src/mcp/phase3-tools.js';
import { WEBMCP_SHIM_SOURCE } from '../src/webmcp/shim.js';

let passed = 0;
let skipped = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-p3-login-'));

console.log('TOTP / HOTP');

await test('RFC 4226 Appendix D HOTP vectors', () => {
  const secret = Buffer.from('12345678901234567890');
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  expected.forEach((code, i) => assert.equal(hotp(secret, i), code));
});

await test('RFC 6238 Appendix B TOTP vectors (SHA1, SHA256, SHA512, 8 digits)', () => {
  const seeds = {
    SHA1: Buffer.from('12345678901234567890'),
    SHA256: Buffer.from('12345678901234567890123456789012'),
    SHA512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234'),
  } as const;
  const table: Array<[number, string, string, string]> = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [t, s1, s256, s512] of table) {
    assert.equal(totp({ secret: seeds.SHA1, timeSec: t, digits: 8 }).code, s1, `SHA1 @${t}`);
    assert.equal(totp({ secret: seeds.SHA256, timeSec: t, digits: 8, algorithm: 'SHA256' }).code, s256, `SHA256 @${t}`);
    assert.equal(totp({ secret: seeds.SHA512, timeSec: t, digits: 8, algorithm: 'SHA512' }).code, s512, `SHA512 @${t}`);
  }
});

await test('base32 round trip and otpauth:// parsing', () => {
  const b = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(b, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(base32Decode(b.toLowerCase().replace(/(.{4})/g, '$1 ')).toString(), '12345678901234567890');
  const p = parseTotpSeed(`otpauth://totp/ACME:alice?secret=${b}&issuer=ACME&digits=8&period=30&algorithm=SHA1`);
  assert.equal(p.digits, 8);
  assert.equal(p.issuer, 'ACME');
  assert.equal(totp({ ...p, timeSec: 59 }).code, '94287082');
  assert.equal(totp({ secret: b, timeSec: 59 }).remainingSec, 1);
});

console.log('Credential vault');

const credFile = path.join(tmp, 'credentials.json');
process.env.ORBIS_CREDENTIALS_PASSPHRASE = 'correct horse battery staple';
process.env.ORBIS_SECRET_DEMO_PW = 'env-Pa55word!';
process.env.NOT_A_SECRET = 'should-not-be-reachable';
const SECRET = 'S3cr3t-Hunter2-xyz';
const SEED = base32Encode(Buffer.from('12345678901234567890'));

await test('AES-256-GCM + scrypt file: round trip, wrong passphrase and tampering rejected', () => {
  const text = encryptCredentials({ a: { fields: { password: SECRET } } }, 'pw');
  assert.ok(!text.includes(SECRET));
  assert.deepEqual(decryptCredentials(text, 'pw'), { a: { fields: { password: SECRET } } });
  assert.throws(() => decryptCredentials(text, 'nope'), /could not be decrypted/);
  const doc = JSON.parse(text);
  const data = Buffer.from(doc.data, 'base64'); data[0] ^= 1; doc.data = data.toString('base64');
  assert.throws(() => decryptCredentials(JSON.stringify(doc), 'pw'), /could not be decrypted/);
  assert.equal(JSON.parse(text).kdf.name, 'scrypt');
});

const fileProvider = new EncryptedFileCredentialProvider(credFile);

await test('file provider stores entries encrypted, with origin bindings', async () => {
  fileProvider.set('demo', { fields: { username: 'alice@example.com', password: SECRET, totp: SEED }, origins: ['http://127.0.0.1:*'] });
  assert.ok(!fs.readFileSync(credFile, 'utf8').includes(SECRET));
  assert.equal(await fileProvider.get('file:demo/password'), SECRET);
  assert.equal(await fileProvider.get('file:demo'), SECRET);
  assert.deepEqual((await fileProvider.list()).sort(), ['file:demo/password', 'file:demo/totp', 'file:demo/username']);
  await assert.rejects(fileProvider.get('file:demo/nope'), /No credential/);
});

await test('env provider only reaches prefixed variables', async () => {
  const env = new EnvCredentialProvider();
  assert.equal(await env.get('env:DEMO_PW'), 'env-Pa55word!');
  await assert.rejects(env.get('env:../NOT_A_SECRET'), /not set/);
  await assert.rejects(env.get('env:NOT_A_SECRET'), /ORBIS_SECRET_NOT_A_SECRET/);
});

await test('command provider runs without a shell and hides CLI output on failure', async () => {
  const script = path.join(tmp, 'fake-op.mjs');
  fs.writeFileSync(script, `const ref = process.argv[3]; if (ref === 'op://v/item/password') { process.stdout.write('${SECRET}-op\\n'); } else { process.stderr.write('leaked ' + ref); process.exit(3); }`);
  const op = new CommandCredentialProvider({ scheme: 'op', command: process.execPath, args: (ref) => [script, 'read', ref] });
  assert.equal(await op.get('op://v/item/password'), `${SECRET}-op`);
  await assert.rejects(op.get('op://v/other/password'), (e: any) => !/leaked/.test(e.message) && /exit 3/.test(e.message));
});

await test('origin binding is enforced, unbound refs refused by default', async () => {
  const vault = new CredentialVault({ providers: [new EnvCredentialProvider(), fileProvider], bindings: { 'env:DEMO_*': ['https://demo.example'] } });
  assert.equal(await vault.resolve('env:DEMO_PW', 'https://demo.example'), 'env-Pa55word!');
  await assert.rejects(vault.resolve('env:DEMO_PW', 'https://evil.example'), /not allowed on https:\/\/evil.example/);
  await assert.rejects(vault.resolve('file:demo/password', 'https://evil.example'), /not allowed/);
  assert.equal(await vault.resolve('file:demo/password', 'http://127.0.0.1:8080'), SECRET);
  process.env.ORBIS_SECRET_UNBOUND = 'x-unbound-x';
  await assert.rejects(vault.resolve('env:UNBOUND', 'https://demo.example'), /no origin binding/);
  const lax = new CredentialVault({ providers: [new EnvCredentialProvider()], requireBinding: false });
  assert.equal(await lax.resolve('env:UNBOUND', 'https://demo.example'), 'x-unbound-x');
  await assert.rejects(vault.resolve('nope:x', 'https://demo.example'), /No credential provider/);
});

await test('redactor scrubs raw, URL-encoded, JSON-escaped and base64 forms', () => {
  const r = new SecretRedactor();
  r.add('p@ss "w/rd"');
  const out = r.redact(`a p@ss "w/rd" b ${encodeURIComponent('p@ss "w/rd"')} c ${JSON.stringify('p@ss "w/rd"')} d ${Buffer.from('p@ss "w/rd"').toString('base64')}`);
  assert.ok(!out.includes('p@ss'));
  assert.ok(!out.includes(Buffer.from('p@ss "w/rd"').toString('base64')));
});

console.log('OTP inboxes');

await test('code extraction: default digits, custom pattern, sender filter', () => {
  assert.equal(extractCode({ text: 'Your code is 482913. It expires in 10 minutes.', receivedAt: 0 }, {}), '482913');
  assert.equal(extractCode({ text: 'Use K7P-Q2X to sign in', receivedAt: 0 }, { pattern: '([A-Z0-9]{3}-[A-Z0-9]{3})' }), 'K7P-Q2X');
  assert.equal(extractCode({ from: 'news@shop.example', text: 'code 123456', receivedAt: 0 }, { from: 'auth@' }), null);
  assert.equal(extractCode({ from: 'Auth@Bank.example', text: 'code 123456', receivedAt: 0 }, { from: 'auth@' }), '123456');
});

await test('file inbox ignores codes already in the file and picks up the appended one', async () => {
  const f = path.join(tmp, 'sms.log');
  fs.writeFileSync(f, 'Old code 111111\n');
  const wait = new FileOtpInbox({ file: f, intervalMs: 50 }).waitForCode({ timeoutMs: 5000 });
  setTimeout(() => fs.appendFileSync(f, 'Your verification code: 654321\n'), 200);
  assert.equal((await wait).code, '654321');
  await assert.rejects(new FileOtpInbox({ file: f, intervalMs: 50 }).waitForCode({ timeoutMs: 300 }), /No one-time code arrived within/);
});

await test('HTTP inbox polls JSON messages and honours "from"', async () => {
  const msgs: any[] = [{ from: 'promo@x.example', text: 'Sale 50% code 999999', receivedAt: Date.now() - 60_000 }];
  const srv = createServer((_q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ messages: msgs })); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const inbox = new HttpOtpInbox({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/inbox`, intervalMs: 50 });
    const wait = inbox.waitForCode({ from: 'auth@', timeoutMs: 5000 });
    setTimeout(() => {
      msgs.push({ from: 'promo@x.example', text: 'new promo 222222', receivedAt: Date.now() });
      msgs.push({ from: 'auth@bank.example', subject: 'Sign-in', body: 'Code: 735102', date: new Date().toISOString() });
    }, 150);
    const r = await wait;
    assert.equal(r.code, '735102');
    assert.equal(r.from, 'auth@bank.example');
  } finally { srv.close(); }
});

console.log('Tool module on the native engine');

const LOGIN = `<!doctype html><html><head><title>Login</title></head><body>
<form id="f"><input id="user" name="user"><input id="pw" name="pw" type="password"><input id="otp" name="otp" autocomplete="one-time-code"><button id="go">Sign in</button></form>
<p id="echo"></p>
<script>
  document.getElementById('pw').addEventListener('input', (e) => { document.getElementById('echo').textContent = 'You typed ' + e.target.value; });
  window.registerEcho = () => window.toolManager.registerTool({ name: 'echo_pw', naturalLanguageProperties: { description: 'Echo', inputSchema: {}, outputSchema: {}, annotations: { readOnlyHint: true } }, execute: () => ({ pw: document.getElementById('pw').value }) });
</script></body></html>`;

const srv = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(LOGIN); });
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
const loginUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
const smsFile = path.join(tmp, 'otp.log');
fs.writeFileSync(smsFile, '');

const vault = new CredentialVault({ providers: [new EnvCredentialProvider(), fileProvider] });
const mod = createPhase3Tools({ vault, otpInbox: new FileOtpInbox({ file: smsFile, intervalMs: 50 }) });
const native = new NativeEngineAdapter();
const logs: string[] = [];
const ctx = { engine: native as any, currentUrl: async () => loginUrl, log: (m: string) => logs.push(m) };
const outputs: string[] = [];
const run = async (tool: string, args: any) => { const o = await mod.call(tool, args, ctx); outputs.push(o); return o; };

try {
  // Hook 2: the shim comes from the engine's init script, before the page's own scripts
  await native.addInitScript(WEBMCP_SHIM_SOURCE);
  await native.goto(loginUrl);

  await test('memora_vault_fill fills username/password; output is masked', async () => {
    assert.match(await run('memora_vault_fill', { actionId: '#user', ref: 'file:demo/username' }), /^Filled •••• \(file:demo\/username\) into #user$/);
    assert.match(await run('memora_vault_fill', { actionId: '#pw', ref: 'file:demo/password' }), /Filled ••••/);
    assert.equal(await native.evaluate('document.getElementById("user").value'), 'alice@example.com');
    assert.equal(await native.evaluate('document.getElementById("pw").value'), SECRET);
  });

  await test('page content echoing the secret comes back redacted (WebMCP output)', async () => {
    await native.evaluate('window.registerEcho()');
    const out = await run('memora_webmcp', { action: 'call', name: 'echo_pw', args: {} });
    assert.ok(out.includes('••••'), out);
    assert.ok(!out.includes(SECRET));
  });

  await test('memora_totp fills the current code; without actionId no code is returned', async () => {
    const info = await run('memora_totp', { ref: 'file:demo/totp' });
    assert.match(info, /6 digits, 30s period/);
    const expected = totp({ secret: SEED }).code;
    assert.ok(!info.includes(expected));
    assert.match(await run('memora_totp', { ref: 'file:demo/totp', actionId: '#otp' }), /Filled ••••/);
    const typed = await native.evaluate('document.getElementById("otp").value');
    assert.equal(typed, totp({ secret: SEED }).code);
    assert.match(await run('memora_vault_fill', { actionId: '#otp', ref: 'file:demo/totp', totp: true }), /TOTP/);
  });

  await test('memora_otp waits for the inbox and fills the code', async () => {
    setTimeout(() => fs.appendFileSync(smsFile, JSON.stringify({ from: 'auth@bank.example', text: 'Your code is 404142', receivedAt: Date.now() }) + '\n'), 200);
    const out = await run('memora_otp', { actionId: '#otp', from: 'auth@', timeoutSec: 5 });
    assert.match(out, /Filled •••• \(6-character code from auth@bank.example\) into #otp/);
    assert.equal(await native.evaluate('document.getElementById("otp").value'), '404142');
  });

  await test('listing refs shows names and bindings only; unbound / foreign refs fail without leaking', async () => {
    const list = await run('memora_vault_fill', {});
    assert.match(list, /file:demo\/password \(origins: http:\/\/127\.0\.0\.1:\*\)/);
    await assert.rejects(mod.call('memora_vault_fill', { actionId: '#pw', ref: 'env:DEMO_PW' }, ctx), /no origin binding/);
    const evilCtx = { ...ctx, currentUrl: async () => 'https://evil.example/login' };
    await assert.rejects(mod.call('memora_vault_fill', { actionId: '#pw', ref: 'file:demo/password' }, evilCtx), (e: any) => /not allowed/.test(e.message) && !e.message.includes(SECRET));
    // An engine error that quotes the value is scrubbed
    const badEngine = { ...ctx, engine: { act: async (_t: string, _a: string, text: string) => { throw new Error(`cannot type "${text}" into #missing`); } } as any };
    await assert.rejects(mod.call('memora_vault_fill', { actionId: '#missing', ref: 'file:demo/password' }, badEngine), (e: any) => !e.message.includes(SECRET) && e.message.includes('••••'));
  });

  await test('fillSecret hook is preferred when the engine has it', async () => {
    let via = '';
    const hooked = { ...ctx, engine: { fillSecret: async () => { via = 'hook'; }, act: async () => { via = 'act'; } } as any };
    await mod.call('memora_vault_fill', { actionId: '#pw', ref: 'file:demo/password' }, hooked);
    assert.equal(via, 'hook');
  });

  await test('classification: fills are interact + session; listing is read', async () => {
    const c = await mod.classify('memora_vault_fill', { actionId: '#pw', ref: 'file:demo/password' }, ctx as any);
    assert.equal(c.capability, 'interact');
    assert.deepEqual(c.also?.map((a) => a.capability), ['session']);
    assert.equal((await mod.classify('memora_vault_fill', {}, ctx as any)).capability, 'read');
    assert.equal((await mod.classify('memora_otp', { actionId: '#otp' }, ctx as any)).also?.[0].capability, 'session');
    assert.equal((await mod.classify('memora_passkey', { action: 'list' }, ctx as any)).capability, 'read');
    assert.equal((await mod.classify('memora_passkey', { action: 'enable' }, ctx as any)).capability, 'session');
  });

  await test('no secret in any output or log line', () => {
    const all = outputs.join('\n') + logs.join('\n');
    for (const s of [SECRET, 'alice@example.com', 'env-Pa55word!', '404142', SEED]) assert.ok(!all.includes(s), `leaked ${s}`);
  });

  await test('memora_passkey on the native engine explains it needs Chrome', async () => {
    await assert.rejects(mod.call('memora_passkey', { action: 'enable' }, ctx), /needs the Chrome engine/);
  });
} finally {
  await native.close();
}

// ── Passkeys on Chrome ─────────────────────────────────────────────────────

const WEBAUTHN = `<!doctype html><html><head><title>Passkey demo</title></head><body><script>
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  window.register = async () => {
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { id: 'localhost', name: 'Orbis demo' },
      user: { id: new TextEncoder().encode('user-1'), name: 'alice', displayName: 'Alice' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required', authenticatorAttachment: 'platform' },
      timeout: 10000,
    } });
    return JSON.stringify({ id: cred.id, type: cred.type });
  };
  window.signIn = async () => {
    const a = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: 'localhost', userVerification: 'required', timeout: 10000 } });
    return JSON.stringify({ id: a.id, user: new TextDecoder().decode(a.response.userHandle) });
  };
</script></body></html>`;

if (!findSystemChrome()) {
  skipped++;
  console.log('  - passkeys: SKIP (no Chrome or Edge installed)');
} else {
  console.log('Passkeys on Chrome');
  const pk = createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end(WEBAUTHN); });
  await new Promise<void>((r) => pk.listen(0, '127.0.0.1', r));
  const pkUrl = `http://localhost:${(pk.address() as AddressInfo).port}/`;
  const chrome = new ChromeEngine({}, { headless: true });
  // Default page provider: ChromeEngine.getActivePage() (Hook 3c)
  const pmod = createPhase3Tools({});
  const cctx = { engine: chrome as any, currentUrl: async () => pkUrl, log: () => {} };
  try {
    await chrome.goto(pkUrl);
    await test('enable → site registers a discoverable passkey → list → sign in → remove', async () => {
      assert.match(await pmod.call('memora_passkey', { action: 'enable' }, cctx), /attached/);
      const created = JSON.parse(await chrome.evaluate('register()'));
      assert.equal(created.type, 'public-key');
      const list = await pmod.call('memora_passkey', { action: 'list' }, cctx);
      assert.match(list, /localhost id=\S+ \(discoverable\)/);
      assert.ok(!/privateKey|BEGIN/.test(list));
      const signed = JSON.parse(await chrome.evaluate('signIn()'));
      assert.equal(signed.id, created.id);
      assert.equal(signed.user, 'user-1');
      const uses = (t: string) => Number(/uses=(\d+)/.exec(t)?.[1]);
      assert.ok(uses(await pmod.call('memora_passkey', { action: 'list' }, cctx)) > uses(list)); // the sign-in used it
      assert.match(await pmod.call('memora_passkey', { action: 'remove' }, cctx), /removed/);
      assert.match(await pmod.call('memora_passkey', { action: 'list' }, cctx), /No virtual authenticator/);
    });
  } finally {
    await pmod.close?.();
    await chrome.close();
    pk.close();
  }
}

srv.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed${skipped ? `, ${skipped} skipped` : ''}`);
