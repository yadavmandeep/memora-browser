// Web Bot Auth: RFC 9421 HTTP Message Signatures for automated traffic, per
// draft-ietf-webbotauth-httpsig-protocol-01 (Oct 2026). Requests carry a Signature-Agent dictionary
// pointing at a key directory, and an Ed25519 signature over at least @authority and that member,
// tagged "web-bot-auth", keyed by the JWK thumbprint.
import crypto, { type KeyObject } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  type Dictionary, type Item, type InnerList, type Params, SfToken,
  isInnerList, paramValue, parseDictionary, parseItem, serializeInnerList, serializeMember,
} from './structured-fields.js';
import { KeyRing, type KeySource, type PublicJwk, type SigningKey, generateSigningKey, loadPrivateKey, publicKeyFromJwk, signingKey } from './keys.js';

export const WEB_BOT_AUTH_TAG = 'web-bot-auth';
export const DIRECTORY_TAG = 'http-message-signatures-directory';
export const DIRECTORY_PATH = '/.well-known/http-message-signatures-directory';
export const DIRECTORY_MEDIA_TYPE = 'application/http-message-signatures-directory+json';
// Cloudflare pay-per-crawl requires its price headers to be covered by the signature
export const PRICE_HEADERS = ['crawler-exact-price', 'crawler-max-price'];

// A price header commits the operator to a charge, and the signature makes it binding. Only the payment
// service (after the payment policy and a person's approval) may send one: it marks that request with this
// per-process secret, which page scripts and emulation headers cannot know. Every other request loses its
// price headers before it is signed (stripPriceHeaders), so a page cannot spend the operator's money.
export const PAY_INTENT_HEADER = 'x-orbis-pay-intent';
const PAY_INTENT = crypto.randomBytes(16).toString('hex');

export function payIntentHeader(): Record<string, string> {
  return { [PAY_INTENT_HEADER]: PAY_INTENT };
}

// Removes the marker, and the price headers unless the marker is the payment service's
export function stripPriceHeaders(headers: Record<string, string>): void {
  let intended = false;
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() !== PAY_INTENT_HEADER) continue;
    const v = Buffer.from(String(headers[k]));
    const want = Buffer.from(PAY_INTENT);
    intended = v.length === want.length && crypto.timingSafeEqual(v, want);
    delete headers[k];
  }
  if (!intended) for (const k of Object.keys(headers)) if (PRICE_HEADERS.includes(k.toLowerCase())) delete headers[k];
}

export type HeaderBag = Record<string, string | string[] | number | undefined> | Headers;

export interface SignableRequest {
  method: string;
  url: string;
  headers?: HeaderBag;
}

// "@authority", "@method", "content-digest", { name: 'signature-agent', key: 'sig1' }, { name: '@authority', req: true }
export type ComponentId = string | { name: string; key?: string; req?: boolean };

function headerMap(h: HeaderBag | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!h) return out;
  const entries: Array<[string, unknown]> = [];
  if (typeof (h as Headers).forEach === 'function' && typeof (h as Headers).get === 'function') (h as Headers).forEach((v, k) => entries.push([k, v]));
  else entries.push(...Object.entries(h));
  for (const [k, v] of entries) {
    if (v === undefined) continue;
    const name = k.toLowerCase();
    const vals = (Array.isArray(v) ? v : [v]).map((x) => String(x).trim().replace(/\s*\r?\n\s*/g, ' '));
    out.set(name, out.has(name) ? `${out.get(name)}, ${vals.join(', ')}` : vals.join(', '));
  }
  return out;
}

function componentItem(c: ComponentId): Item {
  if (typeof c === 'string') return { value: c, params: [] };
  const params: Params = [];
  if (c.key !== undefined) params.push(['key', c.key]);
  if (c.req) params.push(['req', true]);
  return { value: c.name, params };
}

interface MessageView { method: string; url: URL; headers: Map<string, string> }

