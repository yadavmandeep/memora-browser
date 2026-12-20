// Pluggable payment authorization. Orbis ships only a test fake: it produces correctly shaped x402
// payloads with signatures no facilitator will accept, and pay-per-crawl price headers only for loopback
// test hosts, so no real money can move through it. A real wallet signer implements PaymentSigner.
import crypto from 'node:crypto';
import type { PaymentOption, PaymentRequired } from './x402.js';
import { formatCrawlerPrice } from './x402.js';

export interface PaymentAuthorization {
  headers: Record<string, string>;   // added to the retried request
  payload?: unknown;                 // what was authorized (x402 PaymentPayload), for receipts
  test: boolean;                     // true when nothing real can be charged
}

export interface PaymentSigner {
  readonly name: string;
  readonly test: boolean;
  authorize(option: PaymentOption, required: PaymentRequired): Promise<PaymentAuthorization>;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export class FakePaymentSigner implements PaymentSigner {
  readonly name = 'fake';
  readonly test = true;
  readonly payer: string;
  constructor(private readonly opts: { payer?: string; allowCrawlHosts?: string[] } = {}) {
    this.payer = opts.payer ?? '0x' + '0'.repeat(39) + '1';
  }

  async authorize(option: PaymentOption, required: PaymentRequired): Promise<PaymentAuthorization> {
    if (option.protocol === 'pay-per-crawl') {
      // A crawler-exact-price header is a real charge on a real Cloudflare zone: only test hosts
      const host = new URL(required.url).hostname.toLowerCase();
      if (!LOOPBACK.has(host) && !(this.opts.allowCrawlHosts || []).includes(host)) {
        throw new Error(`The test payment signer only sends pay-per-crawl prices to local test servers (not ${host})`);
      }
      return { headers: { 'crawler-exact-price': formatCrawlerPrice(option.price) }, test: true };
    }
    const r = option.requirements;
    const now = Math.floor(Date.now() / 1000);
    const version = required.x402?.x402Version ?? 2;
    const authorization = {
      from: this.payer, to: r.payTo, value: r.amount,
      validAfter: String(now - 60), validBefore: String(now + (r.maxTimeoutSeconds ?? 60)),
      nonce: '0x' + crypto.randomBytes(32).toString('hex'),
    };
    // 65 zero-ish bytes: shaped like an EIP-712 signature, verifies against nothing
    const payload = version >= 2
      ? { x402Version: version, resource: required.x402?.resource, accepted: r, payload: { signature: '0x' + '00'.repeat(65), authorization }, ...(required.x402?.extensions ? { extensions: required.x402.extensions } : {}) }
      : { x402Version: 1, scheme: r.scheme, network: r.network, payload: { signature: '0x' + '00'.repeat(65), authorization } };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
    return { headers: { [version >= 2 ? 'PAYMENT-SIGNATURE' : 'X-PAYMENT']: encoded }, payload, test: true };
  }
}
