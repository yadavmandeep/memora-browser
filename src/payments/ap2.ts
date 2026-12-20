// AP2 (Agent Payments Protocol) mandates, shaped after google-agentic-commerce/AP2:
//  - IntentMandate (ap2.models.mandate, human-present flow): natural_language_description,
//    user_cart_confirmation_required, merchants, skus, requires_refundability, intent_expiry.
//  - OpenPaymentMandate (generated schema "mandate.payment.open.1"): constraints such as
//    payment.allowed_payees, payment.amount_range (minor units), payment.budget,
//    payment.agent_recurrence, payment.execution_date, plus cnf (RFC 7800 key binding), iat, exp.
// AP2 carries mandates as SD-JWT credentials; signing is pluggable here and the bundled signer issues a
// plain EdDSA JWS for tests. A user's real mandate must be signed on a trusted surface, not by the agent.
import crypto, { type KeyObject } from 'node:crypto';
import type { PublicJwk } from '../auth/keys.js';

export interface IntentMandate {
  user_cart_confirmation_required: boolean;
  natural_language_description: string;
  merchants?: string[] | null;
  skus?: string[] | null;
  requires_refundability?: boolean | null;
  intent_expiry: string; // ISO 8601
}

export function buildIntentMandate(o: {
  description: string;
  expiresInSec: number;
  merchants?: string[];
  skus?: string[];
  requiresRefundability?: boolean;
  // Must stay true unless the user signs the mandate (AP2: "must be true if the intent mandate is not signed by the user")
  userCartConfirmationRequired?: boolean;
  now?: number;
}): IntentMandate {
  if (!o.description?.trim()) throw new Error('An intent mandate needs the user-confirmed description');
  const now = o.now ?? Date.now();
  return {
    user_cart_confirmation_required: o.userCartConfirmationRequired ?? true,
    natural_language_description: o.description,
    merchants: o.merchants?.length ? o.merchants : null,
    skus: o.skus?.length ? o.skus : null,
    requires_refundability: o.requiresRefundability ?? false,
    intent_expiry: new Date(now + o.expiresInSec * 1000).toISOString(),
  };
}

export interface Merchant { id: string; name: string; website?: string }

export type OpenPaymentConstraint =
  | { type: 'payment.allowed_payees'; allowed: Merchant[] }
  | { type: 'payment.amount_range'; currency: string; max: number; min?: number }
  | { type: 'payment.budget'; currency: string; max: number }
  | { type: 'payment.agent_recurrence'; frequency: 'ON_DEMAND' | 'DAILY' | 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY' | 'QUARTERLY' | 'ANNUALLY'; max_occurrences?: number }
  | { type: 'payment.execution_date'; not_before?: string; not_after?: string };

export interface OpenPaymentMandate {
  vct: 'mandate.payment.open.1';
  constraints: OpenPaymentConstraint[];
  cnf: { jwk: PublicJwk | Record<string, unknown> };
  iat?: number;
  exp?: number;
}

export function buildOpenPaymentMandate(o: {
  constraints: OpenPaymentConstraint[];
  agentKey: PublicJwk | Record<string, unknown>;  // the key the agent proves possession of (cnf)
  expiresInSec: number;
  now?: number;
}): OpenPaymentMandate {
  if (!o.constraints.length) throw new Error('An open payment mandate needs at least one constraint');
  const iat = Math.floor((o.now ?? Date.now()) / 1000);
  return { vct: 'mandate.payment.open.1', constraints: o.constraints, cnf: { jwk: o.agentKey }, iat, exp: iat + o.expiresInSec };
}

export interface ProposedPayment {
  payee: { id?: string; name?: string; website?: string };
  currency: string;
  amountMinor: number;      // minor units (cents)
  spentSoFarMinor?: number; // for budget constraints
  occurrence?: number;      // 1-based, for recurrence limits
  at?: number;              // ms
}

// Constraint check before checkout: every violated constraint is reported
export function checkOpenPaymentMandate(m: OpenPaymentMandate, p: ProposedPayment): string[] {
  const out: string[] = [];
  const at = p.at ?? Date.now();
  if (m.exp !== undefined && at / 1000 > m.exp) out.push('mandate expired');
  for (const c of m.constraints) {
    switch (c.type) {
      case 'payment.allowed_payees':
        if (!c.allowed.some((x) => (p.payee.id && x.id === p.payee.id) || (p.payee.website && x.website && new URL(x.website).host === new URL(p.payee.website).host))) out.push('payee not allowed by mandate');
        break;
      case 'payment.amount_range':
        if (c.currency !== p.currency) out.push(`currency ${p.currency} not allowed (mandate: ${c.currency})`);
        else if (p.amountMinor > c.max) out.push(`amount ${p.amountMinor} over mandate max ${c.max}`);
        else if (c.min !== undefined && p.amountMinor < c.min) out.push(`amount ${p.amountMinor} under mandate min ${c.min}`);
        break;
      case 'payment.budget':
        if (c.currency !== p.currency) out.push(`currency ${p.currency} not in budget (mandate: ${c.currency})`);
        else if ((p.spentSoFarMinor ?? 0) + p.amountMinor > c.max) out.push(`budget ${c.max} would be exceeded`);
        break;
      case 'payment.agent_recurrence':
        if (c.max_occurrences !== undefined && (p.occurrence ?? 1) > c.max_occurrences) out.push(`more than ${c.max_occurrences} occurrences`);
        break;
      case 'payment.execution_date':
        if (c.not_before && at < Date.parse(c.not_before)) out.push('before the mandate execution window');
        if (c.not_after && at > Date.parse(c.not_after)) out.push('after the mandate execution window');
        break;
    }
  }
  return out;
}

export function checkIntentMandate(m: IntentMandate, p: { merchant?: string; sku?: string; refundable?: boolean; at?: number }): string[] {
  const out: string[] = [];
  if ((p.at ?? Date.now()) > Date.parse(m.intent_expiry)) out.push('intent mandate expired');
  if (m.merchants?.length && (!p.merchant || !m.merchants.includes(p.merchant))) out.push('merchant not in the intent mandate');
  if (m.skus?.length && (!p.sku || !m.skus.includes(p.sku))) out.push('SKU not in the intent mandate');
  if (m.requires_refundability && p.refundable !== true) out.push('the mandate requires a refundable purchase');
  return out;
}

export interface MandateSigner {
  readonly test: boolean;
  sign(claims: object, typ: string): Promise<string>;
}

// Compact JWS (EdDSA) for tests and local development
export class TestMandateSigner implements MandateSigner {
  readonly test = true;
  constructor(private readonly key: KeyObject, private readonly kid?: string) {}
  async sign(claims: object, typ: string): Promise<string> {
    const header = { alg: 'EdDSA', typ, ...(this.kid ? { kid: this.kid } : {}) };
    const input = `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    return `${input}.${crypto.sign(null, Buffer.from(input), this.key).toString('base64url')}`;
  }
}

export function verifyMandateJws(jws: string, publicKey: KeyObject): { header: any; claims: any } | null {
  const [h, c, s] = jws.split('.');
  if (!h || !c || !s) return null;
  if (!crypto.verify(null, Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, 'base64url'))) return null;
  return { header: JSON.parse(Buffer.from(h, 'base64url').toString()), claims: JSON.parse(Buffer.from(c, 'base64url').toString()) };
}
