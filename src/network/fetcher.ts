import { fetch as undiciFetch, undiciFull } from './undici.js';
import { getStealthHeaders } from '../stealth/fingerprint.js';
import { NetworkOptions } from '../types/index.js';
import { DispatcherPool } from './proxy.js';
import { plainGet, type PlainResponse } from './plain-get.js';
import { CookieJar, type CookieContext } from './cookie-jar.js';
import type { ChallengeSignal } from '../challenge/detector.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { localSchemeOf, assertNavigableUrl } from './local-urls.js';
import { mimeTypeFor } from '../engine/files.js';
import { BEACON, NetworkMonitor, type NetworkEntry } from './network-log.js';
import { resourceCacheOf } from './resource-cache.js';
import { decodeHtml, decodeText } from './charset.js';
import { stripPriceHeaders } from '../auth/web-bot-auth.js';
import { fetchSite, isCrossSite, isHttp, isTrustworthy, originOfInitiator, parseReferrerPolicy, referrerFor, type Initiator } from './site.js';
import {
  BLOCKED, ENGINE, NULL_BODY, PreflightCache, corsFailure, isForbiddenHeader, isSafeContentType, isSafeMethod, matchesIntegrity,
  opaqueResponse, pageResponse, preflightFailure, unsafeHeaders, type EngineRequest,
} from './cors.js';

export interface FetchResponse {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  contentType: string;
  // Exact response bytes for non-HTML responses (PDF, Office files, images, ZIP, CSV...).
  // `body` is decoded text, which corrupts binary data; document extraction reads these bytes.
  rawBody?: Uint8Array;
  // Encoding an HTML body was read with (standard name, "utf-8")
  charset?: string;
}

function headersObject(h: { forEach(cb: (v: string, k: string) => void): void }): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => { out[k.toLowerCase()] = v; });
  return out;
}

// Replaces a header whatever its case
function setHeader(headers: Record<string, string>, name: string, value: string): void {
  for (const k of Object.keys(headers)) if (k !== name && k.toLowerCase() === name.toLowerCase()) delete headers[k];
  headers[name] = value;
}

const pickHeaders = (headers: Record<string, string>, names: RegExp): Record<string, string> => Object.fromEntries(Object.entries(headers).filter(([k]) => names.test(k)));

// fetch() upper-cases these only: "patch" stays "patch"
function normalizeMethod(method: unknown): string {
  const m = String(method ?? 'GET');
  return /^(get|head|post|put|delete|options)$/i.test(m) ? m.toUpperCase() : m;
}

// Sec-Fetch-Site covers the whole chain of redirects: the most distant site counts
const SITES = ['same-origin', 'same-site', 'cross-site'];
const widerSite = (a: string | undefined, b: string): string => (a !== undefined && SITES.indexOf(a) > SITES.indexOf(b) ? a : b);

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const preflights = new WeakMap<CookieJar, PreflightCache>();

// Web Bot Auth: replaces any signature headers with fresh ones for this exact request (method, URL and
// final headers), so a redirect hop to another authority is signed for that authority
export function signRequest(signer: NetworkOptions['requestSigner'], method: string, url: string, headers: Record<string, string>): void {
  // Price headers only from the payment service (see stripPriceHeaders), whether or not we sign
  stripPriceHeaders(headers);
  if (!signer || !/^https?:/i.test(url)) return;
  for (const k of Object.keys(headers)) if (/^signature(-input|-agent)?$/i.test(k)) delete headers[k];
  Object.assign(headers, signer({ method, url, headers }));
}

// HTML is the only type that never needs the raw bytes (it is parsed from `body`)
function isHtmlType(contentType: string): boolean {
  return /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType);
}

// %PDF- or PK\x03\x04 (ZIP / Office) behind a wrong text/html Content-Type
function hasBinaryMagic(buf: Uint8Array): boolean {
  return (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46)
    || (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04);
}

export interface RequestOptions {
  method?: string;
  // Binary bodies (multipart uploads) as bytes
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  timeoutMs?: number;
  // Subresource request (script, ...): fetch-style headers instead of navigation headers
  resource?: boolean;
  // Kind of subresource reported to interceptors and the network log (default Script)
  type?: 'Script' | 'Stylesheet';
  // Encoding of a subresource whose response declares none
  charset?: string;
  // Keep the exact response bytes (rawBody) whatever the Content-Type (downloads)
  raw?: boolean;
  // Iframe document: firewall domain rules treat it like a subresource (block list only), as Chrome does
  subframe?: boolean;
  // The page that asks for it (a link, a form, a frame, a script). Without it the request counts as the user's own
  initiator?: Initiator;
  // Resource the page may only use if its server allows that (modules, <script crossorigin>)
  cors?: 'anonymous' | 'use-credentials';
}

// Network side of device/locale emulation (NativeEngineAdapter.emulate)
export interface FetcherEmulation {
  userAgent?: string;
  acceptLanguage?: string;
  offline?: boolean;
  extraHTTPHeaders?: Record<string, string>;
}

// What Chrome reports when the network is unavailable
export const OFFLINE_ERROR = 'net::ERR_INTERNET_DISCONNECTED';

const MAX_REDIRECTS = 20;
const DEFAULT_MAX_RESPONSE_MB = 100;

// Request interception (CDP Fetch domain, Playwright route()). Off unless a CDP client enables it.
export interface InterceptedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  resourceType: 'Document' | 'Script' | 'Stylesheet' | 'Fetch';
  // Set by the interceptor: the id the client knows this request by
  networkId?: string;
}
export type InterceptDecision =
  | { action: 'continue'; url?: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array }
  | { action: 'fulfill'; status: number; headers: Record<string, string>; body: string }
  | { action: 'fail'; reason: string };