function derive(item: Item, msg: MessageView, request?: MessageView): string {
  const name = String(item.value);
  const req = paramValue(item.params, 'req') === true;
  const m = req ? request : msg;
  if (!m) throw new Error(`Component ${name};req needs the request`);
  switch (name) {
    case '@authority': return m.url.host.toLowerCase();
    case '@method': return m.method.toUpperCase();
    case '@scheme': return m.url.protocol.replace(':', '').toLowerCase();
    case '@target-uri': return m.url.href;
    case '@request-target': return m.url.pathname + m.url.search;
    case '@path': return m.url.pathname || '/';
    case '@query': return m.url.search || '?';
    case '@query-param': {
      const pname = paramValue(item.params, 'name');
      if (typeof pname !== 'string') throw new Error('@query-param needs a name parameter');
      const v = m.url.searchParams.get(pname);
      if (v === null) throw new Error(`Query parameter ${pname} is missing`);
      return encodeURIComponent(v);
    }
  }
  if (name.startsWith('@')) throw new Error(`Unsupported derived component ${name}`);
  const raw = m.headers.get(name);
  if (raw === undefined) throw new Error(`Covered header ${name} is missing`);
  const key = paramValue(item.params, 'key');
  if (typeof key === 'string') {
    const dict = parseDictionary(raw);
    const member = dict.get(key);
    if (!member) throw new Error(`Covered dictionary member ${name};key=${key} is missing`);
    return serializeMember(member);
  }
  return raw;
}

// RFC 9421 §2.5 signature base
export function signatureBase(params: InnerList, msg: MessageView, request?: MessageView): string {
  const lines: string[] = [];
  for (const item of params.items) {
    const id = serializeInnerList({ items: [item], params: [] }).slice(1, -1);
    lines.push(`${id}: ${derive(item, msg, request)}`);
  }
  lines.push(`"@signature-params": ${serializeInnerList(params)}`);
  return lines.join('\n');
}

function view(r: SignableRequest): MessageView {
  return { method: r.method || 'GET', url: new URL(r.url), headers: headerMap(r.headers) };
}

// ── Signing ──────────────────────────────────────────────────────────────────

export interface RequestSignerOptions {
  // Key material: a key ring (rotation), one key, or a source to load. Default: ORBIS_WBA_KEY / ORBIS_WBA_KEY_FILE, else a fresh key.
  keys?: KeyRing | SigningKey | KeySource;
  // https URI of the key directory (or Signature Agent Card) announced in Signature-Agent
  signatureAgent?: string;
  label?: string;                       // signature label, default "sig1"
  extraComponents?: ComponentId[];      // e.g. '@method', '@path', '@target-uri'
  coverHeaders?: string[];              // covered when present on the request (default: the pay-per-crawl price headers)
  validitySec?: number;                 // expires - created (draft recommends no more than 24h); default 300
  nonce?: boolean | (() => string);     // default: 64 random bytes, base64
  now?: () => number;                   // unix seconds (tests)
}

export type RequestSigner = ((req: SignableRequest) => Record<string, string>) & { keyRing: KeyRing; signatureAgent?: string };

export function resolveKeyRing(keys: RequestSignerOptions['keys']): KeyRing {
  if (keys instanceof KeyRing) return keys;
  if (keys && (keys as SigningKey).keyid && (keys as SigningKey).privateKey) return new KeyRing([keys as SigningKey]);
  if (keys) return new KeyRing([signingKey(loadPrivateKey(keys as KeySource))]);
  if (process.env.ORBIS_WBA_KEY) return new KeyRing([signingKey(loadPrivateKey({ env: 'ORBIS_WBA_KEY' }))]);
  if (process.env.ORBIS_WBA_KEY_FILE) return new KeyRing([signingKey(loadPrivateKey({ file: process.env.ORBIS_WBA_KEY_FILE }))]);
  return new KeyRing([generateSigningKey()]);
}

