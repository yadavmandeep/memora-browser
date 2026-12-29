// Network log, request mocking and HAR 1.2 export for agents (memora_network), shared by both engines.
// The native engine feeds it from NetworkFetcher; the Chrome engine from Playwright's request events and
// a context route for mocks. Credential headers are redacted on the way out unless asked otherwise.
import { urlMatcher } from '../engine/chrome-helpers.js';
import { ORBIS_VERSION } from '../version.js';
import { SecretSet } from './secrets.js';

// Marks what navigator.sendBeacon() sends (analytics) in a request's init; logged as "other", like Chrome's "ping"
export const BEACON = Symbol('beacon');
export type ResourceType = 'document' | 'subdocument' | 'script' | 'stylesheet' | 'image' | 'font' | 'media' | 'fetch' | 'xhr' | 'websocket' | 'other';

export interface NetworkTiming {
  blocked?: number; dns?: number; connect?: number; ssl?: number; send?: number; wait?: number; receive?: number;
}

export interface NetworkEntry {
  id: number;
  method: string;
  url: string;
  resourceType: ResourceType;
  requestHeaders: Record<string, string>;
  requestBody?: string;
  status: number;           // 0 while pending or when the request failed
  statusText: string;
  responseHeaders: Record<string, string>;
  mimeType: string;
  size: number;             // response body bytes (-1 when unknown)
  startedAt: number;        // epoch ms
  durationMs: number;       // -1 while pending
  timing?: NetworkTiming;
  failed?: string;
  mocked?: boolean;
  // Response body: kept by the native engine; the Chrome engine reads it on demand (HAR with bodies)
  body?: string | Uint8Array;
  loadBody?: () => Promise<Uint8Array | null>;
}

export interface MockSpec {
  urlPattern: string;       // glob (*), /regex/flags, or a substring
  method?: string;
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  contentType?: string;
  abort?: boolean | string; // true or a reason (Chrome error code name, e.g. "failed", "blockedbyclient")
}

export interface MockRule extends MockSpec {
  id: number;
  matches: (url: string) => boolean;
  hits: number;
}

export interface MockResponse { status: number; statusText: string; headers: Record<string, string>; body: string }

// Headers that carry credentials: redacted in logs and HAR unless includeSecrets is set
// (x402 payment payloads authorize a transfer, so they count as credentials too)
const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'payment-signature', 'x-payment']);

// The payment service's internal marker (see stripPriceHeaders) never leaves the process, even with includeSecrets
const INTERNAL_HEADERS = new Set(['x-orbis-pay-intent']);

export function redactHeaders(headers: Record<string, string>, includeSecrets = false): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase();
    if (INTERNAL_HEADERS.has(name)) continue;
    out[k] = !includeSecrets && SECRET_HEADERS.has(name) ? '[REDACTED]' : v;
  }
  return out;
}

