/**
 * Phase 3: Web Bot Auth (RFC 9421 + draft-ietf-webbotauth-httpsig-protocol-01) signing, verification,
 * JWK thumbprints, key rotation and the hosted JWKS directory.
 *   npx tsx tests/test-phase3-webbotauth.ts
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KeyRing, generateSigningKey, jwkThumbprint, loadPrivateKey, signingKey } from '../src/auth/keys.js';
import {
  DIRECTORY_MEDIA_TYPE, DIRECTORY_PATH, contentDigest, createDirectoryHandler, createRequestSigner,
  fetchDirectory, signMessage, signedDirectoryResponse, verifyMessage,
} from '../src/auth/web-bot-auth.js';
import { parseDictionary, serializeDictionary } from '../src/auth/structured-fields.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}

// RFC 9421 Appendix B.1.4 test-key-ed25519 (the key the draft's Appendix E.2 vectors use)
const RFC9421_ED25519 = `-----BEGIN PRIVATE KEY-----
MC4CAQAwBQYDK2VwBCIEIJ+DYvh6SEqVTm50DFtMDoQikTmiCqirVv9mWG9qfSnF
-----END PRIVATE KEY-----`;
const key = signingKey(loadPrivateKey({ pem: RFC9421_ED25519 }));

console.log('Web Bot Auth');

await test('JWK thumbprint of the RFC 9421 key matches the draft keyid (RFC 8037 A.3)', () => {
  assert.equal(key.jwk.x, 'JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs');
  assert.equal(key.keyid, 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U');
  assert.equal(jwkThumbprint(key.jwk), key.keyid);
});

await test('RFC 7638 §3.1 RSA thumbprint example', () => {
  const n = '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw';
  assert.equal(jwkThumbprint({ kty: 'RSA', n, e: 'AQAB' }), 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs');
});

await test('draft Appendix E.2.1 vector: signature base and signature reproduce exactly', () => {
  const nonce = 'n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==';
  const sign = createRequestSigner({ keys: key, signatureAgent: 'https://signature-agent.test', label: 'sig2', now: () => 1735689600, validitySec: 4889289600 - 1735689600, nonce: () => nonce });
  const h = sign({ method: 'GET', url: 'https://example.com/foo' });
  assert.equal(h['Signature-Agent'], 'sig2="https://signature-agent.test"');
  assert.equal(h['Signature-Input'], `sig2=("@authority" "signature-agent";key="sig2");created=1735689600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=4889289600;nonce="${nonce}";tag="web-bot-auth"`);
  assert.equal(h['Signature'], 'sig2=:CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ==:');
});

await test('draft Appendix E.2.1 vector verifies; tampering is rejected', async () => {
  const headers = {
    'Signature-Agent': 'sig2="https://signature-agent.test"',
    'Signature-Input': 'sig2=("@authority" "signature-agent";key="sig2");created=1735689600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=4889289600;nonce="n9p433xm+NJ3ph3upfBIGmsuwHw387YV7Q/F+6BSpGCVjYCqQw6rznNA8PVVLySrAWsv0hQtFioQb6E1YsauiA==";tag="web-bot-auth"',
    'Signature': 'sig2=:CGokAoY/FrPpyuzTe1Fb2kLTAH9Idw6qSFd1+D77r1firsMRCxeuLu5e6O+ek3zQgDMAzjiXtLVfqE00xnABCQ==:',
  };
  const r = await verifyMessage({ method: 'GET', url: 'https://example.com/', headers }, { keys: [key.jwk], now: 1735689700 });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.agent, 'https://signature-agent.test');
  assert.equal(r.keyid, key.keyid);
  const other = await verifyMessage({ method: 'GET', url: 'https://evil.example/', headers }, { keys: [key.jwk], now: 1735689700 });
  assert.equal(other.ok, false);
  assert.equal(other.reason, 'bad signature');
  const swapped = await verifyMessage({ method: 'GET', url: 'https://example.com/', headers: { ...headers, 'Signature-Agent': 'sig2="https://attacker.test"' } }, { keys: [key.jwk], now: 1735689700 });
  assert.equal(swapped.ok, false);
});

await test('draft Appendix E.2.2 legacy sf-string Signature-Agent verifies', async () => {
  const r = await verifyMessage({ method: 'GET', url: 'https://example.com/', headers: {
    'Signature-Agent': '"https://signature-agent.test"',
    'Signature-Input': 'sig2=("@authority" "signature-agent");created=1735689600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=1735693200;nonce="e8N7S2MFd/qrd6T2R3tdfAuuANngKI7LFtKYI/vowzk4lAZYadIX6wW25MwG7DCT9RUKAJ0qVkU0mEeLElW1qg==";tag="web-bot-auth"',
    'Signature': 'sig2=:jdq0SqOwHdyHr9+r5jw3iYZH6aNGKijYp/EstF4RQTQdi5N5YYKrD+mCT1HA1nZDsi6nJKuHxUi/5Syp3rLWBA==:',
  } }, { keys: [key.jwk], now: 1735690000 });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.agent, 'https://signature-agent.test');
});

await test('draft Appendix E.2.3 signed directory response reproduces exactly', () => {
  const body = '{"keys":[{"kty":"OKP","crv":"Ed25519","kid":"poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U","x":"JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs","use":"sig"}]}';
  assert.equal(contentDigest(body), 'sha-256=:CADMT2aBdV/rqQr/NIru64ERQkCobVvllA4V0fLFDu0=:');
  const d = signedDirectoryResponse(new KeyRing([key]), 'signature-agent.test', { now: 1735689600, validitySec: 4889289600 - 1735689600 });
  assert.equal(d.body, body);
  assert.equal(d.headers['Content-Type'], DIRECTORY_MEDIA_TYPE);
  assert.equal(d.headers['Signature-Input'], 'binding=("@authority";req "content-digest");created=1735689600;expires=4889289600;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";tag="http-message-signatures-directory"');
  assert.equal(d.headers['Signature'], 'binding=:l6P8R67tm3kujAxbHWio7ll01qrEZ0dKD/WWlGhNYEmTnFZM8Wt0VQ9zqGfvo7T/UMkBxsigzChM1Gpz7gOVBg==:');
});

await test('signer: expiry, nonce, extra components, price headers covered, foreign Signature-Agent members kept', async () => {
  const k = generateSigningKey();
  const sign = createRequestSigner({ keys: k, signatureAgent: 'https://bots.example/agent', extraComponents: ['@method', '@path'] });
  const reqHeaders = { 'crawler-exact-price': 'USD 0.01', 'Signature-Agent': 'other="https://other.example"' };
  const add = sign({ method: 'POST', url: 'https://site.example:8443/a/b?x=1', headers: reqHeaders });
  const dict = parseDictionary(add['Signature-Agent']);
  assert.deepEqual([...dict.keys()], ['other', 'sig1']);
  assert.match(add['Signature-Input'], /^sig1=\("@authority" "signature-agent";key="sig1" "@method" "@path" "crawler-exact-price"\);created=\d+;keyid="[^"]+";alg="ed25519";expires=\d+;nonce="[^"]{88}";tag="web-bot-auth"$/);
  const all = { ...reqHeaders, ...add };
  const ok = await verifyMessage({ method: 'POST', url: 'https://site.example:8443/a/b?x=1', headers: all }, { keys: [k.jwk] });
  assert.equal(ok.ok, true, ok.reason);
  const repriced = await verifyMessage({ method: 'POST', url: 'https://site.example:8443/a/b?x=1', headers: { ...all, 'crawler-exact-price': 'USD 5.00' } }, { keys: [k.jwk] });
  assert.equal(repriced.ok, false);
  const later = await verifyMessage({ method: 'POST', url: 'https://site.example:8443/a/b?x=1', headers: all }, { keys: [k.jwk], now: Math.floor(Date.now() / 1000) + 3600 });
  assert.equal(later.reason, 'signature expired');
  assert.throws(() => createRequestSigner({ signatureAgent: 'http://insecure.example' }), /https/);
});

await test('key rotation: directory publishes old and new, signer uses newest valid', () => {
  const now = Math.floor(Date.now() / 1000);
  const old = generateSigningKey({ notBefore: now - 1000, expiresAt: now + 100 });
  const next = generateSigningKey({ notBefore: now - 10, expiresAt: now + 100000 });
  const future = generateSigningKey({ notBefore: now + 5000 });
  const ring = new KeyRing([old, next, future]);
  assert.equal(ring.active(now).keyid, next.keyid);
  const sign = createRequestSigner({ keys: ring });
  assert.match(sign({ method: 'GET', url: 'https://a.example/' })['Signature-Input'], new RegExp(`keyid="${next.keyid}"`));
  assert.equal(ring.published(now + 200).length, 2); // old has expired
  const doc = signedDirectoryResponse(ring, 'a.example', { now });
  assert.equal(JSON.parse(doc.body).keys.length, 3);
  assert.equal(parseDictionary(doc.headers['Signature']).size, 3); // one possession proof per published key
});

await test('directory handler over node:http, fetched and proof-checked', async () => {
  const k = generateSigningKey();
  const handler = createDirectoryHandler(new KeyRing([k]));
  const srv = createServer((req, res) => { if (!handler(req, res)) res.writeHead(404).end(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    const res = await fetch(base + DIRECTORY_PATH);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), DIRECTORY_MEDIA_TYPE);
    const doc = await res.json() as any;
    assert.equal(doc.keys[0].kid, k.keyid);
    assert.equal(doc.keys[0].d, undefined); // never the private part
    assert.equal((await fetch(base + '/other')).status, 404);
    const keys = await fetchDirectory(base);
    assert.equal(keys.length, 1);
    assert.equal(keys[0].x, k.jwk.x);
    // a forged body under the same signature is rejected
    const forged = await fetchDirectory(base, { fetchImpl: (async (u: any, init: any) => {
      const r = await fetch(u, init);
      const h = new Headers(r.headers);
      const other = generateSigningKey();
      return new Response(JSON.stringify({ keys: [other.jwk] }), { status: 200, headers: h });
    }) as typeof fetch });
    assert.equal(forged.length, 0);
  } finally { srv.close(); }
});

await test('verifier ignores signatures with another tag and rejects unknown keys', async () => {
  const k = generateSigningKey();
  const r = signMessage(k, 'x', ['@authority'], [['created', Math.floor(Date.now() / 1000)], ['keyid', k.keyid], ['tag', 'other']], { method: 'GET', url: 'https://a.example/' });
  const v = await verifyMessage({ method: 'GET', url: 'https://a.example/', headers: { 'Signature-Input': r.signatureInput, Signature: r.signature } }, { keys: [k.jwk] });
  assert.equal(v.ok, false);
  const sign = createRequestSigner({ keys: k });
  const h = sign({ method: 'GET', url: 'https://a.example/' });
  const u = await verifyMessage({ method: 'GET', url: 'https://a.example/', headers: h }, { keys: [generateSigningKey().jwk] });
  assert.equal(u.reason, 'unknown keyid');
});

await test('structured-field dictionary round-trip', () => {
  const s = 'a=("x" "y";key="k");created=1;tag="t", b=:AQID:, c, d=?0';
  assert.equal(serializeDictionary(parseDictionary(s)), s);
});

console.log(`\n${passed} passed`);
