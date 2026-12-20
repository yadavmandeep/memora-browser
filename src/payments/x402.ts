// HTTP 402 handling: x402 (coinbase/x402 spec v2, with v1 fallback) and Cloudflare pay-per-crawl price
// headers, parsed into one structured PaymentRequired.
//
// x402 v2: base64 JSON PaymentRequired in the PAYMENT-REQUIRED response header, client answers with
//   PAYMENT-SIGNATURE (base64 PaymentPayload), settlement in PAYMENT-RESPONSE.
// x402 v1: PaymentRequired JSON in the response body (amount field "maxAmountRequired"), client header
//   X-PAYMENT, settlement in X-PAYMENT-RESPONSE.
// Pay per crawl: 402 with `crawler-price: USD 0.01`; retry with `crawler-exact-price` (or send
//   `crawler-max-price` up front), both covered by the Web Bot Auth signature; 200 carries `crawler-charged`.

export interface X402Requirements {
  scheme: string;
  network: string;                 // CAIP-2 in v2 ("eip155:8453"), a name in v1 ("base-sepolia")
  amount: string;                  // atomic token units
  asset: string;                   // token contract or ISO 4217 code
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
  // v1 carried these per requirement
  resource?: string;
  description?: string;
  mimeType?: string;
}

export interface X402PaymentRequired {
  x402Version: number;
  error?: string;
  resource?: { url: string; description?: string; mimeType?: string; serviceName?: string; [k: string]: unknown };
  accepts: X402Requirements[];
  extensions?: Record<string, unknown>;
}

export interface CrawlerPrice { currency: string; amount: string }

export type PaymentOption =
  | { protocol: 'x402'; index: number; requirements: X402Requirements; payee: string; unit: string; atomic: bigint; display: string }
  | { protocol: 'pay-per-crawl'; index: number; price: CrawlerPrice; payee: string; unit: string; atomic: bigint; display: string };

export interface PaymentRequired {
  url: string;
  status: number;
  x402?: X402PaymentRequired;
  crawler?: CrawlerPrice;
  crawlerError?: string;
  options: PaymentOption[];
}

export interface HttpResponseLike {
  url: string;
  status: number;
  headers: Record<string, string | string[] | undefined> | Headers;
  body?: string;
}

function lowerHeaders(h: HttpResponseLike['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof (h as Headers).forEach === 'function' && typeof (h as Headers).get === 'function') (h as Headers).forEach((v, k) => { out[k.toLowerCase()] = v; });
  else for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  return out;
}

// Decimal string → integer in millionths, exactly (no float rounding)
export function decimalToMicros(s: string): bigint {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s.trim());
  if (!m) throw new Error(`Not a decimal amount: ${s}`);
  const frac = (m[2] || '').padEnd(6, '0');
  if (frac.length > 6 && /[1-9]/.test(frac.slice(6))) throw new Error(`More than 6 decimal places: ${s}`);
  return BigInt(m[1]) * 1_000_000n + BigInt(frac.slice(0, 6));
}