export interface RequestInterceptor {
  intercept(req: InterceptedRequest): Promise<InterceptDecision>;
  responded?(req: InterceptedRequest, res: { url: string; status: number; headers: Record<string, string> }): void;
  failed?(req: InterceptedRequest, error: string): void;
}

export class NetworkFetcher {
  public readonly cookieJar: CookieJar;
  public interceptor?: RequestInterceptor;
  // Network log and request mocking for agents (memora_network); shared by a tab's pages and frames
  public monitor?: NetworkMonitor;
  // The page or worker whose scripts and resources this fetcher loads. Without it nothing is checked between sites
  public context?: () => Initiator;
  private inFlightControllers: Set<AbortController> = new Set();
  private extraHeaders: Record<string, string> = {};
  private emulation: FetcherEmulation = {};
  private readonly options: NetworkOptions;
  private readonly pool: DispatcherPool;
  private readonly ownsPool: boolean;

  constructor(options: NetworkOptions = {}, pool?: DispatcherPool, cookieJar?: CookieJar) {
    this.options = options;
    this.pool = pool || new DispatcherPool(options);
    this.ownsPool = !pool;
    this.cookieJar = cookieJar || new CookieJar();
  }

  // Pauses further requests to the signal's host when it blocks; returns the pause in seconds
  public recordChallenge(signal: ChallengeSignal | null): number {
    return this.pool.cooldown.record(signal);
  }

  public setEmulation(emulation: FetcherEmulation): void {
    this.emulation = { ...emulation };
  }

  public getEmulation(): FetcherEmulation { return this.emulation; }

  public get offline(): boolean {
    return !!this.emulation.offline;
  }

  private assertOnline(url: string): void {
    if (this.emulation.offline) throw new Error(`${OFFLINE_ERROR} at ${url}`);
  }

  public setExtraHeaders(headers: Record<string, string>): void {
    this.extraHeaders = { ...this.extraHeaders, ...headers };
  }

  // `url`: the site the cookie belongs to. Without it the cookie is unscoped (sent everywhere, the pre-0.2.0 behaviour).
  public setCookie(name: string, value: string, url?: string): void {
    this.cookieJar.set(name, value, url);
  }

  public deleteCookie(name: string, url?: string): void {
    this.cookieJar.delete(name, url);
  }

  public clearCookies(): void {
    this.cookieJar.clear();
  }

  // name → value; with a URL only the cookies that site receives
  public dumpCookies(url?: string): Record<string, string> {
    return this.cookieJar.dump(url);
  }

  // A name → value map is scoped to `url`'s site
  public restoreCookies(cookies: Record<string, string>, url?: string): void {
    this.cookieJar.restore(cookies, url);
  }

  public getCookieHeader(url?: string, ctx?: CookieContext): string {
    return this.cookieJar.getCookieHeader(url, ctx);
  }

  public abortInFlight(): void {
    for (const ctrl of this.inFlightControllers) {
      try {
        ctrl.abort();
      } catch {}
    }
    this.inFlightControllers.clear();
  }

  private storeSetCookies(headers: { getSetCookie(): string[] } | any, url: string, ctx?: CookieContext): void {
    this.cookieJar.storeSetCookies(headers, url, { ctx });
  }

  // cookies false: none are sent
  private baseHeaders(navigation: boolean, url: string, cookies?: CookieContext | false): Record<string, string> {
    const headers: Record<string, string> = navigation
      ? { ...getStealthHeaders() }
      : { 'User-Agent': getStealthHeaders()['User-Agent'], 'Accept': '*/*' };
    const userAgent = this.emulation.userAgent || this.options.userAgent;
    if (userAgent) {
      headers['User-Agent'] = userAgent;
      // Client Hints describe Chrome 130; with a non-Chrome UA they would contradict it
      if (!/Chrome\//.test(userAgent)) {
        for (const h of Object.keys(headers)) if (/^sec-ch-ua/i.test(h)) delete headers[h];
      }
      if (this.emulation.userAgent && /Mobile/.test(userAgent) && headers['Sec-Ch-Ua-Mobile']) headers['Sec-Ch-Ua-Mobile'] = '?1';
    }
    if (this.emulation.acceptLanguage) headers['Accept-Language'] = this.emulation.acceptLanguage;
    // CLI headers win over script-set and emulation headers
    Object.assign(headers, this.extraHeaders, this.emulation.extraHTTPHeaders || {}, this.options.headers || {});
    const cookieHeader = cookies === false ? '' : this.getCookieHeader(url, cookies);
    if (cookieHeader) headers['Cookie'] = cookieHeader;
    return headers;
  }

  public async get(url: string, timeoutMs?: number): Promise<FetchResponse> {
    return this.request(url, { method: 'GET', timeoutMs });
  }