const STATUS_TEXT: Record<number, string> = { 200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests', 500: 'Internal Server Error', 503: 'Service Unavailable' };

export class NetworkMonitor {
  public readonly entries: NetworkEntry[] = [];
  private readonly mocks: MockRule[] = [];
  private nextId = 1;
  private nextMock = 1;
  // Called when the mock list changes (the Chrome engine installs or removes its route)
  public onMocksChanged: (() => void) | null = null;
  // Values filled with fillSecret: never stored in an entry (URLs, request headers and bodies are redacted
  // as they are logged; response bodies when they are exported)
  public readonly secrets = new SecretSet();

  public redact(text: string): string {
    return this.secrets.redact(text);
  }

  private redactHeaderValues(h: Record<string, string>): Record<string, string> {
    if (!this.secrets.size) return { ...h };
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(h)) out[k] = this.secrets.redact(String(v));
    return out;
  }

  public start(req: { method: string; url: string; resourceType: ResourceType; headers?: Record<string, string>; body?: string }): NetworkEntry {
    const entry: NetworkEntry = {
      id: this.nextId++,
      method: req.method.toUpperCase(),
      url: this.secrets.redact(req.url),
      resourceType: req.resourceType,
      requestHeaders: this.redactHeaderValues(req.headers || {}),
      ...(req.body !== undefined ? { requestBody: this.secrets.redact(req.body) } : {}),
      status: 0,
      statusText: '',
      responseHeaders: {},
      mimeType: '',
      size: -1,
      startedAt: Date.now(),
      durationMs: -1,
    };
    this.entries.push(entry);
    return entry;
  }

  public finish(entry: NetworkEntry, res: { status: number; statusText?: string; headers: Record<string, string>; body?: string | Uint8Array; size?: number; url?: string; mocked?: boolean; timing?: NetworkTiming }): void {
    entry.status = res.status;
    entry.statusText = res.statusText || STATUS_TEXT[res.status] || '';
    entry.responseHeaders = lowerKeys(res.headers);
    entry.mimeType = (entry.responseHeaders['content-type'] || '').split(';')[0].trim();
    if (res.url) entry.url = this.secrets.redact(res.url);
    if (res.body !== undefined) entry.body = res.body;
    entry.size = res.size ?? (res.body === undefined ? -1 : typeof res.body === 'string' ? Buffer.byteLength(res.body) : res.body.byteLength);
    entry.durationMs = Date.now() - entry.startedAt;
    if (res.timing) entry.timing = res.timing;
    if (res.mocked) entry.mocked = true;
  }

  public fail(entry: NetworkEntry, error: string): void {
    entry.failed = error;
    entry.durationMs = Date.now() - entry.startedAt;
  }

  public clear(): void {
    this.entries.length = 0;
  }

  public addMock(spec: MockSpec): MockRule {
    if (!spec.urlPattern) throw new Error('"urlPattern" is required (glob like "**/api/*", /regex/ or a substring)');
    const rule: MockRule = { ...spec, id: this.nextMock++, matches: urlMatcher(spec.urlPattern), hits: 0 };
    this.mocks.push(rule);
    this.onMocksChanged?.();
    return rule;
  }

  // Removes the rules for a pattern, or all of them; returns how many were removed
  public removeMocks(urlPattern?: string): number {
    const before = this.mocks.length;
    for (let i = this.mocks.length - 1; i >= 0; i--) {
      if (urlPattern === undefined || this.mocks[i].urlPattern === urlPattern) this.mocks.splice(i, 1);
    }
    if (before !== this.mocks.length) this.onMocksChanged?.();
    return before - this.mocks.length;
  }

  public listMocks(): MockRule[] {
    return [...this.mocks];
  }

  public get hasMocks(): boolean {
    return this.mocks.length > 0;
  }

  // The most recently added rule that matches wins
  public findMock(url: string, method: string): MockRule | null {
    for (let i = this.mocks.length - 1; i >= 0; i--) {
      const m = this.mocks[i];
      if (m.method && m.method.toUpperCase() !== method.toUpperCase()) continue;
      if (m.matches(url)) return m;
    }
    return null;
  }

  // The response a fulfilling rule gives (headers lower-cased, content-type defaulted)
  public static responseOf(rule: MockRule): MockResponse {
    const headers = lowerKeys(rule.headers || {});
    if (rule.contentType) headers['content-type'] = rule.contentType;
    if (!headers['content-type']) headers['content-type'] = guessContentType(rule.body ?? '');
    const status = rule.status ?? 200;
    return { status, statusText: STATUS_TEXT[status] || '', headers, body: rule.body ?? '' };
  }

  public filtered(filter?: string): NetworkEntry[] {
    if (!filter) return [...this.entries];
    const f = filter.toLowerCase();
    // "/regex/flags"; a path like "/api/data" is not a regex (invalid flags), so it stays a substring
    const re = /^\/(.+)\/([dgimsuvy]*)$/s.exec(filter);
    let rx: RegExp | null = null;
    if (re) { try { rx = new RegExp(re[1], re[2]); } catch { rx = null; } }
    return this.entries.filter((e) => rx
      ? rx.test(e.url)
      : e.url.toLowerCase().includes(f) || e.method.toLowerCase() === f || e.resourceType === f || String(e.status) === f || (f === 'failed' && !!e.failed) || (f === 'mocked' && !!e.mocked));
  }
}

function lowerKeys(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v);
  return out;
}

function guessContentType(body: string): string {
  const t = body.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) return 'application/json';
  if (t.startsWith('<')) return 'text/html; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