export function createRequestSigner(opts: RequestSignerOptions = {}): RequestSigner {
  const ring = resolveKeyRing(opts.keys);
  const label = opts.label || 'sig1';
  if (!/^[a-z*][a-z0-9_\-.*]*$/.test(label)) throw new Error(`Invalid signature label ${label}`);
  if (opts.signatureAgent) {
    const u = new URL(opts.signatureAgent);
    if (u.protocol !== 'https:') throw new Error('Signature-Agent must be an https URI');
  }
  const cover = (opts.coverHeaders ?? PRICE_HEADERS).map((h) => h.toLowerCase());
  const validity = opts.validitySec ?? 300;
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));

  const signer = ((req: SignableRequest): Record<string, string> => {
    const created = now();
    const key = ring.active(created);
    const add: Record<string, string> = {};
    const reqHeaders = headerMap(req.headers);
    const components: ComponentId[] = ['@authority'];
    if (opts.signatureAgent) {
      // Keep members other signers already put on the request, add ours under our label
      const existing = reqHeaders.get('signature-agent');
      const dict: Dictionary = existing ? parseDictionary(existing) : new Map();
      dict.set(label, { value: opts.signatureAgent, params: [] });
      add['Signature-Agent'] = [...dict].map(([k, m]) => `${k}=${serializeMember(m)}`).join(', ');
      reqHeaders.set('signature-agent', add['Signature-Agent']);
      components.push({ name: 'signature-agent', key: label });
    }
    for (const c of opts.extraComponents || []) components.push(c);
    for (const h of cover) if (reqHeaders.has(h)) components.push(h);

    const params: Params = [['created', created], ['keyid', key.keyid], ['alg', 'ed25519'], ['expires', created + validity]];
    if (opts.nonce !== false) params.push(['nonce', typeof opts.nonce === 'function' ? opts.nonce() : crypto.randomBytes(64).toString('base64')]);
    params.push(['tag', WEB_BOT_AUTH_TAG]);
    const inner: InnerList = { items: components.map(componentItem), params };
    const base = signatureBase(inner, { method: req.method || 'GET', url: new URL(req.url), headers: reqHeaders });
    const sig = crypto.sign(null, Buffer.from(base, 'utf8'), key.privateKey);
    add['Signature-Input'] = `${label}=${serializeInnerList(inner)}`;
    add['Signature'] = `${label}=:${sig.toString('base64')}:`;
    return add;
  }) as RequestSigner;
  signer.keyRing = ring;
  signer.signatureAgent = opts.signatureAgent;
  return signer;
}

// Low-level: sign any message with explicit parameters (tests, directory responses)
export function signMessage(
  key: SigningKey | KeyObject, label: string, components: ComponentId[], params: Params,
  msg: SignableRequest, request?: SignableRequest,
): { signatureInput: string; signature: string; base: string } {
  const priv = (key as SigningKey).privateKey ?? (key as KeyObject);
  const inner: InnerList = { items: components.map(componentItem), params };
  const base = signatureBase(inner, view(msg), request ? view(request) : undefined);
  const sig = crypto.sign(null, Buffer.from(base, 'utf8'), priv);
  return { signatureInput: `${label}=${serializeInnerList(inner)}`, signature: `${label}=:${sig.toString('base64')}:`, base };
}

// ── Verification ─────────────────────────────────────────────────────────────

export type KeyResolver = (keyid: string, agent?: string) => KeyObject | PublicJwk | undefined | Promise<KeyObject | PublicJwk | undefined>;

export interface VerifyOptions {
  keys: KeyResolver | PublicJwk[] | { keys: PublicJwk[] };
  tag?: string;                // default "web-bot-auth"
  now?: number;                // unix seconds
  clockSkewSec?: number;       // default 60
  requireExpires?: boolean;    // default true
  request?: SignableRequest;   // for ";req" components when verifying a response
}

export interface VerifyResult {
  ok: boolean;
  label?: string;
  keyid?: string;
  agent?: string;              // the Signature-Agent member the signature covers
  created?: number;
  expires?: number;
  covered?: string[];
  reason?: string;
}

function asResolver(keys: VerifyOptions['keys']): KeyResolver {
  if (typeof keys === 'function') return keys;
  const list = Array.isArray(keys) ? keys : keys.keys;
  return (kid) => list.find((k) => (k.kid ?? '') === kid) ?? list.find((k) => !k.kid && jwkThumbprintSafe(k) === kid);
}

