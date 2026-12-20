// Quote and pay a 402. Paying always needs: an enabled policy that allows the option, a person's approval
// through `approve` (no approver: refused), and a PaymentSigner. Receipts go to the ledger.
import { payIntentHeader, type RequestSigner } from '../auth/web-bot-auth.js';
import { checkOpenPaymentMandate, type OpenPaymentMandate } from './ap2.js';
import { evaluatePolicy, formatAmount, PaymentLedger, type PaymentPolicy, type PolicyDecision } from './policy.js';
import type { PaymentSigner } from './signer.js';
import { decimalToMicros, parsePaymentRequired, parseSettlement, type HttpResponseLike, type PaymentOption, type PaymentRequired, type Settlement } from './x402.js';

export type HttpRequester = (url: string, init: { method: string; headers: Record<string, string> }) => Promise<HttpResponseLike>;

export interface PaymentApprovalRequest { url: string; option: PaymentOption; amount: string; payee: string; test: boolean; summary: string }

export interface PaymentServiceOptions {
  policy?: PaymentPolicy;
  signer?: PaymentSigner;
  // Asks a person. Must reach a human (MCP elicitation, CLI prompt), never the model.
  approve?: (req: PaymentApprovalRequest) => Promise<boolean>;
  ledger?: PaymentLedger;
  // Web Bot Auth: pay-per-crawl requires signed requests with the price header covered
  requestSigner?: RequestSigner;
  // How quote/pay reach the site when the engine has no hook (default: fetch)
  request?: HttpRequester;
  // Optional AP2 open payment mandate the payment must satisfy (currency units only)
  mandate?: OpenPaymentMandate;
}

export interface PayResult {
  status: number;
  url: string;
  body: string;
  contentType?: string;
  option: PaymentOption;
  settlement: Settlement | null;
  receipt?: string;
  test: boolean;
}

const defaultRequest: HttpRequester = async (url, init) => {
  const res = await fetch(url, { method: init.method, headers: init.headers, redirect: 'follow' });
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  return { url: res.url || url, status: res.status, headers, body: await res.text() };
};

export class PaymentService {
  readonly ledger: PaymentLedger;
  private seen = new Map<string, PaymentRequired>();
  constructor(private readonly opts: PaymentServiceOptions = {}) {
    this.ledger = opts.ledger ?? new PaymentLedger();
  }

  // Engine hook: every response the engine sees can be offered here; 402s are kept for quoting
  observe(res: HttpResponseLike): PaymentRequired | null {
    const pr = parsePaymentRequired(res);
    if (pr) this.seen.set(res.url, pr);
    return pr;
  }

  lastSeen(url: string): PaymentRequired | undefined { return this.seen.get(url); }

  private async send(url: string, extra: Record<string, string> = {}, via?: HttpRequester): Promise<HttpResponseLike> {
    const headers: Record<string, string> = { ...extra };
    // Sign last so the price headers are covered
    if (this.opts.requestSigner) Object.assign(headers, this.opts.requestSigner({ method: 'GET', url, headers }));
    // Through the engine the request is signed again on its way out, and every price header without the
    // payment marker is dropped there; the engine removes the marker before the request leaves
    const out = this.opts.requestSigner && !this.opts.request && via ? { ...headers, ...payIntentHeader() } : headers;
    return (this.opts.request ?? via ?? defaultRequest)(url, { method: 'GET', headers: out });
  }

  // What is known about url without a request (a 402 an engine already observed)
  peek(url: string): { required: PaymentRequired; decision: PolicyDecision } | null {
    const required = this.seen.get(url);
    return required ? { required, decision: evaluatePolicy(this.opts.policy, required, this.ledger) } : null;
  }

