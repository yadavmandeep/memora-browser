/**
 * Phase 3: x402 (v2 header + v1 body) and Cloudflare pay-per-crawl parsing, payment policy and daily
 * limits, human approval, fake signer, Web Bot Auth coverage of price headers, AP2 mandates and the
 * memora_pay firewall classification.
 *   npx tsx tests/test-phase3-payments.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decimalToMicros, parsePaymentRequired, parseSettlement } from '../src/payments/x402.js';
import { PaymentLedger, evaluatePolicy, type PaymentPolicy } from '../src/payments/policy.js';
import { FakePaymentSigner } from '../src/payments/signer.js';
import { PaymentService } from '../src/payments/pay.js';
import { TestMandateSigner, buildIntentMandate, buildOpenPaymentMandate, checkIntentMandate, checkOpenPaymentMandate, verifyMandateJws } from '../src/payments/ap2.js';
import { createRequestSigner, verifyMessage } from '../src/auth/web-bot-auth.js';
import { generateSigningKey } from '../src/auth/keys.js';
import { createPhase3Tools } from '../src/mcp/phase3-tools.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); } catch (e) { console.error(`  ✗ ${name}`); throw e; }
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-p3-pay-'));
process.env.ORBIS_OUTPUT_DIR = root;

// The example PAYMENT-REQUIRED header from the x402 v2 HTTP transport spec (specs/transports-v2/http.md)
const SPEC_V2_HEADER = 'eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQQVlNRU5ULVNJR05BVFVSRSBoZWFkZXIgaXMgcmVxdWlyZWQiLCJyZXNvdXJjZSI6eyJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLmNvbS9wcmVtaXVtLWRhdGEiLCJkZXNjcmlwdGlvbiI6IkFjY2VzcyB0byBwcmVtaXVtIG1hcmtldCBkYXRhIiwibWltZVR5cGUiOiJhcHBsaWNhdGlvbi9qc29uIn0sImFjY2VwdHMiOlt7InNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzMiIsImFtb3VudCI6IjEwMDAwIiwiYXNzZXQiOiIweDAzNkNiRDUzODQyYzU0MjY2MzRlNzkyOTU0MWVDMjMxOGYzZENGN2UiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsIm1heFRpbWVvdXRTZWNvbmRzIjo2MCwiZXh0cmEiOnsibmFtZSI6IlVTREMiLCJ2ZXJzaW9uIjoiMiJ9fV19';
const USDC_UNIT = 'eip155:84532/0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const PAYEE = '0x209693Bc6afc0C5328bA36FaF03C514EF312287C';

console.log('Parsing');

await test('x402 v2 spec example header → structured PaymentRequired', () => {
  const pr = parsePaymentRequired({ url: 'https://api.example.com/premium-data', status: 402, headers: { 'PAYMENT-REQUIRED': SPEC_V2_HEADER } })!;
  assert.equal(pr.x402!.x402Version, 2);
  assert.equal(pr.x402!.resource!.description, 'Access to premium market data');
  assert.equal(pr.options.length, 1);
  const o = pr.options[0];
  assert.equal(o.protocol, 'x402');
  assert.equal(o.unit, USDC_UNIT);
  assert.equal(o.atomic, 10000n);
  assert.equal(o.payee, PAYEE);
  assert.match(o.display, /10000 atomic units of USDC on eip155:84532/);
});

await test('x402 v1 body (maxAmountRequired) and non-402 responses', () => {
  const body = JSON.stringify({ x402Version: 1, error: 'X-PAYMENT header is required', accepts: [{ scheme: 'exact', network: 'base-sepolia', maxAmountRequired: '10000', resource: 'https://api.example.com/premium-data', description: 'd', payTo: PAYEE, maxTimeoutSeconds: 60, asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }] });
  const pr = parsePaymentRequired({ url: 'https://api.example.com/premium-data', status: 402, headers: {}, body })!;
  assert.equal(pr.x402!.x402Version, 1);
  assert.equal(pr.options[0].atomic, 10000n);
  assert.equal(pr.options[0].unit, 'base-sepolia/0x036cbd53842c5426634e7929541ec2318f3dcf7e');
  assert.equal(parsePaymentRequired({ url: 'https://a/', status: 200, headers: { 'PAYMENT-REQUIRED': SPEC_V2_HEADER } }), null);
  assert.deepEqual(parsePaymentRequired({ url: 'https://a/', status: 402, headers: {}, body: 'pay up' })!.options, []);
});

await test('Cloudflare pay-per-crawl headers, errors and settlement', () => {
  const pr = parsePaymentRequired({ url: 'https://news.example/a', status: 402, headers: { 'crawler-price': 'USD 0.01' } })!;
  assert.deepEqual(pr.crawler, { currency: 'USD', amount: '0.01' });
  assert.equal(pr.options[0].protocol, 'pay-per-crawl');
  assert.equal(pr.options[0].atomic, 10000n);
  assert.equal(pr.options[0].payee, 'news.example');
  assert.equal(parsePaymentRequired({ url: 'https://n/', status: 402, headers: { 'crawler-error': 'InvalidCrawlerMaxPrice', 'crawler-price': 'USD 0.05' } })!.crawlerError, 'InvalidCrawlerMaxPrice');
  assert.deepEqual(parseSettlement({ url: 'https://n/', status: 200, headers: { 'crawler-charged': 'USD 0.01' } }), { protocol: 'pay-per-crawl', success: true, charged: { currency: 'USD', amount: '0.01' } });
  const v2 = Buffer.from(JSON.stringify({ success: true, transaction: '0xabc', network: 'eip155:84532', payer: '0x1' })).toString('base64');
  assert.equal(parseSettlement({ url: 'https://n/', status: 200, headers: { 'PAYMENT-RESPONSE': v2 } })!.transaction, '0xabc');
  assert.equal(decimalToMicros('0.001'), 1000n);
  assert.throws(() => decimalToMicros('0.0000001'));
});

console.log('Policy');

const base = (): PaymentPolicy => ({
  enabled: true,
  limits: { [USDC_UNIT]: { perRequest: '20000', perDay: '25000' }, USD: { perRequest: '0.02', perDay: '0.03' } },
  allowedNetworks: ['eip155:*'],
});
const v2pr = parsePaymentRequired({ url: 'https://api.example.com/premium-data', status: 402, headers: { 'PAYMENT-REQUIRED': SPEC_V2_HEADER } })!;

await test('disabled / missing policy refuses everything', () => {
  assert.equal(evaluatePolicy(undefined, v2pr, new PaymentLedger()).allowed, false);
  assert.match(evaluatePolicy({ ...base(), enabled: false }, v2pr, new PaymentLedger()).verdicts[0].reasons[0], /not enabled/);
});

await test('per-request, per-day, payee, network and scheme rules', () => {
  const ledger = new PaymentLedger();
  assert.equal(evaluatePolicy(base(), v2pr, ledger).chosen?.index, 0);
  assert.match(evaluatePolicy({ ...base(), limits: { [USDC_UNIT]: { perRequest: '9999' } } }, v2pr, ledger).verdicts[0].reasons.join(), /per-request/);
  assert.match(evaluatePolicy({ ...base(), limits: {} }, v2pr, ledger).verdicts[0].reasons.join(), /no limit configured/);
  assert.match(evaluatePolicy({ ...base(), allowedPayees: ['0xdead*'] }, v2pr, ledger).verdicts[0].reasons.join(), /payee/);
  assert.equal(evaluatePolicy({ ...base(), allowedPayees: ['0x209693bc*'] }, v2pr, ledger).allowed, true);
  assert.match(evaluatePolicy({ ...base(), allowedNetworks: ['solana:*'] }, v2pr, ledger).verdicts[0].reasons.join(), /network/);
  assert.match(evaluatePolicy({ ...base(), allowedSchemes: ['upto'] }, v2pr, ledger).verdicts[0].reasons.join(), /scheme/);
  ledger.record({ at: Date.now(), url: 'x', protocol: 'x402', unit: USDC_UNIT, atomic: '20000', payee: PAYEE, test: true });
  assert.match(evaluatePolicy(base(), v2pr, ledger).verdicts[0].reasons.join(), /today's limit/);
});

console.log('Pay flow against local servers');

// A local site: x402 v2 on /premium, pay per crawl on /article (requires a valid Web Bot Auth signature
// covering crawler-exact-price), free content on /free
const wbaKey = generateSigningKey();
const signer = createRequestSigner({ keys: wbaKey, signatureAgent: 'https://agent.test/.well-known/http-message-signatures-directory' });
const seen: Array<{ path: string; headers: IncomingMessage['headers'] }> = [];
const site = createServer(async (req, res) => {
  seen.push({ path: req.url!, headers: req.headers });
  const port = (site.address() as AddressInfo).port;
  if (req.url === '/premium') {
    const pay = req.headers['payment-signature'];
    if (!pay) {
      const pr = { x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', resource: { url: `http://127.0.0.1:${port}/premium`, description: 'Premium data' }, accepts: [JSON.parse(Buffer.from(SPEC_V2_HEADER, 'base64').toString()).accepts[0]] };
      res.writeHead(402, { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(pr)).toString('base64'), 'Content-Type': 'application/json' }).end('{}');
      return;
    }
    const payload = JSON.parse(Buffer.from(String(pay), 'base64').toString());
    assert.equal(payload.x402Version, 2);
    assert.equal(payload.accepted.payTo, PAYEE);
    assert.equal(payload.payload.authorization.value, '10000');
    res.writeHead(200, { 'Content-Type': 'text/plain', 'PAYMENT-RESPONSE': Buffer.from(JSON.stringify({ success: true, transaction: '0xtest', network: 'eip155:84532', payer: payload.payload.authorization.from })).toString('base64') }).end('PREMIUM DATA');
    return;
  }
  if (req.url === '/article') {
    const v = await verifyMessage({ method: 'GET', url: `http://127.0.0.1:${port}/article`, headers: req.headers as any }, { keys: [wbaKey.jwk] });
    const exact = req.headers['crawler-exact-price'];
    if (!v.ok) { res.writeHead(403).end('unsigned'); return; }
    if (exact === 'USD 0.01' && v.covered?.includes('crawler-exact-price')) { res.writeHead(200, { 'crawler-charged': 'USD 0.01', 'Content-Type': 'text/html' }).end('<h1>Article</h1>'); return; }
    res.writeHead(402, { 'crawler-price': 'USD 0.01' }).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' }).end('free');
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const approvals: string[] = [];
let approveAnswer = true;
const service = new PaymentService({
  policy: { ...base(), limits: { [USDC_UNIT]: { perRequest: '20000', perDay: '1000000' }, USD: { perRequest: '0.02', perDay: '0.02' } } },
  signer: new FakePaymentSigner(),
  approve: async (r) => { approvals.push(r.summary); return approveAnswer; },
  ledger: new PaymentLedger({ persist: true }),
  requestSigner: signer,
});

await test('x402: quote, approval, PAYMENT-SIGNATURE retry, settlement and receipt', async () => {
  const q = await service.quote(`${origin}/premium`);
  assert.equal(q.required!.options.length, 1);
  assert.equal(q.decision!.allowed, true);
  const r = await service.pay(`${origin}/premium`);
  assert.equal(r.status, 200);
  assert.equal(r.body, 'PREMIUM DATA');
  assert.equal(r.settlement!.transaction, '0xtest');
  assert.equal(r.test, true);
  assert.match(approvals.at(-1)!, /Pay 10000 \(atomic\) eip155:84532\/0x036c.* to 0x2096.*test signer: no real funds/);
  assert.ok(r.receipt && fs.existsSync(r.receipt));
  assert.equal(path.dirname(path.dirname(r.receipt!)), path.join(root, 'payments'));
});

await test('declined approval pays nothing; no approver configured refuses', async () => {
  approveAnswer = false;
  const before = seen.filter((s) => s.headers['payment-signature']).length;
  await assert.rejects(service.pay(`${origin}/premium`), /Payment declined/);
  assert.equal(seen.filter((s) => s.headers['payment-signature']).length, before);
  approveAnswer = true;
  const noApprover = new PaymentService({ policy: base(), signer: new FakePaymentSigner() });
  await assert.rejects(noApprover.pay(`${origin}/premium`), /no approval channel/);
  const noPolicy = new PaymentService({ signer: new FakePaymentSigner(), approve: async () => true });
  await assert.rejects(noPolicy.pay(`${origin}/premium`), /refused by the payment policy[\s\S]*not enabled/);
});

await test('pay per crawl: signed request, crawler-exact-price covered by the signature, daily cap', async () => {
  const r = await service.pay(`${origin}/article`);
  assert.equal(r.status, 200);
  assert.match(r.body, /Article/);
  assert.deepEqual(r.settlement!.charged, { currency: 'USD', amount: '0.01' });
  const last = seen.at(-1)!;
  assert.equal(last.headers['crawler-exact-price'], 'USD 0.01');
  assert.match(String(last.headers['signature-input']), /"crawler-exact-price"/);
  await service.pay(`${origin}/article`); // 0.02 today: still within the 0.02 day limit
  await assert.rejects(service.pay(`${origin}/article`), /today's limit/);
});

await test('fake signer never sends crawl prices to non-local hosts', async () => {
  const pr = parsePaymentRequired({ url: 'https://real-news.example/a', status: 402, headers: { 'crawler-price': 'USD 0.01' } })!;
  await assert.rejects(new FakePaymentSigner().authorize(pr.options[0], pr), /only sends pay-per-crawl prices to local test servers/);
});

console.log('AP2 mandates');

await test('intent mandate shape, checks and JWS signing', async () => {
  const now = Date.parse('2026-12-19T10:00:00Z');
  const m = buildIntentMandate({ description: 'Red basketball shoes under $120', expiresInSec: 3600, merchants: ['Example Shoes'], requiresRefundability: true, now });
  assert.deepEqual(Object.keys(m).sort(), ['intent_expiry', 'merchants', 'natural_language_description', 'requires_refundability', 'skus', 'user_cart_confirmation_required']);
  assert.equal(m.user_cart_confirmation_required, true);
  assert.equal(m.intent_expiry, '2026-12-19T11:00:00.000Z');
  assert.deepEqual(checkIntentMandate(m, { merchant: 'Example Shoes', refundable: true, at: now }), []);
  assert.equal(checkIntentMandate(m, { merchant: 'Other', refundable: false, at: now + 7200_000 }).length, 3);
  const k = generateSigningKey();
  const jws = await new TestMandateSigner(k.privateKey, k.keyid).sign(m, 'ap2.mandates.IntentMandate');
  assert.deepEqual(verifyMandateJws(jws, k.publicKey)!.claims, m);
  // Changes the first signature character for sure (about 1 in 16 Ed25519 signatures already end in "AA")
  const sigAt = jws.lastIndexOf('.') + 1;
  assert.equal(verifyMandateJws(jws.slice(0, sigAt) + (jws[sigAt] === 'A' ? 'B' : 'A') + jws.slice(sigAt + 1), k.publicKey), null);
});

await test('open payment mandate constraints gate the pay flow', async () => {
  const k = generateSigningKey();
  const mandate = buildOpenPaymentMandate({
    agentKey: k.jwk, expiresInSec: 3600,
    constraints: [
      { type: 'payment.allowed_payees', allowed: [{ id: 'm1', name: 'Local test', website: `${origin.replace('http:', 'https:')}` }] },
      { type: 'payment.amount_range', currency: 'USD', max: 1 },
      { type: 'payment.budget', currency: 'USD', max: 5 },
    ],
  });
  assert.equal(mandate.vct, 'mandate.payment.open.1');
  assert.deepEqual(checkOpenPaymentMandate(mandate, { payee: { website: 'https://other.example' }, currency: 'EUR', amountMinor: 3 }), ['payee not allowed by mandate', 'currency EUR not allowed (mandate: USD)', 'currency EUR not in budget (mandate: USD)']);
  const svc = new PaymentService({ policy: { enabled: true, limits: { USD: { perRequest: '1' } } }, signer: new FakePaymentSigner(), approve: async () => true, requestSigner: signer, mandate });
  const r = await svc.pay(`${origin}/article`); // USD 0.01 = 1 cent: within max 1
  assert.equal(r.status, 200);
  const strict = new PaymentService({ policy: { enabled: true, limits: { USD: { perRequest: '1' } } }, signer: new FakePaymentSigner(), approve: async () => true, requestSigner: signer, mandate: { ...mandate, constraints: [{ type: 'payment.amount_range', currency: 'USD', max: 0 }] } });
  await assert.rejects(strict.pay(`${origin}/article`), /AP2 mandate: amount 1 over mandate max 0/);
  await assert.rejects(new PaymentService({ policy: base(), signer: new FakePaymentSigner(), approve: async () => true, mandate }).pay(`${origin}/premium`), /token payment/);
});

console.log('memora_pay tool');

await test('classification: quote → read; pay → submit + a second submit gate naming amount and payee', async () => {
  const mod = createPhase3Tools({ payments: service });
  const ctx = { engine: {} as any, currentUrl: async () => `${origin}/premium`, log: () => {} };
  assert.equal((await mod.classify('memora_pay', { action: 'quote' }, ctx as any)).capability, 'read');
  const c = await mod.classify('memora_pay', { action: 'pay' }, ctx as any);
  assert.equal(c.capability, 'submit');
  assert.equal(c.also?.[0].capability, 'submit');
  assert.match(String(c.also?.[0].target), /pay 10000 atomic units of USDC .* to 0x2096/);
  const quote = await mod.call('memora_pay', { action: 'quote' }, ctx as any);
  assert.match(quote, /x402 v2/);
  assert.match(quote, /#0 .* allowed by policy/);
  const paid = await mod.call('memora_pay', { action: 'pay' }, ctx as any);
  assert.match(paid, /test signer: no real funds moved/);
  assert.match(paid, /settlement: success tx 0xtest/);
  assert.match(paid, /PREMIUM DATA/);
  assert.equal(mod.returnsPageContent?.('memora_pay', { action: 'pay' }), true);
  assert.match(await mod.call('memora_pay', { action: 'quote', url: `${origin}/free` }, ctx as any), /does not ask for payment \(HTTP 200\)/);
  const off = createPhase3Tools({});
  await assert.rejects(off.call('memora_pay', { action: 'pay' }, ctx as any), /Payments are not configured/);
});

site.close();
fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed`);