function jwkThumbprintSafe(k: PublicJwk): string {
  return crypto.createHash('sha256').update(JSON.stringify({ crv: k.crv, kty: k.kty, x: k.x })).digest('base64url');
}

export async function verifyMessage(msg: SignableRequest, opts: VerifyOptions): Promise<VerifyResult> {
  const v = view(msg);
  const sigInput = v.headers.get('signature-input');
  const sigs = v.headers.get('signature');
  if (!sigInput || !sigs) return { ok: false, reason: 'no signature' };
  let inputs: Dictionary, values: Dictionary;
  try { inputs = parseDictionary(sigInput); values = parseDictionary(sigs); } catch (e: any) { return { ok: false, reason: e.message }; }
  const tag = opts.tag ?? WEB_BOT_AUTH_TAG;
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const skew = opts.clockSkewSec ?? 60;
  const resolve = asResolver(opts.keys);
  let last: VerifyResult = { ok: false, reason: `no signature tagged ${tag}` };

  for (const [label, member] of inputs) {
    if (!isInnerList(member) || paramValue(member.params, 'tag') !== tag) continue;
    const created = paramValue(member.params, 'created');
    const expires = paramValue(member.params, 'expires');
    const keyid = paramValue(member.params, 'keyid');
    const alg = paramValue(member.params, 'alg');
    const covered = member.items.map((i) => String(i.value));
    const fail = (reason: string): VerifyResult => ({ ok: false, label, keyid: typeof keyid === 'string' ? keyid : undefined, covered, reason });
    if (typeof keyid !== 'string') { last = fail('keyid missing'); continue; }
    if (alg !== undefined && alg !== 'ed25519') { last = fail(`unsupported alg ${String(alg)}`); continue; }
    if (typeof created !== 'number') { last = fail('created missing'); continue; }
    if (created > now + skew) { last = fail('created is in the future'); continue; }
    if (typeof expires !== 'number') { if (opts.requireExpires !== false) { last = fail('expires missing'); continue; } }
    else if (expires < now - skew) { last = fail('signature expired'); continue; }
    if (tag === WEB_BOT_AUTH_TAG && !covered.includes('@authority') && !covered.includes('@target-uri')) { last = fail('neither @authority nor @target-uri is covered'); continue; }

    // The Signature-Agent member for this label, when present, must be covered (§5.2.1)
    let agent: string | undefined;
    const sa = v.headers.get('signature-agent');
    if (tag === WEB_BOT_AUTH_TAG && sa) {
      const coveredAgent = member.items.find((i) => i.value === 'signature-agent');
      if (!coveredAgent) { last = fail('Signature-Agent present but not covered'); continue; }
      const mkey = paramValue(coveredAgent.params, 'key');
      try {
        if (typeof mkey === 'string') {
          const m = parseDictionary(sa).get(mkey);
          if (m && !isInnerList(m) && typeof m.value === 'string' && !m.params.length) agent = m.value;
        } else {
          const it = parseItem(sa); // legacy sf-string form
          if (typeof it.value === 'string') agent = it.value;
        }
      } catch { /* malformed: verification of the base below still decides */ }
    }

    const sigMember = values.get(label);
    if (!sigMember || isInnerList(sigMember) || !(sigMember.value instanceof Uint8Array)) { last = fail('Signature value missing'); continue; }
    let base: string;
    try { base = signatureBase(member, v, opts.request ? view(opts.request) : undefined); } catch (e: any) { last = fail(e.message); continue; }
    const k = await resolve(keyid, agent);
    if (!k) { last = fail('unknown keyid'); continue; }
    const pub = (k as KeyObject).type ? (k as KeyObject) : publicKeyFromJwk(k as PublicJwk);
    const ok = crypto.verify(null, Buffer.from(base, 'utf8'), pub, Buffer.from(sigMember.value));
    if (!ok) { last = fail('bad signature'); continue; }
    return { ok: true, label, keyid, agent, created, expires: typeof expires === 'number' ? expires : undefined, covered };
  }
  return last;
}