  // The response, ending with an error once its body is larger than allowed. A small compressed body can unpack to
  // gigabytes, so what counts is the unpacked size
  private limited(resp: any, url: string): any {
    const max = this.maxBytes();
    // An event stream has no end, and its reader keeps only the last event
    if (!max || !resp.body || /^\s*text\/event-stream/i.test(resp.headers.get('content-type') ?? '')) return resp;
    const length = Number(resp.headers.get('content-length') ?? NaN);
    if (length > max) {
      resp.body.cancel().catch(() => {});
      throw this.tooLarge(url);
    }
    if (length <= max && !resp.headers.get('content-encoding')) return resp;
    let size = 0;
    const tooLarge = () => this.tooLarge(url);
    const body = resp.body.pipeThrough(new TransformStream({
      transform(chunk: Uint8Array, controller) {
        size += chunk.byteLength;
        if (size > max) controller.error(tooLarge()); else controller.enqueue(chunk);
      },
    }));
    const out = new resp.constructor(body, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
    for (const key of ['url', 'redirected', 'type']) Object.defineProperty(out, key, { value: resp[key], configurable: true });
    return out;
  }

  private maxBytes(): number { return (this.options.maxResponseMb ?? DEFAULT_MAX_RESPONSE_MB) * 1024 * 1024; }
  private tooLarge(url: string): Error {
    return Object.assign(new Error(`Response is larger than ${this.maxBytes() / 1024 / 1024} MB (--max-response): ${url}`), { code: 'ERR_RESPONSE_TOO_LARGE' });
  }
  private async allBytes(resp: PlainResponse, url: string): Promise<Uint8Array> {
    const max = this.maxBytes();
    if (max && Number(resp.headers.get('content-length') ?? NaN) > max) {
      await resp.body.cancel();
      throw this.tooLarge(url);
    }
    return resp.bytes(max, () => this.tooLarge(url));
  }

  // Top-level navigation request. Redirects are followed manually so cookies set on
  // 3xx hops (typical login flows) are captured.
  public async request(url: string, opts: RequestOptions = {}): Promise<FetchResponse> {
    const timeoutMs = opts.timeoutMs ?? this.options.timeoutMs ?? 15000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    this.inFlightControllers.add(controller);

    let method = (opts.method || 'GET').toUpperCase();
    let body = opts.body;
    let currentUrl = url;
    let from = this.initiatorOf(opts);
    const origin = from ? originOfInitiator(from) : '';
    let sentOrigin = origin;
    let tainted = false;
    let site: string | undefined;
    let extra = opts.headers || {};

    // The intercepted request (CDP Fetch); its response is reported after the last redirect hop
    let intercepted: InterceptedRequest | undefined;
    try {
      if (!opts.resource && localSchemeOf(url)) return await this.localNavigation(url);
      this.assertOnline(url);
      let http1 = false;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        // Firewall domain rules: every hop, so an allowed site cannot redirect the agent somewhere blocked
        this.pool.domains?.assertAllowed(currentUrl, { navigation: !opts.resource && !opts.subframe });
        // --obey-robots: every hop, redirect targets included, is checked against its origin's robots.txt
        await this.pool.robots?.check(currentUrl);
        this.pool.cooldown.assertClear(currentUrl);
        if (opts.resource) {
          const isMedia = /\.(mp4|webm|ogg|mp3|wav|flac|aac|woff|woff2|ttf|eot|otf)(\?.*)?$/i.test(currentUrl);
          const isImage = /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif)(\?.*)?$/i.test(currentUrl);
          if (this.options.blockMedia && isMedia) {
            return { url: currentUrl, status: 204, statusText: 'No Content', headers: {}, body: '', contentType: 'text/plain' };
          }
          if ((this.options.blockImages || this.options.blockMedia) && isImage) {
            return { url: currentUrl, status: 204, statusText: 'No Content', headers: {}, body: '', contentType: 'image/gif' };
          }
          if (this.options.stripMode === 'invisible' && (/\.(css)(\?.*)?$/i.test(currentUrl) || isImage || isMedia)) {
            return { url: currentUrl, status: 204, statusText: 'No Content', headers: {}, body: '', contentType: 'text/plain' };
          }
        }
        tainted ||= !!from && !!opts.cors && new URL(currentUrl).origin !== origin;
        const cookies: CookieContext | undefined = from && { crossSite: isCrossSite(currentUrl, from), navigation: !opts.resource && !opts.subframe, method };
        const withCookies = !(tainted && opts.cors === 'anonymous');
        const headers = this.baseHeaders(!opts.resource, currentUrl, withCookies ? cookies : false);
        for (const [name, value] of Object.entries(extra)) setHeader(headers, name, value);
        if (body === undefined) delete headers['Content-Type'];
        const posts = method !== 'GET' && method !== 'HEAD';
        if (from) {
          site = widerSite(site, fetchSite(currentUrl, from));
          this.describeInitiator(headers, currentUrl, from, { origin: tainted || posts ? sentOrigin : undefined, site, dest: opts.subframe ? 'iframe' : opts.resource ? (opts.type === 'Stylesheet' ? 'style' : 'script') : undefined });
        } else if (opts.initiator && posts) {
          setHeader(headers, 'Origin', originOfInitiator(opts.initiator));
          setHeader(headers, 'Referer', opts.initiator.url);
        }

        if (this.interceptor && hop === 0) {
          // CDP postData is a string: bytes as latin1 keep offsets 1:1
          const postData = body === undefined || typeof body === 'string' ? body : Buffer.from(body).toString('latin1');
          intercepted = { url: currentUrl, method, headers: { ...headers }, body: postData, resourceType: opts.resource ? opts.type ?? 'Script' : 'Document' };
          const d = await this.interceptor.intercept(intercepted);
          if (d.action === 'fail') throw new Error(`net::ERR_${d.reason.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`);
          if (d.action === 'fulfill') {
            const h: Record<string, string> = {};
            for (const [k, v] of Object.entries(d.headers)) h[k.toLowerCase()] = v;
            this.storeSetCookies({ 'set-cookie': h['set-cookie'] ? h['set-cookie'].split('\n') : [] }, currentUrl, cookies);
            this.interceptor.responded?.(intercepted, { url: currentUrl, status: d.status, headers: h });
            return { url: currentUrl, status: d.status, statusText: '', headers: h, body: d.body, contentType: h['content-type'] || 'text/html' };
          }
          if (d.url && d.url !== currentUrl) currentUrl = d.url;
          if (d.method) method = d.method.toUpperCase();
          if (d.headers) {
            for (const k of Object.keys(headers)) delete headers[k];
            Object.assign(headers, d.headers);
          }
          if (d.body !== undefined && d.body !== intercepted.body) body = d.body;
        }

        // Agent network log / mocks (memora_network)
        const logged = this.monitor?.start({
          method, url: currentUrl, resourceType: opts.resource ? (opts.type === 'Stylesheet' ? 'stylesheet' : 'script') : opts.subframe ? 'subdocument' : 'document', headers,
          ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body: typeof body === 'string' ? body : Buffer.from(body).toString('latin1') } : {}),
        });
        const mock = this.monitor?.findMock(currentUrl, method);
        if (mock && logged) {
          mock.hits++;
          if (mock.abort) {
            const reason = `net::ERR_${String(mock.abort === true ? 'failed' : mock.abort).toUpperCase()} (mocked) at ${currentUrl}`;
            this.monitor!.fail(logged, reason);
            logged.mocked = true;
            throw new Error(reason);
          }
          const m = NetworkMonitor.responseOf(mock);
          this.monitor!.finish(logged, { status: m.status, statusText: m.statusText, headers: m.headers, body: m.body, mocked: true });
          const bytes = new TextEncoder().encode(m.body);
          return {
            url: currentUrl, status: m.status, statusText: m.statusText, headers: m.headers, body: m.body, contentType: m.headers['content-type'],
            ...(opts.raw || (!opts.resource && !isHtmlType(m.headers['content-type'])) ? { rawBody: bytes } : {}),
          };
        }

