import { PageEventTarget, emit, handlers, hostOf, type PageHost, type WorkerSandbox } from './page-host.js';
import { REALM } from '../dom/node.js';
import { deliverToScope, fireScope, startWorker } from './worker.js';
import { deliver, pack } from './messaging.js';
import { nameApiClass } from './realm.js';
import { ENGINE, opaqueResponse } from '../network/cors.js';

// Service workers and the Cache API, in memory per browser context and origin. A worker answers the fetch() and
// XMLHttpRequest calls of the pages it controls; navigations, scripts and stylesheets always come from the network.
// Its JS context exists while a page of its scope is open, and starts again when it is needed later.
// Installing never holds up a page: what waits for the page to settle does not wait for it.

const build = <T>(owner: any, Class: new (...a: any[]) => T, ...args: any[]): T => owner[REALM].build(Class, args);
const secure = (origin: string) => /^https:|^http:\/\/(localhost|[^/]*\.localhost|127(\.\d+){3}|\[::1\])(:\d+)?$/.test(origin);
export const serviceWorkersAvailable = (origin: string) => secure(origin);

interface OriginState { registrations: Map<string, Registration>; clients: Map<PageHost, Client>; caches: Map<string, Entry[]>; cacheBytes: number }
const states = new WeakMap<object, Map<string, OriginState>>();
function stateOf(host: PageHost, create: true): OriginState;
function stateOf(host: PageHost, create: false): OriginState | undefined;
function stateOf(host: PageHost, create: boolean): OriginState | undefined {
  let byOrigin = states.get(host.storageKey);
  if (!byOrigin) { if (!create) return undefined; states.set(host.storageKey, (byOrigin = new Map())); }
  let state = byOrigin.get(host.origin);
  if (!state && create) byOrigin.set(host.origin, (state = { registrations: new Map(), clients: new Map(), caches: new Map(), cacheBytes: 0 }));
  return state;
}

// ---- Pages

interface Client { id: string; host: PageHost; controller: Version | null; container?: PageServiceWorkerContainer }

function joinClients(host: PageHost, state: OriginState): Client {
  let client = state.clients.get(host);
  if (client) return client;
  client = { id: crypto.randomUUID(), host, controller: null };
  state.clients.set(host, client);
  host.own({ dispose: () => {
    state.clients.delete(host);
    for (const r of state.registrations.values()) r.clientLeft();
  } });
  return client;
}

// A page being created: the worker already active for its URL controls it
export function attachToServiceWorker(host: PageHost): void {
  const state = stateOf(host, false);
  if (!state?.registrations.size) return;
  joinClients(host, state).controller = matching(state, host.url())?.active ?? null;
}

const matching = (state: OriginState, url: string): Registration | undefined =>
  [...state.registrations.values()].filter(r => url.startsWith(r.scope)).sort((a, b) => b.scope.length - a.scope.length)[0];

// fetch() of a page: from its service worker if that answers
export async function serviceWorkerFetch(host: PageHost, input: any, init: any, network: () => Promise<any>): Promise<any> {
  const controller = stateOf(host, false)?.clients.get(host)?.controller;
  if (!controller || controller.state === 'redundant') return network();
  let sandbox: WorkerSandbox;
  try { sandbox = await controller.start(host); } catch { return network(); }
  if (!controller.handlesFetch) return network();
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url, host.url()).href;
  if (!/^https?:/.test(url)) return network();
  const { signal: _signal, ...rest } = init ?? {};
  const own = input instanceof Request ? input.clone() : undefined;
  const request = new Request(own ?? url, { ...rest, ...(rest.body != null ? { duplex: 'half' } : {}) } as RequestInit);
  let answer: Promise<any> | undefined;
  controller.fire(sandbox, 'fetch', {
    request: sandbox.realm.adopt(request), clientId: stateOf(host, true).clients.get(host)?.id ?? '', resultingClientId: '', cancelable: true,
    preloadResponse: Promise.resolve(undefined), handled: Promise.resolve(undefined),
    respondWith(value: any) {
      if (answer) throw new DOMException("Failed to execute 'respondWith' on 'FetchEvent': The fetch event has already been responded to.", 'InvalidStateError');
      answer = sandbox.settled(value);
    },
  });
  if (!answer) return network();
  const response = await (answer as Promise<any>).catch(() => null);
  if (!(response instanceof Response || typeof response?.arrayBuffer === 'function') || response.type === 'error' || response.bodyUsed) throw new TypeError('Failed to fetch');
  // The worker answered with what it may not read itself: neither may the page
  if (response.status === 0) {
    if (response.type === 'opaque' && request.mode !== 'no-cors') throw new TypeError('Failed to fetch');
    return response;
  }
  return withUrl(new Response(response.body, { status: response.status, statusText: response.statusText, headers: [...response.headers] }), response.url || url);
}