export function microsToDecimal(v: bigint): string {
  const whole = v / 1_000_000n, frac = (v % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function parseCrawlerPrice(v: string | undefined): CrawlerPrice | undefined {
  if (!v) return undefined;
  const m = /^\s*([A-Za-z]{3})\s+(\d+(?:\.\d+)?)\s*$/.exec(v);
  return m ? { currency: m[1].toUpperCase(), amount: m[2] } : undefined;
}

export function formatCrawlerPrice(p: CrawlerPrice): string {
  return `${p.currency} ${p.amount}`;
}

// Units the policy counts in: "<network>:<asset>" for x402 (atomic units), the currency code for crawl prices (millionths)
export function x402Unit(r: X402Requirements): string {
  return `${r.network}/${/^0x/i.test(r.asset) ? r.asset.toLowerCase() : r.asset}`;
}

function decodeBase64Json(v: string): any {
  return JSON.parse(Buffer.from(v.trim(), 'base64').toString('utf8'));
}

function normalizeX402(raw: any): X402PaymentRequired | undefined {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.accepts)) return undefined;
  const version = Number(raw.x402Version ?? 1);
  const accepts: X402Requirements[] = raw.accepts.filter((a: any) => a && typeof a === 'object').map((a: any) => ({
    scheme: String(a.scheme ?? ''),
    network: String(a.network ?? ''),
    amount: String(a.amount ?? a.maxAmountRequired ?? ''),
    asset: String(a.asset ?? ''),
    payTo: String(a.payTo ?? ''),
    maxTimeoutSeconds: typeof a.maxTimeoutSeconds === 'number' ? a.maxTimeoutSeconds : undefined,
    extra: a.extra && typeof a.extra === 'object' ? a.extra : undefined,
    resource: typeof a.resource === 'string' ? a.resource : undefined,
    description: typeof a.description === 'string' ? a.description : undefined,
    mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
  })).filter((a: X402Requirements) => /^\d+$/.test(a.amount) && a.payTo && a.network && a.scheme);
  return {
    x402Version: version,
    error: typeof raw.error === 'string' ? raw.error : undefined,
    resource: raw.resource && typeof raw.resource === 'object' ? raw.resource : undefined,
    accepts,
    extensions: raw.extensions && typeof raw.extensions === 'object' ? raw.extensions : undefined,
  };
}

export function parsePaymentRequired(res: HttpResponseLike): PaymentRequired | null {
  if (res.status !== 402) return null;
  const h = lowerHeaders(res.headers);
  let x402: X402PaymentRequired | undefined;
  if (h['payment-required']) {
    try { x402 = normalizeX402(decodeBase64Json(h['payment-required'])); } catch { /* malformed header: try the body */ }
  }
  if (!x402 && res.body) {
    try { x402 = normalizeX402(JSON.parse(res.body)); } catch { /* not JSON */ }
  }
  const crawler = parseCrawlerPrice(h['crawler-price']);
  const options: PaymentOption[] = [];
  let host = '';
  try { host = new URL(res.url).host.toLowerCase(); } catch { /* keep empty */ }
  x402?.accepts.forEach((r) => {
    const name = typeof r.extra?.name === 'string' ? r.extra.name : r.asset;
    options.push({ protocol: 'x402', index: options.length, requirements: r, payee: r.payTo, unit: x402Unit(r), atomic: BigInt(r.amount), display: `${r.amount} atomic units of ${name} on ${r.network} to ${r.payTo} (${r.scheme})` });
  });
  if (crawler) {
    // Pay per crawl is billed by the CDN to the crawler's account; the payee is the site
    options.push({ protocol: 'pay-per-crawl', index: options.length, price: crawler, payee: host, unit: crawler.currency, atomic: decimalToMicros(crawler.amount), display: `${formatCrawlerPrice(crawler)} to ${host} (pay per crawl)` });
  }
  if (!x402 && !crawler && !h['crawler-error']) return { url: res.url, status: 402, options };
  return { url: res.url, status: 402, x402, crawler, crawlerError: h['crawler-error'], options };
}

export interface Settlement {
  protocol: 'x402' | 'pay-per-crawl';
  success?: boolean;
  transaction?: string;
  network?: string;
  payer?: string;
  charged?: CrawlerPrice;
  errorReason?: string;
}

export function parseSettlement(res: HttpResponseLike): Settlement | null {
  const h = lowerHeaders(res.headers);
  const raw = h['payment-response'] ?? h['x-payment-response'];
  if (raw) {
    try {
      const s = decodeBase64Json(raw);
      return { protocol: 'x402', success: !!s.success, transaction: s.transaction, network: s.network, payer: s.payer, errorReason: s.errorReason };
    } catch { return { protocol: 'x402', errorReason: 'unreadable settlement header' }; }
  }
  const charged = parseCrawlerPrice(h['crawler-charged']);
  if (charged) return { protocol: 'pay-per-crawl', success: true, charged };
  return null;
}