export const verifyRequest = verifyMessage;

// ── Key directory ────────────────────────────────────────────────────────────

export function directoryDocument(ring: KeyRing, nowSec?: number): { keys: PublicJwk[] } {
  return { keys: ring.published(nowSec).map((k) => ({ ...k.jwk })) };
}

export function contentDigest(body: string | Uint8Array): string {
  return `sha-256=:${crypto.createHash('sha256').update(body).digest('base64')}:`;
}

export interface SignedDirectory {
  body: string;
  headers: Record<string, string>;
}

// The directory response with one possession-proof signature per key (§5.5.1, Appendix B)
export function signedDirectoryResponse(ring: KeyRing, authority: string, opts: { now?: number; validitySec?: number; body?: string } = {}): SignedDirectory {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const body = opts.body ?? JSON.stringify(directoryDocument(ring, now));
  const digest = contentDigest(body);
  const keys = ring.published(now);
  const inputs: string[] = [];
  const sigs: string[] = [];
  keys.forEach((k, i) => {
    const label = i === 0 ? 'binding' : `binding${i}`;
    const r = signMessage(k, label, [{ name: '@authority', req: true }, 'content-digest'],
      [['created', now], ['expires', now + (opts.validitySec ?? 86400)], ['keyid', k.keyid], ['tag', DIRECTORY_TAG]],
      { method: 'GET', url: 'https://placeholder.invalid/', headers: { 'content-digest': digest } },
      { method: 'GET', url: `https://${authority}${DIRECTORY_PATH}` });
    inputs.push(r.signatureInput);
    sigs.push(r.signature);
  });
  const headers: Record<string, string> = {
    'Content-Type': DIRECTORY_MEDIA_TYPE,
    'Cache-Control': 'max-age=86400',
    'Content-Digest': digest,
  };
  if (inputs.length) { headers['Signature-Input'] = inputs.join(', '); headers['Signature'] = sigs.join(', '); }
  return { body, headers };
}

// A node:http handler that serves the directory; returns false for other paths so it can be chained
export function createDirectoryHandler(ring: KeyRing, opts: { validitySec?: number } = {}) {
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const url = new URL(req.url || '/', 'http://x');
    if (url.pathname !== DIRECTORY_PATH) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return true;
    }
    const authority = String(req.headers.host || 'localhost').toLowerCase();
    const { body, headers } = signedDirectoryResponse(ring, authority, opts);
    res.writeHead(200, { ...headers, 'Content-Length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  };
}

// Fetches and checks a directory: only keys with a valid possession proof are returned (§5.5.1 SHOULD)
export async function fetchDirectory(directoryUrl: string, opts: { now?: number; requireProof?: boolean; fetchImpl?: typeof fetch } = {}): Promise<PublicJwk[]> {
  const url = new URL(directoryUrl);
  if (url.pathname === '/' || url.pathname === '') url.pathname = DIRECTORY_PATH;
  const res = await (opts.fetchImpl ?? fetch)(url, { headers: { Accept: DIRECTORY_MEDIA_TYPE } });
  if (res.status !== 200) throw new Error(`Directory ${url.href} answered ${res.status}`);
  const body = await res.text();
  const doc = JSON.parse(body) as { keys?: PublicJwk[] };
  const keys = (doc.keys || []).filter((k) => k.kty === 'OKP' && k.crv === 'Ed25519' && typeof k.x === 'string');
  if (opts.requireProof === false) return keys;
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => { headers[k] = v; });
  if (headers['content-digest'] !== contentDigest(body)) return [];
  const proven: PublicJwk[] = [];
  for (const k of keys) {
    const r = await verifyMessage({ method: 'GET', url: url.href, headers }, {
      keys: [k], tag: DIRECTORY_TAG, now: opts.now, request: { method: 'GET', url: url.href },
    });
    if (r.ok) proven.push(k);
  }
  return proven;
}

export { SfToken };