const withUrl = (response: Response, url: string): Response => Object.defineProperty(response, 'url', { value: url, configurable: true });

// ---- Registrations and the worker versions they hold

class Registration {
  installing: Version | null = null;
  waiting: Version | null = null;
  active: Version | null = null;
  readonly views = new Map<PageHost, PageServiceWorkerRegistration>();
  gone = false;
  constructor(readonly state: OriginState, readonly scope: string, readonly url: string, readonly type: string | undefined) {}

  view(owner: any): PageServiceWorkerRegistration {
    const host = hostOf(owner);
    let view = this.views.get(host);
    if (!view) {
      this.views.set(host, (view = build(owner, PageServiceWorkerRegistration, this)));
      host.own({ dispose: () => { this.views.delete(host); } });
    }
    return view;
  }

  get controlled(): Client[] { return [...this.state.clients.values()].filter(c => c.controller && c.controller.registration === this); }

  async install(source: string, host: PageHost): Promise<void> {
    const version = new Version(this, source);
    // Errors of the script itself fail the registration
    const sandbox = await version.start(host, true);
    this.installing?.retire();
    this.installing = version;
    this.changed('updatefound');
    void (async () => {
      const ok = await version.fire(sandbox, 'install', {});
      if (this.installing !== version || version.state === 'redundant') return;
      this.installing = null;
      if (!ok) { version.retire(); if (!this.active && !this.waiting) this.remove(); return; }
      this.waiting?.retire();
      this.waiting = version;
      version.setState('installed');
      this.activateIfPossible();
    })();
  }

  activateIfPossible(): void {
    const version = this.waiting;
    if (!version || (this.active && !version.skipWaiting && this.controlled.length)) return;
    const controlled = this.controlled;
    this.active?.retire();
    this.waiting = null;
    this.active = version;
    version.setState('activating');
    for (const c of controlled) this.control(c);
    this.state.clients.forEach(c => c.container?._becameReady());
    void (async () => {
      const sandbox = await version.start();
      await version.fire(sandbox, 'activate', {});
      if (version.state === 'activating') version.setState('activated');
    })().catch(() => {});
  }

  control(client: Client): void {
    if (client.controller === this.active) return;
    client.controller = this.active;
    const { container } = client;
    if (container) client.host.task(() => { emit(container, 'controllerchange'); }, false);
  }

  changed(type: string): void { for (const [host, view] of this.views) host.task(() => { emit(view, type); }, false); }

  clientLeft(): void {
    if (this.waiting) this.activateIfPossible();
    if (![...this.state.clients.values()].some(c => c.host.url().startsWith(this.scope))) for (const v of [this.installing, this.waiting, this.active]) v?.stop();
  }

  remove(): void {
    this.gone = true;
    if (this.state.registrations.get(this.scope) === this) this.state.registrations.delete(this.scope);
    for (const v of [this.installing, this.waiting, this.active]) v?.retire();
    for (const c of this.controlled) c.controller = null;
    this.installing = this.waiting = this.active = null;
  }
}

class Version {
  state = 'installing';
  skipWaiting = false;
  handlesFetch = false;
  readonly views = new Map<PageHost, PageServiceWorker>();
  private running: Promise<WorkerSandbox> | null = null;
  private sandbox: WorkerSandbox | null = null;
  constructor(readonly registration: Registration, readonly source: string) {}

  view(owner: any): PageServiceWorker {
    const host = hostOf(owner);
    let view = this.views.get(host);
    if (!view) {
      this.views.set(host, (view = build(owner, PageServiceWorker, this)));
      host.own({ dispose: () => { this.views.delete(host); } });
    }
    return view;
  }

  setState(state: string): void {
    this.state = state;
    for (const [host, view] of this.views) host.task(() => { emit(view, 'statechange'); }, false);
  }

