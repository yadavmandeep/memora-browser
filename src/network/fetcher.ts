import { fetch as undiciFetch, undiciFull } from './undici.js';
import { getStealthHeaders } from '../stealth/fingerprint.js';
import { NetworkOptions } from '../types/index.js';
import { DispatcherPool } from './proxy.js';
import { CookieJar } from './cookie-jar.js';
import type { ChallengeSignal } from '../challenge/detector.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { localSchemeOf, assertNavigableUrl } from './local-urls.js';
import { mimeTypeFor } from '../engine/files.js';
import { BEACON, NetworkMonitor } from './network-log.js';
import { resourceCacheOf } from './resource-cache.js';
import { decodeHtml, decodeText } from './charset.js';
import { stripPriceHeaders } from '../auth/web-bot-auth.js';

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

  public getCookieHeader(url?: string): string {
    return this.cookieJar.getCookieHeader(url);
  }

  public abortInFlight(): void {
    for (const ctrl of this.inFlightControllers) {
      try {
        ctrl.abort();
      } catch {}
    }
    this.inFlightControllers.clear();
  }

  private storeSetCookies(headers: { getSetCookie(): string[] } | any, url: string): void {
    this.cookieJar.storeSetCookies(headers, url);
  }

  private baseHeaders(navigation: boolean, url: string): Record<string, string> {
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
    const cookieHeader = this.getCookieHeader(url);
    if (cookieHeader) headers['Cookie'] = cookieHeader;
    return headers;
  }

  public async get(url: string, timeoutMs?: number): Promise<FetchResponse> {
    return this.request(url, { method: 'GET', timeoutMs });
  }

  // The response, ending with an error once its body is larger than allowed. A small compressed body can unpack to
  // gigabytes, so what counts is the unpacked size
  private limited(resp: any, url: string): any {
    const max = (this.options.maxResponseMb ?? DEFAULT_MAX_RESPONSE_MB) * 1024 * 1024;
    // An event stream has no end, and its reader keeps only the last event
    if (!max || !resp.body || /^\s*text\/event-stream/i.test(resp.headers.get('content-type') ?? '')) return resp;
    const tooLarge = () => Object.assign(new Error(`Response is larger than ${max / 1024 / 1024} MB (--max-response): ${url}`), { code: 'ERR_RESPONSE_TOO_LARGE' });
    const length = Number(resp.headers.get('content-length') ?? NaN);
    if (length > max) {
      resp.body.cancel().catch(() => {});
      throw tooLarge();
    }
    if (length <= max && !resp.headers.get('content-encoding')) return resp;
    let size = 0;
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

    // The intercepted request (CDP Fetch); its response is reported after the last redirect hop
    let intercepted: InterceptedRequest | undefined;
    try {
      if (!opts.resource && localSchemeOf(url)) return await this.localNavigation(url);
      this.assertOnline(url);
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
        const headers = this.baseHeaders(!opts.resource, currentUrl);
        Object.assign(headers, opts.headers || {});
        if (body === undefined) delete headers['Content-Type'];

        if (this.interceptor && hop === 0) {
          // CDP postData is a string: bytes as latin1 keep offsets 1:1
          const postData = body === undefined || typeof body === 'string' ? body : Buffer.from(body).toString('latin1');
          intercepted = { url: currentUrl, method, headers: { ...headers }, body: postData, resourceType: opts.resource ? opts.type ?? 'Script' : 'Document' };
          const d = await this.interceptor.intercept(intercepted);
          if (d.action === 'fail') throw new Error(`net::ERR_${d.reason.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`);
          if (d.action === 'fulfill') {
            const h: Record<string, string> = {};
            for (const [k, v] of Object.entries(d.headers)) h[k.toLowerCase()] = v;
            this.storeSetCookies({ 'set-cookie': h['set-cookie'] ? h['set-cookie'].split('\n') : [] }, currentUrl);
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
          resp = await undiciFetch(currentUrl, {
            method,
            headers,
            body: method === 'GET' || method === 'HEAD' ? undefined : body,
            signal: controller.signal,
            redirect: 'manual',
            dispatcher: this.pool.forUrl(currentUrl),
          });
        } catch (err: any) {
          if (logged) this.monitor!.fail(logged, String(err?.cause?.message || err?.message || err));
          throw err;
        }

        this.storeSetCookies(resp.headers, currentUrl);

        const location = resp.headers.get('location');
        if (resp.status >= 300 && resp.status < 400 && location) {
          if (logged) this.monitor!.finish(logged, { status: resp.status, statusText: resp.statusText, headers: headersObject(resp.headers), size: 0 });
          await resp.body?.cancel().catch(() => {});
          currentUrl = new URL(location, currentUrl).toString();
          if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === 'POST')) {
            method = 'GET';
            body = undefined;
          }
          continue;
        }

        const respHeaders: Record<string, string> = {};
        resp.headers.forEach((v, k) => {
          respHeaders[k.toLowerCase()] = v;
        });
        if (intercepted) this.interceptor?.responded?.(intercepted, { url: currentUrl, status: resp.status, headers: respHeaders });

        const contentType = respHeaders['content-type'] || 'text/html';
        const bytes = new Uint8Array(await this.limited(resp, currentUrl).arrayBuffer());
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
  public async fetchResource(url: string, opts: { timeoutMs?: number; referer?: string; accept?: string; type?: 'Script' | 'Stylesheet'; charset?: string } = {}): Promise<FetchResponse> {
    const headers: Record<string, string> = {};
    if (opts.accept) headers['Accept'] = opts.accept;
    if (opts.referer && /^https?:/.test(opts.referer)) headers['Referer'] = opts.referer;
    const load = () => this.request(url, { method: 'GET', headers, timeoutMs: opts.timeoutMs, resource: true, type: opts.type, charset: opts.charset });
    // Interception and mocks answer every request; offline, every request fails
    if (!/^https?:/i.test(url) || this.interceptor || this.monitor?.hasMocks || this.emulation.offline) return load();

    const cache = resourceCacheOf(this.cookieJar);
    const sent = this.baseHeaders(false, url);
    // Everything the decoded text depends on; the kind keeps a blocked stylesheet apart from a script
    const key = JSON.stringify([url, opts.type ?? '', opts.accept ?? '', opts.charset ?? '', sent['User-Agent'], sent['Accept-Language'] ?? '', sent['Authorization'] ?? '']);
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
    const cookie = this.getCookieHeader(url);
    if (cookie) headers['Cookie'] = cookie;
    const { WebSocket } = undiciFull();
    return new WebSocket(url, { protocols, headers, dispatcher: this.pool.forUrl(httpUrl, true) } as any);
  }

  // fetch() exposed to page scripts: same proxy, cookies and headers as navigations
  public async pageFetch(input: any, init: any = {}, baseUrl?: string): Promise<any> {
    const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
    const target = baseUrl ? new URL(rawUrl, baseUrl).toString() : rawUrl;
    // fetch(new Request(...)): what init does not override comes from the request
    if (input instanceof Request) {
      const own: any = { method: input.method, headers: input.headers, redirect: input.redirect };
      if (input.body && init?.body === undefined) own.body = new Uint8Array(await input.arrayBuffer());
      init = { ...own, ...Object.fromEntries(Object.entries(init ?? {}).filter(([, v]) => v !== undefined)) };
    }
    // Offline: what a browser's fetch() rejects with
    if (this.emulation.offline) throw new TypeError('Failed to fetch', { cause: new Error(`${OFFLINE_ERROR} at ${target}`) });
    this.pool.domains?.assertAllowed(target, { navigation: false });
    await this.pool.robots?.check(target);
    this.pool.cooldown.assertClear(target);
    const headers = this.baseHeaders(false, target);
    if (init.headers) {
      const given = typeof init.headers.forEach === 'function'
        ? Object.fromEntries((init.headers as any).entries())
        : init.headers;
      Object.assign(headers, given);
    }
    let fetchUrl = target;
    let fetchInit: any = { ...init, headers };
    // Bodies built by page JS (FormData, Blob/File, URLSearchParams) come from Node's built-in fetch
    // classes, which the undici package does not recognise: encode them to bytes here, with the
    // Content-Type (multipart boundary) the encoder picked unless the page set its own.
    const pageBody = init.body;
    if (pageBody != null && typeof pageBody !== 'string' && !(pageBody instanceof Uint8Array) && !(pageBody instanceof ArrayBuffer)
      && (typeof FormData !== 'undefined' && pageBody instanceof FormData || pageBody instanceof Blob || pageBody instanceof URLSearchParams)) {
      const encoded = new Request('http://localhost/', { method: 'POST', body: pageBody });
      fetchInit.body = new Uint8Array(await encoded.arrayBuffer());
      const ct = encoded.headers.get('content-type');
      if (ct && !Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) headers['Content-Type'] = ct;
    }
    let intercepted: InterceptedRequest | undefined;
    if (this.interceptor) {
      const b = fetchInit.body;
      intercepted = {
        url: target,
        method: String(init.method || 'GET').toUpperCase(),
        headers: { ...headers },
        body: typeof b === 'string' ? b : b instanceof Uint8Array ? Buffer.from(b).toString('latin1') : undefined,
        resourceType: 'Fetch',
      };
      const d = await this.interceptor.intercept(intercepted);
      if (d.action === 'fail') throw new TypeError(`Failed to fetch (net::ERR_${d.reason.toUpperCase()})`);
      if (d.action === 'fulfill') {
        this.interceptor.responded?.(intercepted, { url: target, status: d.status, headers: d.headers });
        return new Response(d.body, { status: d.status, headers: d.headers });
      }
      if (d.url) fetchUrl = d.url;
      fetchInit = { ...fetchInit, method: d.method ?? fetchInit.method, headers: d.headers ?? headers, body: d.body ?? fetchInit.body };
    }
    const method = String(fetchInit.method || 'GET').toUpperCase();
    const reqBody = fetchInit.body;
    const logged = this.monitor?.start({
      method, url: fetchUrl, resourceType: init?.[BEACON] ? 'other' : 'fetch', headers: typeof fetchInit.headers?.forEach === 'function' ? Object.fromEntries(fetchInit.headers.entries()) : fetchInit.headers,
      ...(typeof reqBody === 'string' ? { body: reqBody } : reqBody instanceof Uint8Array ? { body: Buffer.from(reqBody).toString('latin1') } : {}),
    });
    const mock = this.monitor?.findMock(fetchUrl, method);
    if (mock && logged) {
      mock.hits++;
      logged.mocked = true;
      if (mock.abort) {
        this.monitor!.fail(logged, 'aborted by mock');
        throw new TypeError('Failed to fetch');
      }
      const m = NetworkMonitor.responseOf(mock);
      this.monitor!.finish(logged, { status: m.status, statusText: m.statusText, headers: m.headers, body: m.body, mocked: true });
      return new Response(m.status === 204 || m.status === 304 ? null : m.body, { status: m.status, statusText: m.statusText, headers: m.headers });
    }
    if (this.options.requestSigner) {
      const h: Record<string, string> = typeof fetchInit.headers?.forEach === 'function' ? Object.fromEntries(fetchInit.headers.entries()) : { ...(fetchInit.headers || {}) };
      signRequest(this.options.requestSigner, method, fetchUrl, h);
      fetchInit = { ...fetchInit, headers: h };
    }
    let resp: any;
    try {
      resp = await undiciFetch(fetchUrl, {
        ...fetchInit,
        dispatcher: this.pool.forUrl(fetchUrl),
      });
    } catch (e: any) {
      if (intercepted) this.interceptor?.failed?.(intercepted, String(e?.message || e));
      if (logged) this.monitor!.fail(logged, String(e?.cause?.message || e?.message || e));
      throw e;
    }
    resp = this.limited(resp, fetchUrl);
    if (logged) {
      const headers = headersObject(resp.headers);
      this.monitor!.finish(logged, { status: resp.status, statusText: resp.statusText, headers, size: Number(headers['content-length'] ?? -1) });
      // A copy of the body for the log / HAR; the page reads the original. An event stream has no end to wait for
      if (!/^\s*text\/event-stream/i.test(headers['content-type'] ?? '')) try {
        resp.clone().arrayBuffer().then((b: ArrayBuffer) => { logged.body = new Uint8Array(b); logged.size = b.byteLength; }, () => {});
      } catch { /* body already used */ }
    }
    this.storeSetCookies(resp.headers, fetchUrl);
    if (resp.status === 402 && this.options.onResponse) {
      const h = headersObject(resp.headers);
      try { resp.clone().text().then((b: string) => this.report402(fetchUrl, h, b), () => this.report402(fetchUrl, h)); } catch { this.report402(fetchUrl, h); }
    }
    if (intercepted) {
      const h: Record<string, string> = {};
      resp.headers.forEach((v: string, k: string) => { h[k.toLowerCase()] = v; });
      this.interceptor?.responded?.(intercepted, { url: fetchUrl, status: resp.status, headers: h });
    }
    return resp;
  }

  public async close(): Promise<void> {
    this.abortInFlight();
    if (this.ownsPool) await this.pool.close();
  }
}