  // `request`: per-call transport (the engine's tab) used when none was configured; `approve`: per-call
  // approver used when none was configured
  async quote(url: string, opts: { fresh?: boolean; request?: HttpRequester } = {}): Promise<{ required: PaymentRequired | null; decision?: PolicyDecision; response?: HttpResponseLike }> {
    let required = opts.fresh ? undefined : this.seen.get(url);
    let response: HttpResponseLike | undefined;
    if (!required) {
      response = await this.send(url, {}, opts.request);
      required = this.observe(response) ?? undefined;
    }
    if (!required) return { required: null, response };
    return { required, decision: evaluatePolicy(this.opts.policy, required, this.ledger), response };
  }

  async pay(url: string, optionIndex?: number, via: { request?: HttpRequester; approve?: PaymentServiceOptions['approve'] } = {}): Promise<PayResult> {
    const { required, decision } = await this.quote(url, { fresh: true, request: via.request });
    if (!required || !decision) throw new Error(`${url} did not ask for payment (no HTTP 402)`);
    if (!required.options.length) throw new Error(`${url} answered 402 without a payment offer Orbis understands`);
    const verdict = optionIndex !== undefined ? decision.verdicts.find((v) => v.option.index === optionIndex) : undefined;
    if (optionIndex !== undefined && !verdict) throw new Error(`No payment option #${optionIndex}`);
    const option = verdict ? (verdict.allowed ? verdict.option : undefined) : decision.chosen;
    if (!option) {
      const why = (verdict ? [verdict] : decision.verdicts).map((v) => `#${v.option.index} ${v.option.display}: ${v.reasons.join('; ')}`).join('\n');
      throw new Error(`Payment refused by the payment policy:\n${why}`);
    }
    if (this.opts.mandate) {
      const violations = option.unit.includes('/') ? ['the mandate is in a fiat currency; this option is a token payment']
        : checkOpenPaymentMandate(this.opts.mandate, { payee: { website: `https://${option.payee}` }, currency: option.unit, amountMinor: Number(option.atomic / 10000n), spentSoFarMinor: Number(this.ledger.spentToday(option.unit) / 10000n) });
      if (violations.length) throw new Error(`Payment refused by the AP2 mandate: ${violations.join('; ')}`);
    }
    if (!this.opts.signer) throw new Error('No payment signer is configured');
    const approve = this.opts.approve ?? via.approve;
    if (!approve) throw new Error('Payments need a person to approve them and no approval channel is configured');
    const amount = formatAmount(option.unit, option.atomic);
    const summary = `Pay ${amount} to ${option.payee} for ${url}${this.opts.signer.test ? ' (test signer: no real funds)' : ''}`;
    const ok = await approve({ url, option, amount, payee: option.payee, test: this.opts.signer.test, summary }).catch(() => false);
    if (ok !== true) throw new Error(`Payment declined: ${summary}`);

    const auth = await this.opts.signer.authorize(option, required);
    const res = await this.send(url, auth.headers, via.request);
    const settlement = parseSettlement(res);
    // A 402 again means nothing was charged; anything else is recorded as spent
    if (res.status === 402) {
      const again = parsePaymentRequired(res);
      throw new Error(`The site refused the payment (402${again?.x402?.error ? `: ${again.x402.error}` : again?.crawlerError ? `: ${again.crawlerError}` : ''})`);
    }
    const charged = settlement?.charged && option.protocol === 'pay-per-crawl' ? settlement.charged : undefined;
    const receipt = res.status < 400 ? this.ledger.record({
      at: Date.now(), url, protocol: option.protocol, unit: option.unit,
      atomic: String(charged ? decimalToMicros(charged.amount) : option.atomic),
      payee: option.payee, test: auth.test, settlement,
    }) : undefined;
    const contentType = typeof (res.headers as Headers).get === 'function' ? (res.headers as Headers).get('content-type') ?? undefined
      : Object.entries(res.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] as string | undefined;
    return { status: res.status, url: res.url, body: res.body ?? '', contentType, option, settlement, receipt, test: auth.test };
  }
}