  // The running worker, started from any open page of the origin
  start(host: PageHost | undefined = [...this.registration.state.clients.keys()][0], strict = false): Promise<WorkerSandbox> {
    if (this.running) return this.running;
    if (!host) return Promise.reject(new Error('No page is open'));
    const { registration } = this;
    let failure: { error: any } | undefined;
    let starting = true;
    const running = startWorker(host, registration.url, '', 'service', registration.type, sandbox => {
      this.sandbox = sandbox;
      this.handlesFetch = false;
      installServiceScope(sandbox, this);
      sandbox.onError = (message, error) => {
        if (starting) failure ??= { error };
        host.log('error', `[service worker ${registration.url}] ${(error as any)?.stack || message}`);
      };
    }, this.source).then(sandbox => {
      starting = false;
      if (strict && failure) { sandbox.dispose(); throw failure.error; }
      this.handlesFetch ||= typeof sandbox.globals.onfetch === 'function';
      return sandbox;
    });
    this.running = running;
    running.catch(() => { if (this.running === running) this.running = null; });
    return running;
  }

  // Resolves when what the handlers passed to waitUntil() is done; false when some of it failed
  async fire(sandbox: WorkerSandbox, type: string, init: Record<string, any>, message?: ReturnType<typeof pack>): Promise<boolean> {
    const pending: Promise<any>[] = [];
    const more = { ...init, waitUntil: (work: any) => { pending.push(sandbox.settled(work)); } };
    const event = message ? deliverToScope(sandbox, type, message, more) : fireScope(sandbox, type, more);
    let ok = !(event.__threw && type === 'install');
    // Handlers may add to it while earlier work runs
    for (let i = 0; i < pending.length; i++) try { await pending[i]; } catch (err) { ok = false; sandbox.onError?.(String((err as any)?.message ?? err), err); }
    return ok;
  }

  stop(): void {
    this.sandbox?.dispose();
    this.sandbox = null;
    this.running = null;
  }
  retire(): void { this.setState('redundant'); this.stop(); }
}

function installServiceScope(sandbox: WorkerSandbox, version: Version): void {
  const g = sandbox.globals;
  const { registration } = version;
  const owner = { [REALM]: sandbox.realm };
  const { addEventListener } = g;
  g.addEventListener = (type: string, ...rest: any[]) => { if (type === 'fetch') version.handlesFetch = true; addEventListener(type, ...rest); };
  g.skipWaiting = () => sandbox.realm.adopt((async () => {
    version.skipWaiting = true;
    if (registration.waiting === version) registration.activateIfPossible();
  })());
  g.registration = registration.view(owner);
  g.serviceWorker = version.view(owner);
  g.clients = build(owner, PageClients, version);
}

// ---- What code in the worker sees of pages

