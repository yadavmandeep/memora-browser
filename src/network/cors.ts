import { createHash } from 'node:crypto';

// CORS (Fetch Standard) for what page code requests: a page reads the answers of another origin only if that origin
// allows it. NetworkFetcher.pageFetch() applies these rules.

// Set by the engine in a request's init. Page code cannot get hold of the symbol
export const ENGINE = Symbol('engine request');
export interface EngineRequest {
  // Scripts of other origins a page may run but not read (importScripts)
  unchecked?: boolean;
  // Headers of the engine's own, which need no permission from the server (EventSource)
  headers?: Record<string, string>;
}

const SAFE_TYPES = /^(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)$/i;

export const isSafeContentType = (value: string): boolean => SAFE_TYPES.test(value.split(';')[0].trim());

function isSafeHeader(name: string, value: string): boolean {
  if (value.length > 128) return false;
  switch (name) {
    case 'accept': return !/[\x00-\x08\x0a-\x1f"():<>?@[\\\]{}\x7f]/.test(value);
    case 'accept-language': case 'content-language': return /^[\w *,\-.;=]*$/.test(value);
    case 'content-type': return isSafeContentType(value) && !/[\x00-\x08\x0a-\x1f"():<>?@[\\\]{}\x7f]/.test(value.replace(/boundary="[^"]*"/i, ''));
    case 'range': return /^bytes=\d+-\d*$/.test(value);
    default: return false;
  }
}

// Names of the headers a server must allow first, sorted
export function unsafeHeaders(headers: Record<string, string>): string[] {
  return Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]).filter(([k, v]) => !isSafeHeader(k, v)).map(([k]) => k).sort();
}

export const isSafeMethod = (method: string): boolean => method === 'GET' || method === 'HEAD' || method === 'POST';

// Headers page code cannot set
export function isForbiddenHeader(name: string): boolean {
  return /^(accept-charset|accept-encoding|access-control-request-.*|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|referer|set-cookie|te|trailer|transfer-encoding|upgrade|via|proxy-.*|sec-.*)$/i.test(name);
}

type HeadersLike = { get(name: string): string | null };
const listOf = (headers: HeadersLike, name: string): string[] => (headers.get(name) ?? '').split(',').map(s => s.trim()).filter(Boolean);

// Why the page may not read a response; null when it may
export function corsFailure(headers: HeadersLike, origin: string, credentials: boolean): string | null {
  const allowed = headers.get('access-control-allow-origin')?.trim();
  if (!allowed) return "No 'Access-Control-Allow-Origin' header is present on the requested resource.";
  if (allowed === '*') return credentials ? "The 'Access-Control-Allow-Origin' header must not be '*' when the request's credentials mode is 'include'." : null;
  if (allowed !== origin) return `The 'Access-Control-Allow-Origin' header has a value '${allowed}' that is not equal to the supplied origin.`;
  if (credentials && headers.get('access-control-allow-credentials')?.trim() !== 'true') return "The 'Access-Control-Allow-Credentials' header must be 'true' when the request's credentials mode is 'include'.";
  return null;
}

// What a preflight answer allows
export function preflightFailure(status: number, headers: HeadersLike, origin: string, credentials: boolean, method: string, names: string[]): string | null {
  const refused = corsFailure(headers, origin, credentials);
  if (refused) return `Response to preflight request doesn't pass access control check: ${refused}`;
  if (status < 200 || status > 299) return "Response to preflight request doesn't pass access control check: It does not have HTTP ok status.";
  const methods = listOf(headers, 'access-control-allow-methods');
  if (!isSafeMethod(method) && !methods.includes(method) && (credentials || !methods.includes('*'))) return `Method ${method} is not allowed by Access-Control-Allow-Methods in preflight response.`;
  const allowed = listOf(headers, 'access-control-allow-headers').map(h => h.toLowerCase());
  const any = !credentials && allowed.includes('*');
  // Authorization has to be named, "*" does not cover it
  const missing = names.find(n => !allowed.includes(n) && (!any || n === 'authorization'));
  return missing ? `Request header field ${missing} is not allowed by Access-Control-Allow-Headers in preflight response.` : null;
}

// Preflight answers, kept as long as the server says
export class PreflightCache {
  private readonly entries = new Map<string, number>();
  has(key: string): boolean {
    const until = this.entries.get(key);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.entries.delete(key);
    return false;
  }
  store(key: string, headers: HeadersLike): void {
    const value = headers.get('access-control-max-age');
    // 5 seconds without the header, two hours at most, as in Chrome
    const seconds = value !== null && /^-?\d+$/.test(value.trim()) ? Math.min(Number(value), 7200) : 5;
    if (seconds <= 0) return;
    if (this.entries.size >= 1000) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, Date.now() + seconds * 1000);
  }
}

const READABLE = new Set(['cache-control', 'content-language', 'content-length', 'content-type', 'expires', 'last-modified', 'pragma']);
export const NULL_BODY = new Set([101, 103, 204, 205, 304]);

const describe = (resp: any, props: Record<string, unknown>): any => {
  for (const [key, value] of Object.entries(props)) Object.defineProperty(resp, key, { value, configurable: true });
  const { clone } = resp;
  // A copy of the response says the same about itself
  Object.defineProperty(resp, 'clone', { value: () => describe(clone.call(resp), props), configurable: true });
  return resp;
};

// A response as the page sees it: of another origin only the headers the server exposes, and never Set-Cookie.
// Without a type (no rules between origins) it stays as it is
export function pageResponse(resp: any, { type, credentials, ...props }: { url: string; redirected: boolean; type?: 'basic' | 'cors'; credentials: boolean }): any {
  if (!type) return describe(resp, props);
  if (type === 'basic' && !resp.headers.has('set-cookie')) return describe(resp, { ...props, type });
  const exposed = listOf(resp.headers, 'access-control-expose-headers').map(h => h.toLowerCase());
  const all = !credentials && exposed.includes('*');
  const headers = [...resp.headers].filter(([k]: [string]) => !/^set-cookie2?$/i.test(k) && (type === 'basic' || all || READABLE.has(k.toLowerCase()) || exposed.includes(k.toLowerCase())));
  const out = new resp.constructor(NULL_BODY.has(resp.status) ? null : resp.body, { status: resp.status, statusText: resp.statusText, headers });
  return describe(out, { ...props, type });
}

// mode 'no-cors' and redirect 'manual': the page learns nothing but that there was an answer
export function opaqueResponse(resp: any, type: 'opaque' | 'opaqueredirect', url = ''): any {
  return describe(new resp.constructor(null), { type, url, status: 0, statusText: '', ok: false, redirected: false });
}

// Marks the error of a request blocked here, so that EventSource does not try again
export const BLOCKED = Symbol('blocked by CORS');

// Subresource Integrity: whether the bytes match the strongest hashes given
export function matchesIntegrity(bytes: Uint8Array, integrity: string): boolean {
  const hashes = [...integrity.matchAll(/(?:^|\s)sha(256|384|512)-([A-Za-z0-9+/_-]+=*)/g)];
  if (!hashes.length) return true;
  const best = hashes.map(h => h[1]).sort().pop()!;
  const digest = createHash(`sha${best}`).update(bytes).digest('base64');
  return hashes.some(h => h[1] === best && h[2].replace(/-/g, '+').replace(/_/g, '/') === digest);
}
