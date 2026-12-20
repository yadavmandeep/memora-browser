// HOTP (RFC 4226) and TOTP (RFC 6238) with node:crypto, plus the otpauth:// URI format authenticator
// apps use for enrollment QR codes.
import crypto from 'node:crypto';

export type OtpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

export function base32Encode(buf: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function hotp(secret: Uint8Array, counter: number | bigint, digits = 6, algorithm: OtpAlgorithm = 'SHA1'): string {
  if (!Number.isInteger(digits) || digits < 6 || digits > 10) throw new Error('OTP digits must be 6-10');
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm.toLowerCase(), secret).update(msg).digest();
  // Dynamic truncation (RFC 4226 §5.3)
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export interface TotpOptions {
  secret: Uint8Array | string;  // raw bytes, or base32 text
  timeSec?: number;             // default now
  period?: number;              // X, default 30
  t0?: number;                  // default 0
  digits?: number;              // default 6
  algorithm?: OtpAlgorithm;     // default SHA1
}

export function totp(opts: TotpOptions): { code: string; remainingSec: number; counter: number } {
  const period = opts.period ?? 30;
  const time = opts.timeSec ?? Date.now() / 1000;
  const counter = Math.floor((Math.floor(time) - (opts.t0 ?? 0)) / period);
  const secret = typeof opts.secret === 'string' ? base32Decode(opts.secret) : opts.secret;
  return {
    code: hotp(secret, counter, opts.digits ?? 6, opts.algorithm ?? 'SHA1'),
    remainingSec: period - (Math.floor(time) - (opts.t0 ?? 0)) % period,
    counter,
  };
}

// otpauth://totp/Label?secret=BASE32&issuer=X&algorithm=SHA1&digits=6&period=30, or a bare base32 secret
export function parseTotpSeed(seed: string): Omit<TotpOptions, 'timeSec'> & { issuer?: string; label?: string } {
  const s = seed.trim();
  if (!/^otpauth:/i.test(s)) return { secret: base32Decode(s) };
  const u = new URL(s);
  if (u.host.toLowerCase() !== 'totp') throw new Error('Only otpauth://totp URIs are supported');
  const secret = u.searchParams.get('secret');
  if (!secret) throw new Error('otpauth URI has no secret');
  const alg = (u.searchParams.get('algorithm') || 'SHA1').toUpperCase();
  if (alg !== 'SHA1' && alg !== 'SHA256' && alg !== 'SHA512') throw new Error(`Unsupported TOTP algorithm ${alg}`);
  return {
    secret: base32Decode(secret),
    algorithm: alg,
    digits: Number(u.searchParams.get('digits') || 6),
    period: Number(u.searchParams.get('period') || 30),
    issuer: u.searchParams.get('issuer') || undefined,
    label: decodeURIComponent(u.pathname.replace(/^\//, '')) || undefined,
  };
}
