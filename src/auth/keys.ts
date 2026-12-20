// Ed25519 signing keys for Web Bot Auth: load from a file / environment, or generate, and describe them
// as JWKs with an RFC 7638 / RFC 8037 (Appendix A.3) thumbprint, which is what Web Bot Auth uses as keyid.
import crypto, { type KeyObject } from 'node:crypto';
import fs from 'node:fs';

export interface PublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  x: string;
  kid?: string;
  use?: 'sig';
  nbf?: number;
  exp?: number;
}

export interface SigningKey {
  privateKey: KeyObject;
  publicKey: KeyObject;
  keyid: string;          // base64url SHA-256 JWK thumbprint
  jwk: PublicJwk;         // public part only, with kid/use and the optional validity window
  notBefore?: number;     // unix seconds; directory "nbf"
  expiresAt?: number;     // unix seconds; directory "exp"
}

export type KeySource =
  | KeyObject
  | { pem: string }
  | { jwk: { kty: string; crv: string; x: string; d: string } }
  | { file: string }
  | { env: string };

// RFC 7638 thumbprint: SHA-256 over the required members in lexicographic order, no whitespace.
// For OKP keys the required members are crv, kty, x (RFC 8037 Appendix A.3).
export function jwkThumbprint(jwk: { kty: string; crv?: string; x?: string; y?: string; e?: string; n?: string }): string {
  let canonical: string;
  if (jwk.kty === 'OKP') canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x });
  else if (jwk.kty === 'EC') canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  else if (jwk.kty === 'RSA') canonical = JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n });
  else throw new Error(`Unsupported JWK key type ${jwk.kty}`);
  return crypto.createHash('sha256').update(canonical).digest('base64url');
}

function fromText(text: string): KeyObject {
  const t = text.trim();
  if (t.startsWith('{')) {
    const jwk = JSON.parse(t);
    return crypto.createPrivateKey({ key: jwk, format: 'jwk' });
  }
  if (t.includes('-----BEGIN')) return crypto.createPrivateKey(t);
  // A bare base64 / base64url 32-byte seed
  const seed = Buffer.from(t, /[-_]/.test(t) ? 'base64url' : 'base64');
  if (seed.length !== 32) throw new Error('Ed25519 key text must be a PEM, a private JWK, or a 32-byte base64 seed');
  // PKCS#8 prefix for an Ed25519 private key with a 32-byte seed
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

export function loadPrivateKey(src: KeySource): KeyObject {
  let key: KeyObject;
  if ((src as KeyObject).type !== undefined && typeof (src as KeyObject).export === 'function') key = src as KeyObject;
  else if ('pem' in src) key = fromText(src.pem);
  else if ('jwk' in src) key = crypto.createPrivateKey({ key: src.jwk as any, format: 'jwk' });
  else if ('file' in src) key = fromText(fs.readFileSync(src.file, 'utf8'));
  else if ('env' in src) {
    const v = process.env[src.env];
    if (!v) throw new Error(`Environment variable ${src.env} is not set`);
    key = fromText(v);
  } else throw new Error('Unknown key source');
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('Web Bot Auth keys must be Ed25519 private keys');
  return key;
}

export function signingKey(privateKey: KeyObject, validity: { notBefore?: number; expiresAt?: number } = {}): SigningKey {
  const publicKey = crypto.createPublicKey(privateKey);
  const raw = publicKey.export({ format: 'jwk' }) as { kty: 'OKP'; crv: 'Ed25519'; x: string };
  const keyid = jwkThumbprint(raw);
  const jwk: PublicJwk = { kty: 'OKP', crv: 'Ed25519', kid: keyid, x: raw.x, use: 'sig' };
  if (validity.notBefore !== undefined) jwk.nbf = validity.notBefore;
  if (validity.expiresAt !== undefined) jwk.exp = validity.expiresAt;
  return { privateKey, publicKey, keyid, jwk, ...validity };
}

export function generateSigningKey(validity: { notBefore?: number; expiresAt?: number } = {}): SigningKey {
  return signingKey(crypto.generateKeyPairSync('ed25519').privateKey, validity);
}

export function exportPrivatePem(key: SigningKey): string {
  return key.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
}

export function publicKeyFromJwk(jwk: { kty: string; crv?: string; x?: string }): KeyObject {
  return crypto.createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x } as any, format: 'jwk' });
}

// Rotation: publish old and new keys together, sign with the newest key that is currently valid
export class KeyRing {
  private keys: SigningKey[] = [];
  constructor(keys: SigningKey[] = []) { for (const k of keys) this.add(k); }

  add(key: SigningKey): void {
    if (!this.keys.some((k) => k.keyid === key.keyid)) this.keys.push(key);
  }

  remove(keyid: string): void { this.keys = this.keys.filter((k) => k.keyid !== keyid); }

  // Keys still worth publishing (not yet expired)
  published(nowSec = Math.floor(Date.now() / 1000)): SigningKey[] {
    return this.keys.filter((k) => k.expiresAt === undefined || k.expiresAt > nowSec);
  }

  active(nowSec = Math.floor(Date.now() / 1000)): SigningKey {
    const usable = this.published(nowSec).filter((k) => k.notBefore === undefined || k.notBefore <= nowSec);
    if (!usable.length) throw new Error('No Web Bot Auth key is currently valid');
    return usable.reduce((a, b) => ((b.notBefore ?? 0) >= (a.notBefore ?? 0) ? b : a));
  }

  find(keyid: string): SigningKey | undefined { return this.keys.find((k) => k.keyid === keyid); }
}
