// The user's spending rules. Nothing is paid unless a policy is configured and enabled; every limit is
// the user's own, there are no built-in amounts.
import fs from 'node:fs';
import path from 'node:path';
import { freePath, resolveOutputDir, writeNew } from '../engine/output-paths.js';
import { decimalToMicros, microsToDecimal, type PaymentOption, type PaymentRequired } from './x402.js';

export interface UnitLimit {
  // x402 units ("<network>/<asset>"): atomic integer strings. Currency units ("USD"): decimal strings.
  perRequest?: string;
  perDay?: string;
}

export interface PaymentPolicy {
  enabled: boolean;
  limits: Record<string, UnitLimit>;      // unit → limits; a unit without an entry is not payable
  allowedPayees?: string[];               // x402 payTo addresses / pay-per-crawl hosts ("*.example.com" ok); empty: any
  allowedNetworks?: string[];             // CAIP-2, "eip155:*" ok; empty: any
  allowedSchemes?: string[];              // x402 schemes; default ["exact"]
}

export interface OptionVerdict { option: PaymentOption; allowed: boolean; reasons: string[] }

export interface PolicyDecision {
  allowed: boolean;
  chosen?: PaymentOption;
  verdicts: OptionVerdict[];
}

function glob(pattern: string, value: string): boolean {
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return re.test(value);
}

function limitAtomic(unit: string, v: string): bigint {
  return unit.includes('/') ? BigInt(v) : decimalToMicros(v);
}

export function formatAmount(unit: string, atomic: bigint): string {
  return unit.includes('/') ? `${atomic} (atomic) ${unit}` : `${unit} ${microsToDecimal(atomic)}`;
}

export interface LedgerEntry {
  at: number;
  url: string;
  protocol: PaymentOption['protocol'];
  unit: string;
  atomic: string;
  payee: string;
  test: boolean;
  settlement?: unknown;
}

// Spending so far, for per-day limits. Receipts are written as one JSON file each under
// <output root>/payments/<YYYY-MM-DD>/ and read back on start, so limits hold across restarts.
export class PaymentLedger {
  private entries: LedgerEntry[] = [];
  constructor(private readonly opts: { persist?: boolean } = {}) {
    if (opts.persist) {
      const dir = path.join(resolveOutputDir(undefined, 'payments'), new Date().toISOString().slice(0, 10));
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.json')) continue;
          try { this.entries.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch { /* skip unreadable receipt */ }
        }
      }
    }
  }

  spentToday(unit: string, now = Date.now()): bigint {
    const day = new Date(now).toISOString().slice(0, 10);
    return this.entries.filter((e) => e.unit === unit && new Date(e.at).toISOString().slice(0, 10) === day).reduce((a, e) => a + BigInt(e.atomic), 0n);
  }

  record(e: LedgerEntry): string | undefined {
    this.entries.push(e);
    if (!this.opts.persist) return undefined;
    const dir = resolveOutputDir(path.join('payments', new Date(e.at).toISOString().slice(0, 10)), 'payments');
    return writeNew(freePath(dir, `receipt-${e.at}.json`), Buffer.from(JSON.stringify(e, null, 2)));
  }

  all(): LedgerEntry[] { return [...this.entries]; }
}

export function evaluatePolicy(policy: PaymentPolicy | undefined, pr: PaymentRequired, ledger: PaymentLedger, now = Date.now()): PolicyDecision {
  const verdicts: OptionVerdict[] = pr.options.map((option) => {
    const reasons: string[] = [];
    if (!policy?.enabled) reasons.push('payments are not enabled in the payment policy');
    else {
      const limit = policy.limits[option.unit];
      if (!limit) reasons.push(`no limit configured for ${option.unit}`);
      else {
        if (limit.perRequest !== undefined && option.atomic > limitAtomic(option.unit, limit.perRequest)) reasons.push(`over the per-request limit (${formatAmount(option.unit, limitAtomic(option.unit, limit.perRequest))})`);
        if (limit.perDay !== undefined) {
          const after = ledger.spentToday(option.unit, now) + option.atomic;
          if (after > limitAtomic(option.unit, limit.perDay)) reasons.push(`would exceed today's limit (${formatAmount(option.unit, limitAtomic(option.unit, limit.perDay))}; spent ${formatAmount(option.unit, ledger.spentToday(option.unit, now))})`);
        }
      }
      if (policy.allowedPayees?.length && !policy.allowedPayees.some((p) => glob(p, option.payee))) reasons.push(`payee ${option.payee} is not allowed`);
      if (option.protocol === 'x402') {
        const r = option.requirements;
        if (policy.allowedNetworks?.length && !policy.allowedNetworks.some((n) => glob(n, r.network))) reasons.push(`network ${r.network} is not allowed`);
        if (!(policy.allowedSchemes ?? ['exact']).includes(r.scheme)) reasons.push(`scheme ${r.scheme} is not allowed`);
      }
    }
    return { option, allowed: reasons.length === 0, reasons };
  });
  const allowed = verdicts.filter((v) => v.allowed);
  // Cheapest within the same unit; across units the first offered (server's preference order)
  const chosen = allowed.length ? allowed.reduce((a, b) => (a.option.unit === b.option.unit && b.option.atomic < a.option.atomic ? b : a)).option : undefined;
  return { allowed: !!chosen, chosen, verdicts };
}