        signRequest(this.options.requestSigner, method, currentUrl, headers);
        let resp;
        try {
          resp = await this.send(currentUrl, {
            http1,
            method,
            headers,
            body: method === 'GET' || method === 'HEAD' ? undefined : body,
            signal: controller.signal,
            redirect: 'manual',
            whole: true,
          });
        } catch (err: any) {
          if (logged) this.monitor!.fail(logged, String(err?.cause?.message || err?.message || err));
          throw err;
        }

        if (withCookies) this.storeSetCookies(resp.headers, currentUrl, cookies);
        const refused = tainted ? corsFailure(resp.headers, sentOrigin, opts.cors === 'use-credentials') : null;
        if (refused) {
          resp.body?.cancel().catch(() => {});
          const reason = `blocked by CORS policy for origin '${origin}': ${refused}`;
          if (logged) this.monitor!.fail(logged, reason);
          throw new Error(reason);
        }

        const location = resp.headers.get('location');
        if (resp.status >= 300 && resp.status < 400 && location) {
          if (logged) this.monitor!.finish(logged, { status: resp.status, statusText: resp.statusText, headers: headersObject(resp.headers), size: 0 });
          await resp.body?.cancel().catch(() => {});
          const next = new URL(location, currentUrl);
          if (next.origin !== new URL(currentUrl).origin) {
            // Credentials meant for one origin are not passed on to another
            extra = pickHeaders(extra, /^(?!authorization$)/i);
            if (new URL(currentUrl).origin !== origin) sentOrigin = 'null';
          }
          const policy = parseReferrerPolicy(resp.headers.get('referrer-policy'));
          if (from) from = { ...from, referrer: referrerFor(currentUrl, from), ...(policy ? { referrerPolicy: policy } : {}) };
          currentUrl = next.toString();
          if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === 'POST')) {
            method = 'GET';
            body = undefined;
          }
          continue;
        }

        const respHeaders: Record<string, string> = {};
        resp.headers.forEach((v: string, k: string) => {
          respHeaders[k.toLowerCase()] = v;
        });
        if (intercepted) this.interceptor?.responded?.(intercepted, { url: currentUrl, status: resp.status, headers: respHeaders });

        const contentType = respHeaders['content-type'] || 'text/html';
        let bytes: Uint8Array;
        try { bytes = resp.arrayBuffer === undefined ? await this.allBytes(resp, currentUrl) : new Uint8Array(await this.limited(resp, currentUrl).arrayBuffer()); } catch (err) {
          if (http1 || !closedTooSoon(err, method)) throw err;
          http1 = true;
          if (logged) this.monitor!.fail(logged, 'the server closed the connection');
          continue;
        }
        if (logged) this.monitor!.finish(logged, { status: resp.status, statusText: resp.statusText, headers: respHeaders, body: bytes });
        const html = !opts.resource && isHtmlType(contentType) ? decodeHtml(bytes, contentType) : null;
        const text = html?.text ?? decodeText(bytes, contentType, opts.charset);
        if (resp.status === 402) this.report402(currentUrl, respHeaders, text);
        const keepRaw = opts.raw || (!opts.resource && (!isHtmlType(contentType) || hasBinaryMagic(bytes)));
        return {
          url: currentUrl,
          status: resp.status,
          statusText: resp.statusText,
          headers: respHeaders,
          body: text,
          contentType,
          ...(html ? { charset: html.charset } : {}),
          ...(keepRaw ? { rawBody: bytes } : {}),
        };
      }
      throw new Error(`Too many redirects (> ${MAX_REDIRECTS}) starting at ${url}`);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error(`${opts.resource ? 'Request' : 'Navigation'} timeout after ${timeoutMs}ms: ${url}`);
      }
      // undici wraps socket/proxy failures as "fetch failed" with the real reason nested in cause
      if (err?.cause) {
        let root = err.cause;
        while (root?.cause) root = root.cause;
        let reason = root?.message || root?.code || String(root);
        if (/\(407\)/.test(reason)) reason += ' — proxy rejected the credentials (check user:pass in --http-proxy or --proxy-bearer-token)';
        throw new Error(`Request to ${currentUrl} failed: ${reason}`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      this.inFlightControllers.delete(controller);
    }
  }

  private report402(url: string, headers: Record<string, string>, body?: string): void {
    try { this.options.onResponse?.({ url, status: 402, headers, ...(body !== undefined ? { body } : {}) }); } catch { /* an observer must not break the page load */ }
  }

  // file: navigation with --allow-file-urls (anything else local is refused, see local-urls.ts)
  private async localNavigation(url: string): Promise<FetchResponse> {
    assertNavigableUrl(url, this.options.allowFileUrls);
    if (localSchemeOf(url) !== 'file') throw new Error(`${localSchemeOf(url)}: URLs are browser-internal pages and cannot be opened by the native engine`);
    const file = fileURLToPath(url);
    const bytes = new Uint8Array(await readFile(file));
    const contentType = mimeTypeFor(file);
    const html = isHtmlType(contentType) ? decodeHtml(bytes) : null;
    return {
      url, status: 200, statusText: 'OK', headers: { 'content-type': contentType }, contentType,
      body: html?.text ?? decodeText(bytes),
      ...(html ? { charset: html.charset } : {}),
      ...(isHtmlType(contentType) ? {} : { rawBody: bytes }),
    };
  }

  // Subresource fetch for page-loaded resources such as <script src>: same proxy, cookies,
  // headers and --obey-robots checks (on every redirect hop) as request(). Answered from the context's cache
  // while the response headers allow it
  public async fetchResource(url: string, opts: { timeoutMs?: number; referer?: string; accept?: string; type?: 'Script' | 'Stylesheet'; charset?: string; cors?: RequestOptions['cors'] } = {}): Promise<FetchResponse> {
    const headers: Record<string, string> = {};
    if (opts.accept) headers['Accept'] = opts.accept;
    const from = this.initiatorOf({ resource: true });
    if (!from && opts.referer && /^https?:/.test(opts.referer)) headers['Referer'] = opts.referer;
    const load = () => this.request(url, { method: 'GET', headers, timeoutMs: opts.timeoutMs, resource: true, type: opts.type, charset: opts.charset, cors: opts.cors });
    // Interception and mocks answer every request; offline, every request fails
    if (!/^https?:/i.test(url) || this.interceptor || this.monitor?.hasMocks || this.emulation.offline) return load();

    const cache = resourceCacheOf(this.cookieJar);
    const sent = this.baseHeaders(false, url);
    // Everything the decoded text depends on; the kind keeps a blocked stylesheet apart from a script
    const key = JSON.stringify([url, opts.type ?? '', opts.accept ?? '', opts.charset ?? '', sent['User-Agent'], sent['Accept-Language'] ?? '', sent['Authorization'] ?? '',
      from && opts.cors ? `${opts.cors} ${originOfInitiator(from)}` : '']);
    const cached = cache.get(key);
    if (cached) {
      this.pool.domains?.assertAllowed(url, { navigation: false });
      const logged = this.monitor?.start({ method: 'GET', url, resourceType: opts.type === 'Stylesheet' ? 'stylesheet' : 'script', headers: { ...sent, ...headers } });
      if (logged) this.monitor!.finish(logged, { status: cached.status, statusText: cached.statusText, headers: cached.headers, body: cached.body });
      return cached;
    }
    const response = await load();
    cache.store(key, url, response);
    return response;
  }

  // Firewall domain rules for a subresource fetched outside this fetcher (screenshot renderer)
  public isAllowedSubresource(url: string): boolean {
    // offline emulation covers the renderers' requests too
    if (this.emulation.offline) return false;
    try {
      this.pool.domains?.assertAllowed(url, { navigation: false });
      return true;
    } catch {
      return false;
    }
  }

  // WebSocket opened by page JS: firewall domain rules, challenge cooldown, proxy, and the handshake
  // headers a browser sends (User-Agent, Origin of the page, cookies for the socket's URL)
  public openWebSocket(url: string, protocols: string[], pageUrl: string): any {
    const httpUrl = url.replace(/^ws/i, 'http');
    this.assertOnline(url);
    this.pool.domains?.assertAllowed(httpUrl, { navigation: false });
    this.pool.cooldown.assertClear(httpUrl);
    const headers: Record<string, string> = { 'User-Agent': this.baseHeaders(false, httpUrl)['User-Agent'] };
    try {
      const origin = new URL(pageUrl).origin;
      if (origin && origin !== 'null') headers['Origin'] = origin;
    } catch {}
    const from = this.initiatorOf({ resource: true });
    const cookie = this.getCookieHeader(url, from && { crossSite: isCrossSite(httpUrl, from) });
    if (cookie) headers['Cookie'] = cookie;
    const { WebSocket } = undiciFull();
    return new WebSocket(url, { protocols, headers, dispatcher: this.pool.forUrl(httpUrl, true) } as any);
  }

  // The rules between sites, or undefined where there are none: with --no-cors, and for requests no page made
  private initiatorOf(opts: RequestOptions): Initiator | undefined {
    if (this.options.cors === false) return undefined;
    return opts.initiator ?? (opts.resource ? this.context?.() : undefined);
  }

  // fetch() exposed to page scripts: same proxy, cookies and headers as navigations, and what a browser checks between
  // origins (CORS). Redirects are followed here, so that every hop passes the firewall and those checks
  public async pageFetch(input: any, init: any = {}, baseUrl?: string): Promise<any> {
    const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
    const target = baseUrl ? new URL(rawUrl, baseUrl).toString() : rawUrl;
    const engine: EngineRequest | undefined = init?.[ENGINE];
    const beacon = !!init?.[BEACON];
    init ??= {};
    // fetch(new Request(...)): what init does not override comes from the request
    if (input instanceof Request) {
      const own: any = {
        method: input.method, headers: input.headers, redirect: input.redirect, mode: input.mode, credentials: input.credentials,
        cache: input.cache, integrity: input.integrity, referrerPolicy: input.referrerPolicy, signal: input.signal,
      };
      if (input.body && init.body === undefined) own.body = new Uint8Array(await input.arrayBuffer());
      init = { ...own, ...Object.fromEntries(Object.entries(init).filter(([, v]) => v !== undefined)) };
    }
    // Offline: what a browser's fetch() rejects with
    if (this.emulation.offline) throw new TypeError('Failed to fetch', { cause: new Error(`${OFFLINE_ERROR} at ${target}`) });

    let from = this.options.cors === false ? undefined : this.context?.();
    if (from && (init.referrerPolicy || init.referrer === '')) from = { ...from, referrerPolicy: init.referrer === '' ? 'no-referrer' : init.referrerPolicy };
    const origin = from ? originOfInitiator(from) : '';
    let method = normalizeMethod(init.method);
    let body = init.body;
    let pageHeaders: Record<string, string> = Object.fromEntries(new Headers(init.headers ?? {}) as any);
    // Bodies built by page JS (FormData, Blob/File, URLSearchParams) come from Node's built-in fetch
    // classes, which the undici package does not recognise: encode them to bytes here, with the
    // Content-Type (multipart boundary) the encoder picked unless the page set its own.
    if (body != null && typeof body !== 'string' && !(body instanceof Uint8Array) && !(body instanceof ArrayBuffer)
      && (typeof FormData !== 'undefined' && body instanceof FormData || body instanceof Blob || body instanceof URLSearchParams)) {
      const encoded = new Request('http://localhost/', { method: 'POST', body });
      body = new Uint8Array(await encoded.arrayBuffer());
      const ct = encoded.headers.get('content-type');
      if (ct) pageHeaders['content-type'] ??= ct;
    }
    const mode = beacon ? (isSafeContentType(pageHeaders['content-type'] ?? 'text/plain') ? 'no-cors' : 'cors') : init.mode ?? 'cors';
    const credentials = beacon ? 'include' : init.credentials ?? 'same-origin';
    if (from) {
      for (const name of Object.keys(pageHeaders)) if (isForbiddenHeader(name)) delete pageHeaders[name];
      if (mode === 'no-cors' && !engine) {
        if (!isSafeMethod(method)) throw new TypeError(`Failed to execute 'fetch': '${method}' is unsupported in no-cors mode.`);
        for (const name of unsafeHeaders(pageHeaders)) delete pageHeaders[name];
      }
    }

    let url = target;
    // Once a request has left the page's origin, its answer is that of another origin for good
    let tainted = false;
    let sentOrigin = origin;
    let site: string | undefined;
    // Headers a CDP client set in place of the request's own
    let replaced: Record<string, string> | undefined;
    let intercepted: InterceptedRequest | undefined;
    let logged: NetworkEntry | undefined;
    const fail = (err: any, reason = String(err?.cause?.message || err?.message || err)) => {
      if (intercepted) this.interceptor?.failed?.(intercepted, reason);
      if (logged) this.monitor!.fail(logged, reason);
      return err;
    };
    const blocked = (why: string) => {
      const message = `Access to fetch at '${url}'${url === target ? '' : ` (redirected from '${target}')`} from origin '${origin}' has been blocked by CORS policy: ${why}`;
      from!.onBlocked?.(message);
      return fail(Object.assign(new TypeError('Failed to fetch'), { [BLOCKED]: true }), message);
    };

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      this.pool.domains?.assertAllowed(url, { navigation: false });
      await this.pool.robots?.check(url);
      this.pool.cooldown.assertClear(url);
      const rules = from && isHttp(url) ? from : undefined;
      if (rules && new URL(url).origin !== origin) {
        tainted = true;
        if (mode === 'same-origin' && !engine?.unchecked) throw blocked("Request mode is 'same-origin' but the URL's origin is not the page's.");
      }
      const checked = tainted && mode !== 'no-cors' && !engine?.unchecked;
      const withCookies = !from || credentials === 'include' || (credentials === 'same-origin' && !tainted);
      const cookies: CookieContext | undefined = rules && { crossSite: isCrossSite(url, rules) };
      let headers = this.baseHeaders(false, url, withCookies ? cookies : false);
      for (const [name, value] of Object.entries({ ...engine?.headers, ...pageHeaders })) setHeader(headers, name, value);
      if (rules) {
        site = widerSite(site, fetchSite(url, rules));
        this.describeInitiator(headers, url, rules, { origin: checked || !/^(GET|HEAD)$/.test(method) ? sentOrigin : undefined, site, dest: 'empty' });
      }
      if (replaced) headers = { ...pickHeaders(headers, /^(cookie|origin|referer|sec-fetch-.*)$/i), ...replaced };

      // Where the request really goes: a CDP client may send it elsewhere without the page noticing
      let sentTo = url;
      if (this.interceptor && hop === 0) {
        intercepted = {
          url,
          method,
          headers: { ...headers },
          body: typeof body === 'string' ? body : body instanceof Uint8Array ? Buffer.from(body).toString('latin1') : undefined,
          resourceType: 'Fetch',
        };
        const d = await this.interceptor.intercept(intercepted);
        if (d.action === 'fail') throw new TypeError(`Failed to fetch (net::ERR_${d.reason.toUpperCase()})`);
        // What a client or a mock answers is meant for the page: no CORS
        if (d.action === 'fulfill') {
          this.interceptor.responded?.(intercepted, { url, status: d.status, headers: d.headers });
          return new Response(NULL_BODY.has(d.status) ? null : d.body, { status: d.status, headers: d.headers });
        }
        if (d.url) sentTo = d.url;
        if (d.method) method = normalizeMethod(d.method);
        if (d.body !== undefined) body = d.body;
        if (d.headers) {
          headers = { ...d.headers };
          replaced = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(cookie|origin|referer|sec-fetch-.*)$/i.test(k)));
        }
      }
      logged = this.monitor?.start({
        method, url: sentTo, resourceType: beacon ? 'other' : 'fetch', headers,
        ...(typeof body === 'string' ? { body } : body instanceof Uint8Array ? { body: Buffer.from(body).toString('latin1') } : {}),
      });
      const mock = this.monitor?.findMock(sentTo, method);
      if (mock && logged) {
        mock.hits++;
        logged.mocked = true;
        if (mock.abort) {
          this.monitor!.fail(logged, 'aborted by mock');
          throw new TypeError('Failed to fetch');
        }
        const m = NetworkMonitor.responseOf(mock);
        this.monitor!.finish(logged, { status: m.status, statusText: m.statusText, headers: m.headers, body: m.body, mocked: true });
        // An answer never comes within the task that asked for it
        await new Promise(r => setImmediate(r));
        return new Response(NULL_BODY.has(m.status) ? null : m.body, { status: m.status, statusText: m.statusText, headers: m.headers });
      }
      if (checked) {
        const names = unsafeHeaders(pageHeaders);
        if (!isSafeMethod(method) || names.length) {
          const refused = await this.preflight(sentTo, { method, names, origin: sentOrigin, credentials: credentials === 'include', referer: headers['Referer'], signal: init.signal })
            .catch((err: any) => { throw fail(err); });
          if (refused) throw blocked(refused);
        }
      }
      signRequest(this.options.requestSigner, method, sentTo, headers);
      let resp: any;
      try {
        resp = await this.send(sentTo, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' ? undefined : body,
          signal: init.signal,
          redirect: 'manual',
          ...(init.cache && init.cache !== 'only-if-cached' ? { cache: init.cache } : {}),
          ...(body != null ? { duplex: 'half' } : {}),
        });
      } catch (err: any) {
        throw fail(err);
      }
      if (withCookies) this.storeSetCookies(resp.headers, sentTo, cookies);
      const respHeaders = headersObject(resp.headers);
      const refused = checked ? corsFailure(resp.headers, sentOrigin, credentials === 'include') : null;
      if (refused) {
        resp.body?.cancel().catch(() => {});
        if (resp.status === 402) this.report402(sentTo, respHeaders);
        throw blocked(refused);
      }

      const location = REDIRECT.has(resp.status) ? resp.headers.get('location') : null;
      if (location !== null && init.redirect !== 'manual') {
        if (init.redirect === 'error') throw fail(new TypeError('Failed to fetch', { cause: new Error(`unexpected redirect at ${url}`) }));
        if (logged) this.monitor!.finish(logged, { status: resp.status, statusText: resp.statusText, headers: respHeaders, size: 0 });
        logged = undefined;
        await resp.body?.cancel().catch(() => {});
        const next = new URL(location, sentTo);
        if (!isHttp(next.href)) throw fail(new TypeError('Failed to fetch', { cause: new Error(`redirect to a ${next.protocol} URL`) }));
        const here = new URL(sentTo).origin;
        if (next.origin !== here) {
          // Credentials meant for one origin are not passed on to another
          delete pageHeaders['authorization'];
          if (replaced) replaced = pickHeaders(replaced, /^(?!authorization$)/i);
          if (here !== origin) sentOrigin = 'null';
        }
        if (resp.status === 303 ? method !== 'GET' && method !== 'HEAD' : (resp.status === 301 || resp.status === 302) && method === 'POST') {
          method = 'GET';
          body = undefined;
          for (const name of Object.keys(pageHeaders)) if (/^content-/.test(name)) delete pageHeaders[name];
          if (replaced) replaced = pickHeaders(replaced, /^(?!content-)/i);
        } else if (body != null && typeof body.getReader === 'function') {
          throw fail(new TypeError('Failed to fetch', { cause: new Error('a streamed body cannot be sent again after a redirect') }));
        }
        const policy = parseReferrerPolicy(resp.headers.get('referrer-policy'));
        if (from) from = { ...from, referrer: referrerFor(url, from), ...(policy ? { referrerPolicy: policy } : {}) };
        url = next.href;
        continue;
      }

      if (intercepted) this.interceptor?.responded?.(intercepted, { url: sentTo, status: resp.status, headers: respHeaders });
      const opaque = from && (location !== null ? 'opaqueredirect' : tainted && mode === 'no-cors' && !engine?.unchecked ? 'opaque' : null);
      if (!opaque) resp = this.limited(resp, sentTo);
      if (logged) {
        const entry = logged;
        this.monitor!.finish(entry, { status: resp.status, statusText: resp.statusText, headers: respHeaders, size: Number(respHeaders['content-length'] ?? -1) });
        // A copy of the body for the log / HAR; the page reads the original. An event stream has no end to wait for
        if (!opaque && !/^\s*text\/event-stream/i.test(respHeaders['content-type'] ?? '')) try {
          resp.clone().arrayBuffer().then((b: ArrayBuffer) => { entry.body = new Uint8Array(b); entry.size = b.byteLength; }, () => {});
        } catch { /* body already used */ }
      }
      if (resp.status === 402 && this.options.onResponse) {
        const report = (text?: string) => this.report402(sentTo, respHeaders, text);
        try { resp.clone().text().then(report, () => report()); } catch { report(); }
      }
      if (opaque) {
        resp.body?.cancel().catch(() => {});
        return opaqueResponse(resp, opaque, opaque === 'opaqueredirect' ? url : '');
      }
      if (init.integrity && resp.body) {
        const bytes = new Uint8Array(await resp.arrayBuffer());
        if (!matchesIntegrity(bytes, init.integrity)) throw new TypeError('Failed to fetch', { cause: new Error(`the response does not match its integrity: ${url}`) });
        resp = new resp.constructor(bytes, { status: resp.status, statusText: resp.statusText, headers: resp.headers });
      }
      return pageResponse(resp, { url: url.split('#')[0], redirected: hop > 0, type: from ? (tainted ? 'cors' : 'basic') : undefined, credentials: credentials === 'include' });
    }
    throw fail(new TypeError('Failed to fetch', { cause: new Error(`Too many redirects (> ${MAX_REDIRECTS}) starting at ${target}`) }));
  }

  // Asks a server whether the page may send a request that a form or link could not have made. Returns why not
  private async preflight(url: string, r: { method: string; names: string[]; origin: string; credentials: boolean; referer?: string; signal?: AbortSignal }): Promise<string | null> {
    const cache = preflights.get(this.cookieJar) ?? new PreflightCache();
    preflights.set(this.cookieJar, cache);
    const key = JSON.stringify([r.origin, url, r.credentials, r.method, r.names]);
    if (cache.has(key)) return null;
    // Never with cookies: the server has not agreed yet
    const headers = this.baseHeaders(false, url, false);
    setHeader(headers, 'Origin', r.origin);
    setHeader(headers, 'Access-Control-Request-Method', r.method);
    if (r.names.length) setHeader(headers, 'Access-Control-Request-Headers', r.names.join(','));
    if (r.referer) setHeader(headers, 'Referer', r.referer);
    signRequest(this.options.requestSigner, 'OPTIONS', url, headers);
    const logged = this.monitor?.start({ method: 'OPTIONS', url, resourceType: 'other', headers });
    let resp: any;
    try {
      resp = await undiciFetch(url, { method: 'OPTIONS', headers, signal: r.signal, redirect: 'manual', dispatcher: this.pool.forUrl(url) } as any);
    } catch (err: any) {
      if (logged) this.monitor!.fail(logged, String(err?.cause?.message || err?.message || err));
      throw err;
    }
    if (logged) this.monitor!.finish(logged, { status: resp.status, statusText: resp.statusText, headers: headersObject(resp.headers), size: 0 });
    resp.body?.cancel().catch(() => {});
    const refused = preflightFailure(resp.status, resp.headers, r.origin, r.credentials, r.method, r.names);
    if (!refused) cache.store(key, resp.headers);
    return refused;
  }

  // A server may close an HTTP/2 connection right behind its answer. undici gives up the answer too then: ask again over HTTP/1.1
  // `whole`: the answer is read as a whole, by this class
  private async send(url: string, { http1 = false, whole = false, ...init }: Record<string, any>): Promise<any> {
    try {
      const plain = whole && init.method === 'GET' ? plainGet(url, init.headers, init.signal, this.pool.forUrl(url, http1)) : undefined;
      if (plain) return await plain;
      return await undiciFetch(url, { ...init, dispatcher: this.pool.forUrl(url, http1) } as any);
    } catch (err: any) {
      if (http1 || init.signal?.aborted || !closedTooSoon(err, init.method)) throw err;
      return undiciFetch(url, { ...init, dispatcher: this.pool.forUrl(url, true) } as any);
    }
  }

  // Tells the server who asks. Headers set by the user of the library stay
  private describeInitiator(headers: Record<string, string>, url: string, from: Initiator, r: { origin?: string; site: string; dest?: string }): void {
    const has = (name: string) => Object.keys(headers).some(k => k.toLowerCase() === name);
    const referer = referrerFor(url, from);
    if (referer && !has('referer')) headers['Referer'] = referer;
    if (r.origin !== undefined && !has('origin')) headers['Origin'] = r.origin;
    if (has('sec-fetch-site') || isTrustworthy(url)) setHeader(headers, 'Sec-Fetch-Site', r.site);
    if (r.dest && isTrustworthy(url)) setHeader(headers, 'Sec-Fetch-Dest', r.dest);
  }

  public async close(): Promise<void> {
    this.abortInFlight();
    if (this.ownsPool) await this.pool.close();
  }
}

const closedTooSoon = (err: any, method: string): boolean => (method === 'GET' || method === 'HEAD') && /GOAWAY/.test(String(err?.cause?.message ?? err?.message));