export function formatEntries(entries: NetworkEntry[], includeSecrets = false, withHeaders = true): string {
  if (!entries.length) return 'No network requests recorded.';
  return entries.map((e) => {
    const status = e.failed ? `FAILED (${e.failed})` : e.status ? `${e.status}${e.statusText ? ' ' + e.statusText : ''}` : 'pending';
    const size = e.size >= 0 ? `${e.size} B` : '? B';
    const time = e.durationMs >= 0 ? `${e.durationMs} ms` : '…';
    const lines = [`#${e.id} ${e.method} ${e.url} -> ${status} | ${e.resourceType} | ${e.mimeType || '-'} | ${size} | ${time}${e.mocked ? ' | MOCKED' : ''}`];
    if (withHeaders) {
      const rq = redactHeaders(e.requestHeaders, includeSecrets);
      const rs = redactHeaders(e.responseHeaders, includeSecrets);
      if (Object.keys(rq).length) lines.push('  request: ' + Object.entries(rq).map(([k, v]) => `${k}: ${v}`).join('; '));
      if (Object.keys(rs).length) lines.push('  response: ' + Object.entries(rs).map(([k, v]) => `${k}: ${v}`).join('; '));
    }
    return lines.join('\n');
  }).join('\n');
}

const TEXTUAL = /^(text\/|application\/(json|javascript|xml|xhtml\+xml|x-www-form-urlencoded|ld\+json|[\w.+-]*\+json|[\w.+-]*\+xml)|image\/svg\+xml)/i;

// HAR 1.2 (http://www.softwareishard.com/blog/har-12-spec/)
// redact: applied to textual response bodies (a page can echo a filled secret back)
export async function toHar(entries: NetworkEntry[], opts: { includeBodies?: boolean; includeSecrets?: boolean; pageUrl?: string; pageTitle?: string; redact?: (s: string) => string } = {}): Promise<object> {
  const redact = opts.redact ?? ((s: string) => s);
  const pageId = 'page_1';
  const started = entries.length ? Math.min(...entries.map((e) => e.startedAt)) : Date.now();
  const harEntries = [];
  for (const e of entries) {
    const reqHeaders = redactHeaders(e.requestHeaders, opts.includeSecrets);
    const resHeaders = redactHeaders(e.responseHeaders, opts.includeSecrets);
    let url: URL | null = null;
    try { url = new URL(e.url); } catch { /* data: or invalid */ }
    const content: Record<string, unknown> = { size: Math.max(0, e.size), mimeType: e.mimeType || 'x-unknown' };
    if (opts.includeBodies && !e.failed) {
      let body: string | Uint8Array | null | undefined = e.body;
      if (body === undefined && e.loadBody) body = await e.loadBody().catch(() => null);
      if (body !== undefined && body !== null) {
        if (typeof body === 'string') content.text = redact(body);
        else if (TEXTUAL.test(e.mimeType)) content.text = redact(Buffer.from(body).toString('utf8'));
        else { content.text = Buffer.from(body).toString('base64'); content.encoding = 'base64'; }
      }
    }
    const t = e.timing || {};
    const wait = t.wait ?? Math.max(0, e.durationMs);
    harEntries.push({
      pageref: pageId,
      startedDateTime: new Date(e.startedAt).toISOString(),
      time: Math.max(0, e.durationMs),
      request: {
        method: e.method,
        url: e.url,
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: Object.entries(reqHeaders).map(([name, value]) => ({ name, value })),
        queryString: url ? [...url.searchParams].map(([name, value]) => ({ name, value })) : [],
        // Request bodies (form posts can carry passwords) only when bodies were asked for
        ...(e.requestBody !== undefined ? { postData: { mimeType: e.requestHeaders['content-type'] || e.requestHeaders['Content-Type'] || 'application/octet-stream', text: opts.includeBodies ? e.requestBody : '' } } : {}),
        headersSize: -1,
        bodySize: e.requestBody !== undefined ? Buffer.byteLength(e.requestBody) : 0,
      },
      response: {
        status: e.status,
        statusText: e.failed ? e.failed : e.statusText,
        httpVersion: 'HTTP/1.1',
        cookies: [],
        headers: Object.entries(resHeaders).map(([name, value]) => ({ name, value })),
        content,
        redirectURL: e.responseHeaders['location'] || '',
        headersSize: -1,
        bodySize: e.size,
        ...(e.failed ? { _error: e.failed } : {}),
      },
      cache: {},
      timings: { blocked: t.blocked ?? -1, dns: t.dns ?? -1, connect: t.connect ?? -1, ssl: t.ssl ?? -1, send: t.send ?? 0, wait, receive: t.receive ?? 0 },
      _resourceType: e.resourceType,
      ...(e.mocked ? { _mocked: true } : {}),
    });
  }
  return {
    log: {
      version: '1.2',
      creator: { name: 'Orbis by Memora', version: ORBIS_VERSION },
      pages: [{ startedDateTime: new Date(started).toISOString(), id: pageId, title: opts.pageTitle || opts.pageUrl || '', pageTimings: {} }],
      entries: harEntries,
    },
  };
}