export class PageClient {
  readonly #client: Client;
  readonly #version: Version;
  constructor(client: Client, version: Version) { this.#client = client; this.#version = version; }
  get id(): string { return this.#client.id; }
  get url(): string { return this.#client.host.url(); }
  get type(): string { return 'window'; }
  get frameType(): string { return 'top-level'; }
  get visibilityState(): string { return 'visible'; }
  get focused(): boolean { return true; }
  async focus(): Promise<PageClient> { return this; }
  postMessage(message: any, transfer?: any): void {
    const packed = pack(message, transfer);
    const { container, host } = this.#client;
    if (container) host.task(() => deliver(container, packed, { origin: host.origin, source: this.#version.view(container) }), false);
  }
}

export class PageClients {
  readonly #version: Version;
  constructor(version: Version) { this.#version = version; }
  async matchAll(options?: { includeUncontrolled?: boolean }): Promise<PageClient[]> {
    const { registration } = this.#version;
    return [...registration.state.clients.values()].filter(c => c.controller === this.#version || (options?.includeUncontrolled && !c.host.disposed)).map(c => build(this, PageClient, c, this.#version));
  }
  async get(id: string): Promise<PageClient | undefined> {
    const client = [...this.#version.registration.state.clients.values()].find(c => c.id === id);
    return client && build(this, PageClient, client, this.#version);
  }
  async claim(): Promise<void> {
    const { registration } = this.#version;
    if (registration.active !== this.#version) throw new DOMException('Only the active worker can claim clients.', 'InvalidStateError');
    for (const c of registration.state.clients.values()) if (matching(registration.state, c.host.url()) === registration) registration.control(c);
  }
  async openWindow(): Promise<null> { throw new DOMException('Not allowed to open a window.', 'InvalidAccessError'); }
}

// ---- What pages see

export class PageServiceWorker extends PageEventTarget {
  readonly #version: Version;
  constructor(version: Version) { super(); this.#version = version; }
  get scriptURL(): string { return this.#version.registration.url; }
  get state(): string { return this.#version.state; }
  postMessage(message: any, transfer?: any): void {
    const packed = pack(message, transfer);
    const version = this.#version;
    const host = hostOf(this);
    const client = stateOf(host, true).clients.get(host);
    void version.start(host).then(sandbox => {
      const source = client ? build({ [REALM]: sandbox.realm }, PageClient, client, version) : null;
      sandbox.realm.host.task(() => { void version.fire(sandbox, 'message', { origin: host.origin, source }, packed); });
    }).catch(() => {});
  }
}
handlers(PageServiceWorker, 'statechange', 'error');

export class PageServiceWorkerRegistration extends PageEventTarget {
  readonly #core: Registration;
  constructor(core: Registration) { super(); this.#core = core; }
  get scope(): string { return this.#core.scope; }
  get updateViaCache(): string { return 'imports'; }
  get installing(): PageServiceWorker | null { return this.#core.installing?.view(this) ?? null; }
  get waiting(): PageServiceWorker | null { return this.#core.waiting?.view(this) ?? null; }
  get active(): PageServiceWorker | null { return this.#core.active?.view(this) ?? null; }
  async update(): Promise<PageServiceWorkerRegistration> {
    const core = this.#core;
    if (core.gone) throw new TypeError('Failed to update a ServiceWorker: the registration was removed.');
    const { source } = await loadScript(hostOf(this), core.url);
    const newest = core.installing ?? core.waiting ?? core.active;
    if (newest?.source !== source) {
      const host = hostOf(this);
      const page = core.state.clients.has(host) ? host : [...core.state.clients.keys()][0];
      if (page) await core.install(source, page);
    }
    return this;
  }
  async unregister(): Promise<boolean> {
    if (this.#core.gone) return false;
    this.#core.remove();
    return true;
  }
}
handlers(PageServiceWorkerRegistration, 'updatefound');

async function loadScript(host: PageHost, url: string): Promise<{ source: string; allowed: string | null }> {
  const fail = (why: string) => new TypeError(`Failed to register a ServiceWorker: The script at '${url}' ${why}.`);
  let resp: any;
  try { resp = await host.fetch(url, { [ENGINE]: { headers: { 'Service-Worker': 'script' } } }); } catch { throw fail('could not be fetched'); }
  if (!resp.ok) throw fail(`returned HTTP ${resp.status}`);
  const type = resp.headers.get('content-type') ?? '';
  if (!/^\s*(text|application)\/(x-)?(java|ecma)script\b/i.test(type)) throw new DOMException(`Failed to register a ServiceWorker: The script has an unsupported MIME type ('${type}').`, 'SecurityError');
  return { source: await resp.text(), allowed: resp.headers.get('service-worker-allowed') };
}

export class PageServiceWorkerContainer extends PageEventTarget {
  readonly #client: Client;
  #waiters: Array<() => void> = [];
  constructor() {
    super();
    const host = hostOf(this);
    this.#client = joinClients(host, stateOf(host, true));
    this.#client.container = this;
  }

  get controller(): PageServiceWorker | null { return this.#client.controller?.view(this) ?? null; }
  get #state(): OriginState { return stateOf(hostOf(this), true); }

  get ready(): Promise<PageServiceWorkerRegistration> {
    const find = () => { const r = matching(this.#state, hostOf(this).url()); return r?.active ? r.view(this) : null; };
    const now = find();
    if (now) return Promise.resolve(now);
    return new Promise(resolve => {
      const check = () => { const view = find(); if (view) resolve(view); else this.#waiters.push(check); };
      this.#waiters.push(check);
    });
  }
  _becameReady(): void { for (const check of this.#waiters.splice(0)) check(); }

  async register(url: string | URL, options?: { scope?: string; type?: string }): Promise<PageServiceWorkerRegistration> {
    const host = hostOf(this);
    const script = new URL(String(url), host.url());
    script.hash = '';
    const scope = new URL(options?.scope === undefined ? './' : String(options.scope), options?.scope === undefined ? script : host.url());
    scope.hash = '';
    const refuse = (why: string) => new DOMException(`Failed to register a ServiceWorker for scope ('${scope.href}') with script ('${script.href}'): ${why}`, 'SecurityError');
    if (script.origin !== host.origin || scope.origin !== host.origin) throw refuse('The origin does not match the current origin.');
    const state = this.#state;
    const existing = state.registrations.get(scope.href);
    if (existing && existing.url === script.href && existing.type === options?.type) return existing.view(this);
    const { source, allowed } = await loadScript(host, script.href);
    const top = allowed === null ? new URL('./', script).pathname : new URL(allowed, script).pathname;
    if (!scope.pathname.startsWith(top)) throw refuse(`The path of the provided scope is not under the max scope allowed ('${top}').`);
    const registration = new Registration(state, scope.href, script.href, options?.type);
    try { await registration.install(source, host); } catch (err: any) { throw new TypeError(`Failed to register a ServiceWorker for scope ('${scope.href}') with script ('${script.href}'): ServiceWorker script evaluation failed (${err?.message ?? err})`); }
    state.registrations.get(scope.href)?.remove();
    state.registrations.set(scope.href, registration);
    return registration.view(this);
  }
  async getRegistration(url = ''): Promise<PageServiceWorkerRegistration | undefined> { return matching(this.#state, new URL(String(url), hostOf(this).url()).href)?.view(this); }
  async getRegistrations(): Promise<PageServiceWorkerRegistration[]> { return [...this.#state.registrations.values()].map(r => r.view(this)); }
  startMessages(): void {}
}
handlers(PageServiceWorkerContainer, 'controllerchange', 'message', 'messageerror');

// ---- Cache API

interface Entry { url: string; method: string; vary: Array<[string, string | null]>; requestHeaders: Array<[string, string]>; status: number; statusText: string; headers: Array<[string, string]>; body: Uint8Array | null }
interface MatchOptions { ignoreSearch?: boolean; ignoreMethod?: boolean; ignoreVary?: boolean; cacheName?: string }

const MAX_CACHE_BYTES = 50_000_000;

const requestOf = (owner: any, input: any, init?: any): Request => {
  if (input instanceof Request) return init ? new Request(input, init) : input;
  return new Request(new URL(String(input), hostOf(owner).url()), init);
};

function matches(entry: Entry, request: Request, options: MatchOptions = {}): boolean {
  if (!options.ignoreMethod && request.method !== 'GET') return false;
  const plain = (u: string) => { const url = new URL(u); url.hash = ''; if (options.ignoreSearch) url.search = ''; return url.href; };
  return plain(entry.url) === plain(request.url) && (!!options.ignoreVary || entry.vary.every(([name, value]) => name !== '*' && request.headers.get(name) === value));
}

const responseOf = (e: Entry): Response => (e.status === 0 ? opaqueResponse(new Response(null), 'opaque') : withUrl(new Response(e.body && (e.body.slice() as Uint8Array<ArrayBuffer>), { status: e.status, statusText: e.statusText, headers: e.headers }), e.url));

export class PageCache {
  readonly #entries: Entry[];
  constructor(entries: Entry[]) { this.#entries = entries; }

  async match(request: any, options?: MatchOptions): Promise<Response | undefined> {
    const wanted = requestOf(this, request);
    const found = this.#entries.find(e => matches(e, wanted, options));
    return found && responseOf(found);
  }
  async matchAll(request?: any, options?: MatchOptions): Promise<Response[]> {
    const wanted = request === undefined ? null : requestOf(this, request);
    return this.#entries.filter(e => !wanted || matches(e, wanted, options)).map(responseOf);
  }
  async keys(request?: any, options?: MatchOptions): Promise<Request[]> {
    const wanted = request === undefined ? null : requestOf(this, request);
    return this.#entries.filter(e => !wanted || matches(e, wanted, options)).map(e => new Request(e.url, { method: e.method, headers: e.requestHeaders }));
  }
  async put(request: any, response: any): Promise<void> {
    const key = requestOf(this, request);
    if (!/^https?:/.test(key.url)) throw new TypeError("Failed to execute 'put' on 'Cache': Request scheme is unsupported");
    if (key.method !== 'GET') throw new TypeError(`Failed to execute 'put' on 'Cache': Request method '${key.method}' is unsupported`);
    if (response.status === 206) throw new TypeError("Failed to execute 'put' on 'Cache': Partial response (status code 206) is unsupported");
    if (response.bodyUsed) throw new TypeError("Failed to execute 'put' on 'Cache': Response body is already used");
    const vary = (response.headers.get('vary') ?? '').split(',').map((v: string) => v.trim()).filter(Boolean);
    if (vary.includes('*')) throw new TypeError("Failed to execute 'put' on 'Cache': Vary header contains *");
    const body = response.body ? new Uint8Array(await response.arrayBuffer()) : null;
    const state = stateOf(hostOf(this), true);
    const entry: Entry = {
      url: key.url, method: key.method, vary: vary.map((v: string) => [v, key.headers.get(v)]), requestHeaders: [...(key.headers as any)],
      status: response.status, statusText: response.statusText, headers: [...response.headers], body,
    };
    const at = this.#entries.findIndex(e => matches(e, key));
    const size = (e?: Entry) => e?.body?.length ?? 0;
    const bytes = state.cacheBytes + size(entry) - size(this.#entries[at]);
    if (bytes > MAX_CACHE_BYTES) throw new DOMException('Quota exceeded.', 'QuotaExceededError');
    state.cacheBytes = bytes;
    if (at < 0) this.#entries.push(entry); else this.#entries[at] = entry;
  }
  async add(request: any): Promise<void> { await this.addAll([request]); }
  async addAll(requests: Iterable<any>): Promise<void> {
    const host = hostOf(this);
    const all = await Promise.all([...requests].map(async r => {
      const key = requestOf(this, r);
      const response = await host.fetch(key.url, { headers: Object.fromEntries(key.headers as any), mode: key.mode, credentials: key.credentials });
      if (!response.ok) throw new TypeError(`Failed to execute 'addAll' on 'Cache': Request failed (${key.url}: HTTP ${response.status})`);
      return [key, response];
    }));
    for (const [key, response] of all) await this.put(key, response);
  }
  async delete(request: any, options?: MatchOptions): Promise<boolean> {
    const wanted = requestOf(this, request);
    const state = stateOf(hostOf(this), true);
    let found = false;
    for (let i = this.#entries.length - 1; i >= 0; i--) if (matches(this.#entries[i], wanted, options)) {
      state.cacheBytes -= this.#entries.splice(i, 1)[0].body?.length ?? 0;
      found = true;
    }
    return found;
  }
}

export class PageCacheStorage {
  get #caches(): Map<string, Entry[]> { return stateOf(hostOf(this), true).caches; }
  async open(name: string): Promise<PageCache> {
    const caches = this.#caches;
    let entries = caches.get(String(name));
    if (!entries) caches.set(String(name), (entries = []));
    return build(this, PageCache, entries);
  }
  async has(name: string): Promise<boolean> { return this.#caches.has(String(name)); }
  async keys(): Promise<string[]> { return [...this.#caches.keys()]; }
  async delete(name: string): Promise<boolean> {
    const caches = this.#caches;
    const entries = caches.get(String(name));
    if (entries) stateOf(hostOf(this), true).cacheBytes -= entries.reduce((n, e) => n + (e.body?.length ?? 0), 0);
    return caches.delete(String(name));
  }
  async match(request: any, options?: MatchOptions): Promise<Response | undefined> {
    const wanted = requestOf(this, request);
    for (const [name, entries] of this.#caches) {
      if (options?.cacheName !== undefined && options.cacheName !== name) continue;
      const found = entries.find(e => matches(e, wanted, options));
      if (found) return responseOf(found);
    }
    return undefined;
  }
}

export const SERVICE_CLASSES: Record<string, any> = {
  CacheStorage: PageCacheStorage, Cache: PageCache, ServiceWorker: PageServiceWorker, ServiceWorkerRegistration: PageServiceWorkerRegistration, ServiceWorkerContainer: PageServiceWorkerContainer,
};
export const SERVICE_SCOPE_CLASSES: Record<string, any> = { Clients: PageClients, Client: PageClient };
for (const [name, Class] of Object.entries({ ...SERVICE_CLASSES, ...SERVICE_SCOPE_CLASSES })) nameApiClass(Class, name, true);
