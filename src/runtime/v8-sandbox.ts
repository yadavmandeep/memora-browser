import { selectAll } from '../dom/selector.js';
import vm from 'node:vm';
import { BEACON } from '../network/network-log.js';
import { webcrypto } from 'node:crypto';
import { MemoraDocument, MemoraElement, REALM } from '../dom/node.js';
import { PageMutationObserver, adoptRecords, disconnectAll } from '../dom/mutation-observer.js';
import { mediaChanged } from '../dom/style.js';
import { originOf, type PageHost, type WorkerKind, type WorkerSandbox } from './page-host.js';
import { PageEventSource } from './event-source.js';
import { PageBroadcastChannel, PageMessageChannel, PageMessagePort, open as openMessage, pack } from './messaging.js';
import { PageSharedWorker, PageWorker, fireScope } from './worker.js';
import { IDB_CLASSES, PageIDBFactory } from './indexed-db.js';
import { SERVICE_CLASSES, SERVICE_SCOPE_CLASSES, PageCacheStorage, PageServiceWorkerContainer, attachToServiceWorker, serviceWorkerFetch, serviceWorkersAvailable } from './service-worker.js';
import { ModuleGraph } from './esm-loader.js';
import { counters } from '../engine/metrics.js';
import type { NetworkFetcher } from '../network/fetcher.js';
import { PageFormData, PageDataTransfer } from './file-api.js';
import { createPageWebSocketClass, PageWebSocket, InnerWebSocket } from './websocket.js';
import { PageRealm, defineLazy, nameApiClass, REALM_INTRINSICS_SOURCE } from './realm.js';
import { undiciFull } from '../network/undici.js';
import { generateStealthScript } from '../stealth/fingerprint.js';
import { transformInlineModule } from './esm-loader.js';
import { baselineEnv, evaluateMediaQuery, type SandboxEnv } from '../engine/native-emulation.js';
import { installWindow, type WindowControl } from '../engine/native-window.js';

export class MemoraStorage {
  private data: Map<string, string> = new Map();

  public getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }

  public removeItem(key: string): void {
    this.data.delete(key);
  }

  public clear(): void {
    this.data.clear();
  }

  public key(index: number): string | null {
    const keys = Array.from(this.data.keys());
    return keys[index] ?? null;
  }

  public get length(): number {
    return this.data.size;
  }

  public dump(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.data.entries()) {
      out[k] = v;
    }
    return out;
  }

  public restore(items: Record<string, string>): void {
    this.data.clear();
    for (const [k, v] of Object.entries(items)) {
      this.data.set(k, v);
    }
  }
}

// ── Host code-generation guard ──────────────────────────────────────────────
// Page code runs in a vm context, but the DOM and the APIs it uses are host (Node.js) objects. Every host
// function's `.constructor` is the host's Function, so `document.constructor.constructor('return process')()`
// would run code in the host. The guard replaces `.constructor` on the host's function prototypes with a
// stand-in that refuses to compile code. The global `Function` / `eval` bindings of the host are untouched,
// so the application's own code keeps working; page code has no reference to them.
let codeGenGuardInstalled = false;
function installCodeGenGuard(): void {
  if (codeGenGuardInstalled) return;
  codeGenGuardInstalled = true;
  const ctors: Array<Function> = [
    Function,
    Object.getPrototypeOf(async function () {}).constructor,
    Object.getPrototypeOf(function* () {}).constructor,
    Object.getPrototypeOf(async function* () {}).constructor,
  ];
  for (const Ctor of ctors) {
    const proto = (Ctor as any).prototype;
    const name = Ctor.name;
    const guard = ({
      [name]: function () {
        throw new EvalError(`Orbis: compiling code with the ${name} constructor is disabled (page scripts cannot reach the host)`);
      },
    } as any)[name];
    Object.defineProperty(guard, 'prototype', { value: proto });
    Object.defineProperty(proto, 'constructor', { value: guard, writable: false, enumerable: false, configurable: false });
  }
}

// XMLHttpRequest on top of the page's fetch() (same proxy, cookies, robots and firewall rules), and a
// History object; both created inside the page realm so page code only sees page-realm objects.
const WEB_APIS_SCRIPT = new vm.Script(`(() => {
  const g = globalThis;
  if (!g.XMLHttpRequest) {
    class XMLHttpRequest {
      constructor() {
        this.readyState = 0; this.status = 0; this.statusText = ''; this.responseText = ''; this.response = '';
        this.responseType = ''; this.responseURL = ''; this.timeout = 0; this.withCredentials = false;
        this.onreadystatechange = null; this.onload = null; this.onerror = null; this.onloadend = null;
        this.onabort = null; this.ontimeout = null; this.upload = { addEventListener() {}, removeEventListener() {} };
        this._h = {}; this._l = {}; this._rh = {};
      }
      open(method, url) { this._m = String(method || 'GET').toUpperCase(); this._u = String(url); this.readyState = 1; this._fire('readystatechange'); }
      setRequestHeader(k, v) { this._h[k] = String(v); }
      getResponseHeader(k) { const v = this._rh[String(k).toLowerCase()]; return v === undefined ? null : v; }
      getAllResponseHeaders() { return Object.keys(this._rh).map((k) => k + ': ' + this._rh[k]).join('\\r\\n'); }
      overrideMimeType(type) { this._mime = String(type); }
      addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); }
      removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter((x) => x !== f); }
      _fire(t) {
        const ev = { type: t, target: this, currentTarget: this };
        const h = this['on' + t];
        if (typeof h === 'function') { try { h.call(this, ev); } catch (e) { console.error(String(e)); } }
        for (const f of this._l[t] || []) { try { f.call(this, ev); } catch (e) { console.error(String(e)); } }
      }
      abort() { this._aborted = true; if (this._ac) this._ac.abort(); this.readyState = 0; this._fire('abort'); this._fire('loadend'); }
      send(body) {
        const ac = new AbortController(); this._ac = ac;
        const init = { method: this._m, headers: this._h, signal: ac.signal };
        if (body !== undefined && body !== null && this._m !== 'GET' && this._m !== 'HEAD') init.body = body;
        fetch(this._u, init).then(async (r) => {
          this.status = r.status; this.statusText = r.statusText; this.responseURL = r.url || this._u;
          r.headers.forEach((v, k) => { this._rh[String(k).toLowerCase()] = v; });
          this.readyState = 2; this._fire('readystatechange');
          const type = this.responseType;
          if (type === 'arraybuffer') this.response = await r.arrayBuffer();
          else if (type === 'blob') this.response = await r.blob();
          else {
            // Unlike fetch(), text follows the charset of the Content-Type
            const label = (/charset\s*=\s*"?([^\s;"]+)/i.exec(this._mime || this._rh['content-type'] || '') || [])[1];
            let text;
            try { text = label && !/^utf-?8$/i.test(label) ? new TextDecoder(label).decode(await r.arrayBuffer()) : await r.text(); }
            catch (e) { if (this._aborted) return; text = await r.text(); }
            if (type === '' || type === 'text') this.responseText = text;
            if (type === 'json') { try { this.response = JSON.parse(text); } catch (e) { this.response = null; } }
            else if (type === 'document') this.response = g.DOMParser ? new DOMParser().parseFromString(text, 'text/html') : null;
            else this.response = text;
          }
          if (this._aborted) return;
          this.readyState = 4; this._fire('readystatechange'); this._fire('load'); this._fire('loadend');
        }, () => {
          if (this._aborted) return;
          this.readyState = 4; this._fire('readystatechange'); this._fire('error'); this._fire('loadend');
        });
      }
    }
    XMLHttpRequest.UNSENT = 0; XMLHttpRequest.OPENED = 1; XMLHttpRequest.HEADERS_RECEIVED = 2; XMLHttpRequest.LOADING = 3; XMLHttpRequest.DONE = 4;
    g.XMLHttpRequest = XMLHttpRequest;
  }
  if (!g.history) {
    const setUrl = g.__orbisSetUrl;
    delete g.__orbisSetUrl;
    const entries = [{ state: null, url: location.href }];
    let idx = 0;
    const resolve = (url) => (url === undefined || url === null ? location.href : new URL(String(url), location.href).href);
    g.history = {
      get length() { return entries.length; },
      get state() { return entries[idx].state; },
      scrollRestoration: 'auto',
      pushState(state, _title, url) { const u = resolve(url); entries.splice(idx + 1); entries.push({ state, url: u }); idx++; setUrl(u); },
      replaceState(state, _title, url) { const u = resolve(url); entries[idx] = { state, url: u }; setUrl(u); },
      back() { this.go(-1); },
      forward() { this.go(1); },
      go(n) {
        n = Number(n) || 0;
        if (n === 0) { location.reload(); return; }
        const j = idx + n;
        if (j < 0 || j >= entries.length) return;
        idx = j; setUrl(entries[idx].url);
        const ev = { type: 'popstate', state: entries[idx].state };
        try { if (typeof g.onpopstate === 'function') g.onpopstate(ev); } catch (e) { console.error(String(e)); }
        if (typeof g.dispatchEvent === 'function') g.dispatchEvent(ev);
      },
    };
  }
})();`, { filename: 'orbis-web-apis.js' });

export interface V8ConsoleLog {
  type: 'log' | 'warn' | 'error' | 'info';
  text: string;
  timestamp: number;
}

export interface SandboxOptions {
  // Replaces the global fetch inside the page (proxy / cookie aware)
  fetch?: (input: any, init?: any) => Promise<any>;
  // Storage of the page's origin, kept by the page so it survives navigation
  localStorage?: MemoraStorage;
  sessionStorage?: MemoraStorage;
  // navigator.userAgent (follows --user-agent)
  userAgent?: string;
  // Opens page WebSockets (proxy / cookie / firewall aware). Default: direct undici client
  webSocket?: (url: string, protocols: string[]) => InnerWebSocket;
  // history.pushState / replaceState changed the URL without loading a page
  onUrlChange?: (url: string) => void;
  // location was assigned: a navigation is pending (see takePendingNavigation)
  onNavigationRequested?: () => void;
  // Every console call of the page (CDP Runtime.consoleAPICalled)
  onConsole?: (type: string, args: any[]) => void;
  // Viewport, screen, navigator, locale, timezone, media features... (see engine/native-emulation.ts).
  // Omitted: the baseline every page had before emulation existed
  env?: SandboxEnv;
  // alert/confirm/prompt, answered synchronously. Omitted: accepted (confirm true, prompt its default)
  onDialog?: (type: 'alert' | 'confirm' | 'prompt', message: string, defaultValue?: string) => { accept: boolean; promptText?: string };
  // window.open() / navigation into a new browsing context. Return false to block it (window.open returns null)
  onWindowOpen?: (url: string) => boolean;
  // Omitted: a page. Workers have no document, window or storage objects
  kind?: 'page' | WorkerKind;
  // See PageHost.storageKey
  storageKey?: object;
  createWorker?: (url: string, name: string, kind: WorkerKind, creator: V8Sandbox) => WorkerSandbox;
  // Origin when the URL has none of its own (a worker started from a blob: URL has its page's)
  origin?: string;
  // Loads the modules of a worker
  moduleFetcher?: NetworkFetcher;
  // Service workers and caches (default on, for https: and local pages)
  serviceWorkers?: boolean;
  // Whether a URL belongs to another site than the page; only given when the page load uses waitForReady()
  thirdParty?: (url: string) => boolean;
}

export type DialogKind = 'alert' | 'confirm' | 'prompt';

// Context setup scripts are identical for every page: compile them once and only run
// them per context (saves a parse/compile per navigation).
// window / self / globalThis must be the real global so builtins (eval, Array, ...) and
// globals declared by page scripts are reachable through window.*
// window is an EventTarget (load, message, custom events used by automation scripts)
const PRELUDE_SCRIPT = new vm.Script(`globalThis.window = globalThis; globalThis.self = globalThis; globalThis.top = globalThis; globalThis.parent = globalThis;
(() => {
  const listeners = new Map();
  const heard = Object.create(null);
  globalThis.addEventListener = (type, fn, options) => {
    if (!fn) return;
    heard[type] = true;
    if (!listeners.has(type)) listeners.set(type, new Map());
    if (!listeners.get(type).has(fn)) listeners.get(type).set(fn, !!(options && options.once));
    if (options && options.signal) options.signal.addEventListener('abort', () => globalThis.removeEventListener(type, fn));
  };
  globalThis.removeEventListener = (type, fn) => { listeners.get(type)?.delete(fn); };
  globalThis.dispatchEvent = (event) => {
    for (const [fn, once] of [...(listeners.get(event.type) || [])]) {
      if (event.__immediateStopped) break;
      if (once) listeners.get(event.type).delete(fn);
      try { typeof fn === 'function' ? fn.call(globalThis, event) : fn.handleEvent(event); } catch (e) { console.error(String(e)); }
    }
    return !event.defaultPrevented;
  };
  // Events bubbling up from the document: listeners, then the on<type> property
  globalThis.__orbisWindowEvent = (event) => {
    event.currentTarget = globalThis;
    globalThis.dispatchEvent(event);
    const handler = globalThis['on' + event.type];
    if (typeof handler === 'function') { try { if (handler.call(globalThis, event) === false) event.preventDefault(); } catch (e) { console.error(String(e && e.stack || e)); } }
  };
  globalThis.__orbisWindowEvent.heard = heard;
})();`, { filename: 'memora-prelude.js' });

let stealthScript: vm.Script | undefined;

const SCRIPT_TIMEOUT_MS = 5000;
const SCRIPT_RUNNER_GLOBAL = '__memoraRunPageScripts__';
const RUN_SCRIPTS = new vm.Script(`${SCRIPT_RUNNER_GLOBAL}()`, { filename: 'memora-script-runner.js' });

// Classic-script MIME types (HTML "JavaScript MIME type essence match"); an absent or empty
// type attribute also means classic JavaScript. Anything else (JSON, ld+json, templates,
// text/x-*) is a data block and never executes.
const JS_MIME_TYPES = new Set([
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript',
  'text/x-ecmascript', 'text/x-javascript',
]);

// nomodule: a classic script for browsers without ES modules; every browser that has them skips it
export type ScriptKind = 'classic' | 'module' | 'nomodule' | 'data';

export function scriptKind(script: MemoraElement): ScriptKind {
  const kind = declaredKind(script);
  return kind === 'classic' && script.hasAttribute('nomodule') ? 'nomodule' : kind;
}

function declaredKind(script: MemoraElement): 'classic' | 'module' | 'data' {
  const typeAttr = script.getAttribute('type');
  if (typeAttr === null || typeAttr.trim() === '') {
    const lang = script.getAttribute('language');
    if (lang === null || lang.trim() === '') return 'classic';
    return JS_MIME_TYPES.has(`text/${lang.trim().toLowerCase()}`) ? 'classic' : 'data';
  }
  const type = typeAttr.trim().toLowerCase();
  if (type === 'module') return 'module';
  // essence match: parameters such as ";charset=utf-8" are ignored
  return JS_MIME_TYPES.has(type.split(';')[0].trim()) ? 'classic' : 'data';
}

// One page script ready to run: source plus the element it came from (document.currentScript)
export interface PageScript {
  code: string;
  element?: MemoraElement;
  filename?: string;
}

// Inline classic <script> sources the page would execute, in document order
// (external scripts are fetched and interleaved by MemoraPage)
export function collectRunnableScripts(document: MemoraDocument): string[] {
  const out: string[] = [];
  for (const script of selectAll('script', document)) {
    if (scriptKind(script) !== 'classic' && scriptKind(script) !== 'module') continue;
    if (script.hasAttribute('src')) continue;
    const code = script.textContent;
    if (!code || !code.trim()) continue;
    if (scriptKind(script) === 'classic') {
      out.push(code);
    } else {
      try { out.push(transformInlineModule(code)); } catch { /* ignore */ }
      continue;
    }
  }
  return out;
}

// ---- Async work tracking (fetch / timers) for "settle" after load
// One-shot timers up to this delay keep the page busy; longer ones (and every setInterval) do not. Longer one-shot timers
// are mostly cache expiry and polling, which change nothing on the page
const MAX_TRACKED_TIMER_DELAY_MS = 500;
// A timer scheduled from a timer callback is nested one level deeper; polling loops stop
// counting as pending work past this depth (like the browser's nesting-level clamp)
const MAX_TRACKED_TIMER_NESTING = 10;
// waitForReady(): timers that start each other are a loop (an animation, polling) from this step on, like setInterval
const TIMER_LOOP_NESTING = 3;
// Tasks a page queues with postMessage are short; two sides answering each other forever must still end the wait
const MAX_TRACKED_TASK_NESTING = 500;

// Rejections nobody handles in page code (an async function throwing, an un-awaited fetch
// failing) must not take the whole Node process down: they are reported to the page console.
const contextPromiseProtos = new WeakMap<object, V8Sandbox>();
// Object.prototype of each page realm: tells which page an error object came from
const contextObjectProtos = new WeakMap<object, V8Sandbox>();
function realmOf(value: any): V8Sandbox | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  let proto = value;
  for (let next = Object.getPrototypeOf(proto); next; next = Object.getPrototypeOf(proto)) proto = next;
  return contextObjectProtos.get(proto);
}
const hostPagePromises = new WeakMap<object, V8Sandbox>();
let rejectionGuardInstalled = false;

function installRejectionGuard(): void {
  if (rejectionGuardInstalled) return;
  rejectionGuardInstalled = true;
  process.on('unhandledRejection', (reason: any, promise: Promise<any>) => {
    const owner = hostPagePromises.get(promise) || contextPromiseProtos.get(Object.getPrototypeOf(promise)) || realmOf(reason);
    if (owner) {
      owner.reportError('Uncaught (in promise)', reason);
      return;
    }
    // Not page work: keep Node's default (crash) unless the application handles rejections itself
    if (process.listenerCount('unhandledRejection') > 1) return;
    throw reason;
  });
}

function formatLogArg(a: any): string {
  if (a !== null && typeof a === 'object' && typeof a.message === 'string' && typeof a.stack === 'string') {
    return a.stack || `${a.name}: ${a.message}`;
  }
  if (typeof a === 'object' && a !== null) {
    try { return JSON.stringify(a); } catch { return String(a); }
  }
  return String(a);
}

for (const [Class, name, illegal] of [
  [PageEventSource, 'EventSource'], [PageMessageChannel, 'MessageChannel'], [PageMessagePort, 'MessagePort', true], [PageBroadcastChannel, 'BroadcastChannel'],
  [PageWorker, 'Worker'], [PageSharedWorker, 'SharedWorker'],
] as Array<[Function, string, boolean?]>) nameApiClass(Class, name, illegal);

const GLOBAL_THIS = new vm.Script('globalThis');
const NOTHING = new vm.Script('0', { filename: 'orbis-drain.js' });
// Taken before page code can replace Promise
const PROMISE_TOOLS = new vm.Script(`(() => {
  const P = Promise, done = P.resolve(), { then } = P.prototype, { call } = then;
  const run = call.bind(then, done);
  const indirect = eval;
  return {
    create() { const out = {}; out.promise = new P((a, b) => { out.resolve = a; out.reject = b; }); return out; },
    enqueue(fn) { run(() => { fn(); }); },
    evaluate(code) { indirect(code); },
  };
})()`, { filename: 'orbis-promises.js' });
const PROMISE_PROTO = new vm.Script('Promise.prototype');
const OBJECT_PROTO = new vm.Script('Object.prototype');
const REALM_INTRINSICS = new vm.Script(REALM_INTRINSICS_SOURCE);

export class V8Sandbox {
  private context: vm.Context;
  public readonly realm: PageRealm;
  // The object behind the page's globalThis. Defining a global here skips the vm module's slow property interceptors
  public get globals(): any { return this.context; }
  // globalThis as page code has it: another object than `globals`
  private _globalThis?: any;
  public get globalThis(): any { return (this._globalThis ??= GLOBAL_THIS.runInContext(this.context)); }
  private document: MemoraDocument;
  private url: URL;
  private pendingNavigation: string | null = null;
  // Settle tracking: in-flight fetch()/body reads and short one-shot timers
  private pendingOps = 0;
  private timers = new Map<number, { handle: ReturnType<typeof setTimeout>; tracked: boolean; optional: boolean }>();
  private trackedTimers = 0;
  // waitForReady(): the part of the work above that the page's content does not depend on, and when other work last ended
  private readonly thirdParty?: (url: string) => boolean;
  private readonly optionalResponses = new WeakSet<object>();
  private optionalOps = 0;
  private optionalTimers = 0;
  private lastWorkAt = 0;
  private nextTimerId = 1;
  private timerDepth = 0;
  private wake: (() => void) | null = null;
  private readonly abortController = new AbortController();
  private disposed = false;
  // Open page WebSockets: closed when the page unloads
  private readonly sockets = new Set<PageWebSocket>();
  public readonly localStorage: MemoraStorage;
  public readonly sessionStorage: MemoraStorage;
  public readonly logs: V8ConsoleLog[] = [];
  private consoleHook?: (type: string, args: any[]) => void;
  private env: SandboxEnv;
  private windowControl!: WindowControl;
  // Inside a call that has a time limit already
  private timed = false;
  private readonly resources = new Set<{ dispose(): void }>();
  private readonly observers = new Set<PageMutationObserver>();
  // Work of the page's workers
  public otherWork: Array<() => boolean> = [];
  // Workers: errors go to whoever started the worker, and its creator waits for its work
  public onError?: (message: string, err: unknown) => void;
  public onIdleChange?: () => void;
  private readonly kind: 'page' | WorkerKind;
  private readonly moduleFetcher?: NetworkFetcher;

  constructor(document: MemoraDocument, initialUrl: string = 'about:blank', enableStealth: boolean = true, options: SandboxOptions = {}) {
    this.document = document;
    this.url = new URL(initialUrl);
    this.kind = options.kind ?? 'page';
    this.thirdParty = options.thirdParty;
    this.moduleFetcher = options.moduleFetcher;
    this.consoleHook = options.onConsole;
    this.localStorage = options.localStorage ?? new MemoraStorage();
    this.sessionStorage = options.sessionStorage ?? new MemoraStorage();
    this.env = options.env ?? baselineEnv(options.userAgent);


    const self = this;
    // Assigning location records a navigation the page performs once the script returns
    const navigate = (v: string) => {
      try {
        self.pendingNavigation = new URL(String(v), self.url).toString();
        options.onNavigationRequested?.();
      } catch {
        // invalid URL: browsers throw, scripts usually don't care
      }
    };
    const locationObj = {
      get href(): string { return self.url.href; },
      set href(v: string) { navigate(v); },
      get origin(): string { return self.url.origin; },
      get protocol(): string { return self.url.protocol; },
      get host(): string { return self.url.host; },
      get hostname(): string { return self.url.hostname; },
      get port(): string { return self.url.port; },
      get pathname(): string { return self.url.pathname; },
      get search(): string { return self.url.search; },
      get hash(): string { return self.url.hash; },
      assign: (url: string) => navigate(url),
      replace: (url: string) => navigate(url),
      reload: () => navigate(self.url.href),
      toString: () => self.url.href,
    };

    // userAgent, language(s), onLine, maxTouchPoints and geolocation are live accessors (installWindow)
    const navigatorObj = {
      webdriver: false,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      platform: 'Win32',
      cookieEnabled: true,
      get onLine(): boolean { return !self.env.offline; },
      // Fire-and-forget POST: never delays load or settle
      sendBeacon: (url: string, body?: any): boolean => {
        const target = new URL(String(url), self.url);
        if (!/^https?:$/.test(target.protocol)) throw new TypeError(`Failed to execute 'sendBeacon' on 'Navigator': Beacons are only supported over HTTP(S).`);
        rawFetch(target.href, { method: 'POST', body, keepalive: true, [BEACON]: true }).then((r: any) => r?.body?.cancel?.(), () => {});
        return true;
      },
    };

    const screenObj = {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
    };

    const sandbox = {
      document: this.document,
      location: locationObj,
      navigator: navigatorObj,
      screen: screenObj,
      console: {
        log: (...args: any[]) => this.log('log', args),
        warn: (...args: any[]) => this.log('warn', args),
        error: (...args: any[]) => this.log('error', args),
        info: (...args: any[]) => this.log('info', args),
        debug: (...args: any[]) => this.log('log', args),
      },
      setTimeout: (fn: any, delay?: number, ...args: any[]) => this.addTimer(fn, delay, args, false),
      clearTimeout: (id: any) => this.clearTimer(id),
      setInterval: (fn: any, delay?: number, ...args: any[]) => this.addTimer(fn, delay, args, true),
      clearInterval: (id: any) => this.clearTimer(id),
      queueMicrotask: (fn: () => void) => {
        if (typeof fn !== 'function') throw new TypeError("Failed to execute 'queueMicrotask' on 'Window': parameter 1 is not of type 'Function'.");
        this.microtask(fn);
      },
      crypto: this.pageCrypto(),
      fetch: (input: any, init?: any) => this.toPagePromise(this.trackedFetch(
        this.kind === 'page' ? (i, o) => serviceWorkerFetch(this.realm.host, i, o, () => rawFetch(i, o)) : rawFetch, input, init)),
      WebSocket: createPageWebSocketClass({
        open: (url, protocols) => {
          if (this.disposed) throw new DOMException('The page was unloaded', 'InvalidStateError');
          return options.webSocket
            ? options.webSocket(url, protocols)
            : new (undiciFull().WebSocket)(url, protocols) as unknown as InnerWebSocket;
        },
        baseUrl: () => this.url.href,
        reportError: (err) => this.reportError('Uncaught', err),
        run: fn => { this.guard(fn); },
        track: (ws) => { this.sockets.add(ws); },
        untrack: (ws) => { this.sockets.delete(ws); },
      }),
    };
    const rawFetch = options.fetch || ((input: any, init?: any) => fetch(input, init));

    // Used once by the History object, then removed from the page's global scope
    (sandbox as any).__orbisSetUrl = (u: string) => {
      try {
        self.url = new URL(String(u), self.url);
        options.onUrlChange?.(self.url.href);
      } catch {}
    };

    installCodeGenGuard();
    // Promise callbacks of the page run in a queue of its own, at the end of each call into the page and within that call's
    // time limit. In the queue of the process, code after an await could run forever and nothing would stop it
    this.context = vm.createContext(sandbox, { microtaskMode: 'afterEvaluate' });
    this.promises = PROMISE_TOOLS.runInContext(this.context);
    installRejectionGuard();
    contextPromiseProtos.set(PROMISE_PROTO.runInContext(this.context), this);
    contextObjectProtos.set(OBJECT_PROTO.runInContext(this.context), this);
    // Documents of a page are parsed into its realm; others (a document built by the embedding application) join one now
    this.realm = (document[REALM] as PageRealm | undefined) ?? new PageRealm();
    this.realm.attach({
      intrinsics: REALM_INTRINSICS.runInContext(this.context),
      promise: host => this.toPagePromise(host),
      track: (work, source) => this.track(work, !!source && this.optionalResponses.has(source)),
      run: fn => this.guard(fn),
      enter: fn => this.enter(fn),
      report: err => this.reportError('Uncaught', err),
      host: this.createHost(rawFetch, options),
    });
    if (!document[REALM]) this.realm.place(document);
    this.installPageClasses(sandbox);
    if (options.serviceWorkers !== false && serviceWorkersAvailable(this.realm.host.origin)) this.installServiceWorkers(navigatorObj);
    // window/self/top/parent aliases + window EventTarget, compiled once per process
    PRELUDE_SCRIPT.runInContext(this.context);
    const windowEvent = (this.context as any).__orbisWindowEvent;
    const { heard } = windowEvent;
    (document as any).__window = windowEvent;
    // Whether the window may have a listener: plain lookups that run no page code
    (document as any).__windowHears = (type: string): boolean => {
      if (heard[type]) return true;
      const own = Object.getOwnPropertyDescriptor(this.context, `on${type}`);
      return !!own && (!('value' in own) || typeof own.value === 'function');
    };
    delete (this.context as any).__orbisWindowEvent;
    WEB_APIS_SCRIPT.runInContext(this.context);
    if (this.kind === 'page') this.installPostMessage();
    this.windowControl = installWindow(this.context, {
      env: () => self.env,
      mq: (q: string) => evaluateMediaQuery(q, self.env),
      dialog: (type: DialogKind, message: string, defaultValue?: string) => {
        self.log('info', [`[${type}] ${message}`]);
        const decision = options.onDialog ? options.onDialog(type, message, defaultValue) : { accept: true };
        if (type === 'confirm') return decision.accept;
        if (type === 'prompt') return decision.accept ? (decision.promptText ?? defaultValue ?? '') : null;
        return undefined;
      },
      open: (url: string, target: string) => {
        let href: string;
        try { href = new URL(url, self.url).href; } catch { throw new DOMException(`Failed to execute 'open' on 'Window': Unable to open a window with invalid URL '${url}'.`, 'SyntaxError'); }
        if (target === '_self' || target === '_top' || target === '_parent') {
          navigate(href);
          return href;
        }
        if (!options.onWindowOpen) return null;
        return options.onWindowOpen(href) ? href : null;
      },
    }, navigatorObj);
    this.applyEnvToRealm();

    // Lets the DOM run inline handlers like onclick="..." inside this page's context
    this.document.inlineHandlerCompiler = (code: string) =>
      vm.compileFunction(code, ['event'], { parsingContext: this.context });

    if (enableStealth) {
      try {
        (stealthScript ??= new vm.Script(generateStealthScript(), { filename: 'memora-stealth.js' })).runInContext(this.context);
      } catch (err: any) {
        process.stderr.write(`[Stealth Init Warning]: ${err.message}\n`);
      }
    }
    // The stealth script replaces screen and redefines navigator.languages with constants
    this.windowControl.installAfterStealth();
  }

  private installServiceWorkers(navigator: object): void {
    const { realm } = this;
    const classes = this.kind === 'service' ? { ...SERVICE_CLASSES, ...SERVICE_SCOPE_CLASSES } : SERVICE_CLASSES;
    const entries: Record<string, () => any> = { caches: () => realm.build(PageCacheStorage, []) };
    for (const [name, Host] of Object.entries(classes)) entries[name] = () => realm.expose(Host);
    defineLazy(this.context, entries);
    if (this.kind !== 'page') return;
    let container: PageServiceWorkerContainer | undefined;
    Object.defineProperty(navigator, 'serviceWorker', { get: () => (container ??= realm.build(PageServiceWorkerContainer, [])), configurable: true, enumerable: true });
    attachToServiceWorker(realm.host);
  }

  // window.postMessage
  private installPostMessage(): void {
    this.context.postMessage = (message: any, target?: any, transfer?: any) => {
      const options = target !== null && typeof target === 'object' ? target : { targetOrigin: target, transfer };
      const packed = pack(message, options.transfer);
      const { host } = this.realm;
      const wanted = String(options.targetOrigin ?? '/');
      if (wanted !== '*' && wanted !== '/' && originOf(new URL(wanted).href) !== host.origin) return;
      host.task(() => {
        const { data, ports } = openMessage(packed, this.realm);
        fireScope(this, 'message', { data, ports, origin: host.origin, lastEventId: '', source: this.globalThis });
      });
    };
  }

  // Web API classes and objects as this page's own (see realm.ts)
  private installPageClasses(globals: any): void {
    const { realm } = this;
    const entries: Record<string, () => any> = {
      FormData: () => realm.expose(PageFormData),
      DataTransfer: () => realm.expose(PageDataTransfer),
      MutationObserver: () => this.mutationObserverClass(),
      EventSource: () => realm.expose(PageEventSource),
      MessageChannel: () => realm.expose(PageMessageChannel),
      MessagePort: () => realm.expose(PageMessagePort),
      BroadcastChannel: () => realm.expose(PageBroadcastChannel),
      Worker: () => realm.expose(PageWorker),
      SharedWorker: () => realm.expose(PageSharedWorker),
      indexedDB: () => realm.build(PageIDBFactory, []),
    };
    for (const [name, Host] of Object.entries(IDB_CLASSES)) entries[name] = () => realm.expose(Host);
    for (const Host of [URL, URLSearchParams, Headers, Request, Response, AbortController, AbortSignal, Blob, File]) entries[Host.name] = () => realm.expose(Host as any);
    let storage: ReturnType<typeof realm.facade> | undefined;
    const storages = () => (storage ??= realm.facade('Storage', this.localStorage, this.sessionStorage));
    entries.Storage = () => storages().Class;
    entries.localStorage = () => storages().objects[0];
    entries.sessionStorage = () => storages().objects[1];
    defineLazy(globals, entries);
    for (const name of ['location', 'navigator', 'screen', 'console', 'crypto']) Object.setPrototypeOf(globals[name], realm.objectProto);
    Object.setPrototypeOf(globals.crypto.subtle, realm.objectProto);
  }

  private applyEnvToRealm(): void {
    this.windowControl.zone(this.env.timezoneId, this.env.locale);
    this.windowControl.touch(this.env.hasTouch);
  }

  public getEnv(): SandboxEnv {
    return this.env;
  }

  // Emulation changed: update the live values and fire what a browser fires (resize, media query
  // change listeners, online/offline, geolocation watchers)
  public setEnv(next: SandboxEnv): void {
    const prev = this.env;
    this.env = next;
    if (this.disposed) return;
    mediaChanged(this.document);
    this.applyEnvToRealm();
    if (prev.viewport.width !== next.viewport.width || prev.viewport.height !== next.viewport.height) this.guard(() => this.windowControl.fire('resize'));
    this.guard(() => this.windowControl.mediaChanged());
    if (prev.offline !== next.offline) this.guard(() => this.windowControl.fire(next.offline ? 'offline' : 'online'));
    if (JSON.stringify(prev.geolocation) !== JSON.stringify(next.geolocation)) this.guard(() => this.windowControl.geoChanged());
  }

  // Scrolls the window (fires scroll when the position changed)
  public scrollWindowBy(dx: number, dy: number): void {
    if (!this.disposed) this.guard(() => this.windowControl.scrollBy(dx, dy));
  }

  public updateUrl(newUrl: string): void {
    try {
      this.url = new URL(newUrl);
    } catch {
      // keep previous
    }
  }

  public hasPendingNavigation(): boolean {
    return this.pendingNavigation !== null;
  }

  public takePendingNavigation(): string | null {
    const nav = this.pendingNavigation;
    this.pendingNavigation = null;
    return nav;
  }

  // Runs a WebDriver-style function body with arguments; returns the raw value
  public callFunction(body: string, args: any[], timeoutMs: number = 30000): any {
    const fn = vm.runInContext(`(function() {\n${body}\n})`, this.context, { timeout: timeoutMs });
    return this.runTimed(() => fn.apply(null, args), timeoutMs);
  }

  // Runs one of the engine's own scripts, compiled once per process. No `timeout`: a watchdog thread per call costs more
  // than these scripts take, and they do not run page code
  public runEngineScript(script: vm.Script): any {
    return script.runInContext(this.context);
  }

  // Evaluates code and returns the raw value (throws on error); used by CDP remote objects
  public evaluateRaw(code: string, timeoutMs: number = 30000): any {
    return this.limited(() => vm.runInContext(code, this.context, { timeout: timeoutMs }));
  }

  public evaluate(code: string): any {
    try {
      const result = this.limited(() => vm.runInContext(code, this.context, {
        timeout: 5000,
        displayErrors: true,
      }));
      return { success: true, result: serializeV8Result(result) };
    } catch (err: any) {
      return { success: false, error: err.message || String(err) };
    }
  }

  public executeScriptElements(scripts: Array<string | PageScript> = collectRunnableScripts(this.document)): void {
    // Completion values of page scripts are discarded, so evaluate()'s serialization is skipped.
    // A vm `timeout` starts a watchdog thread per call (~0.2 ms each), so all scripts of the page
    // run inside ONE timed call: a host function runs them one by one (each as its own classic
    // script, sharing the global lexical scope like a browser does). An exception in one script
    // is caught and the next one runs; a script that exhausts the time budget is terminated and
    // execution continues with the following script under a fresh budget.
    if (this.disposed) return;
    const doc = this.document;
    let next = 0;
    const runAll = () => {
      for (; next < scripts.length; next++) {
        const s = scripts[next];
        const code = typeof s === 'string' ? s : s.code;
        doc.currentScript = typeof s === 'string' ? null : s.element ?? null;
        try {
          vm.runInContext(code, this.context, typeof s !== 'string' && s.filename ? { filename: s.filename } : undefined);
        } catch (err) {
          // graceful execution: a failing script does not stop the next one
          this.reportError('Uncaught', err);
        }
      }
    };
    while (next < scripts.length) {
      Object.defineProperty(this.context, SCRIPT_RUNNER_GLOBAL, { value: runAll, configurable: true, writable: false, enumerable: false });
      try {
        this.limited(() => RUN_SCRIPTS.runInContext(this.context, { timeout: SCRIPT_TIMEOUT_MS }));
      } catch (_) {
        // timed out (or terminated): skip the script that was running
        this.terminated();
        next++;
      } finally {
        delete (this.context as any)[SCRIPT_RUNNER_GLOBAL];
        doc.currentScript = null;
      }
    }
  }

  // Runs an inline script the page just inserted: right now, in the middle of the script that inserted it
  public runInserted(script: PageScript): void {
    if (this.disposed) return;
    const doc = this.document;
    const outer = doc.currentScript;
    doc.currentScript = script.element ?? null;
    try {
      // vm runs the page's waiting promise callbacks after a script, which is too early inside another one. eval does not,
      // but keeps let, const and class to itself, and var in strict code
      const { code, filename } = script;
      this.guard(() => (this.timed && !/\b(let|const|class|use strict)\b/.test(code)
        ? this.promises.evaluate(code)
        : vm.runInContext(code, this.context, filename ? { filename } : undefined)));
    } finally { doc.currentScript = outer; }
  }

  // Marks the time a call with its own limit runs: page code calling back into the engine needs no second one
  private limited<T>(fn: () => T): T {
    const outer = this.timed;
    this.timed = true;
    try { return fn(); } finally {
      this.timed = outer;
      if (!outer && this.linked.size) this.drainLinked();
    }
  }

  // Runs page code called by the engine (timers, event listeners). Errors, including the time limit, go to the page console
  public guard<T>(fn: () => T): T | undefined {
    try {
      return this.enter(fn);
    } catch (err) {
      this.reportError('Uncaught', err);
      return undefined;
    }
  }

  private createHost(rawFetch: (input: any, init?: any) => Promise<any>, options: SandboxOptions): PageHost {
    const self = this;
    return {
      url: () => self.url.href,
      get origin() { return options.origin ?? originOf(self.url.href); },
      get disposed() { return self.disposed; },
      signal: this.abortController.signal,
      fetch: (input, init) => {
        const signal = init?.signal ? AbortSignal.any([init.signal, self.abortController.signal]) : self.abortController.signal;
        return Promise.resolve().then(() => rawFetch(input, { ...(init || {}), signal }));
      },
      track: work => self.track(work),
      task: (fn, tracked = true, delayMs = 0) => self.addTask(fn, tracked, delayMs),
      run: fn => self.guard(fn),
      report: err => self.reportError('Uncaught', err),
      log: (type, text) => self.log(type, [text]),
      own: resource => { self.resources.add(resource); return () => { self.resources.delete(resource); }; },
      storageKey: options.storageKey ?? this,
      createWorker: (url, name, kind) => {
        if (!options.createWorker) throw new DOMException('Workers are not available here', 'NotSupportedError');
        return options.createWorker(url, name, kind, self);
      },
    };
  }

  // The nesting depth of messages the page sends itself while handling one (a scheduler working in slices)
  private taskDepth = 0;
  private addTask(fn: () => void, tracked: boolean, delayMs: number): void {
    if (this.disposed) return;
    const depth = this.taskDepth + 1;
    const counted = tracked && depth <= MAX_TRACKED_TASK_NESTING;
    if (counted) this.pendingOps++;
    const run = () => {
      if (!this.disposed) {
        this.taskDepth = depth;
        this.guard(fn);
        this.taskDepth = 0;
      }
      // Its promise continuations run first: work they start counts by then
      if (counted) setImmediate(() => { this.pendingOps--; this.notify(); });
    };
    if (delayMs > 0) setTimeout(run, delayMs).unref(); else setImmediate(run);
  }

  private mutationObserverClass(): any {
    const { observers } = this;
    const host = {
      microtask: (fn: () => void) => { if (!this.disposed) this.microtask(fn); },
      task: (fn: () => void) => this.addTask(fn, false, 0),
      call: (callback: Function, observer: PageMutationObserver, records: any[]) => {
        if (this.disposed) return;
        for (const r of adoptRecords(records, records[0].target)) this.realm.adopt(r);
        try { callback.call(observer, this.realm.list(records), observer); } catch (err) { this.reportError('Uncaught', err); }
      },
    };
    const Host = class MutationObserver extends PageMutationObserver {
      constructor(callback: Function) { super(host, callback); observers.add(this); }
      public takeRecords() { const r = super.takeRecords(); return r.length ? adoptRecords(r, r[0].target) : r; }
    };
    return this.realm.expose(Host);
  }

  // Runs one classic script and the microtasks it queued; resolves when both are done
  public async runScriptElement(script: PageScript): Promise<void> {
    this.executeScriptElements([script]);
    this.document.currentScript = script.element ?? null;
    await new Promise<void>(r => setImmediate(r));
    if (this.document.currentScript === script.element) this.document.currentScript = null;
  }

  // Runs host-driven page code (module evaluation) under the page script time limit
  public runTimed<T>(fn: () => T, timeoutMs: number = SCRIPT_TIMEOUT_MS): T | undefined {
    if (this.disposed) return undefined;
    Object.defineProperty(this.context, SCRIPT_RUNNER_GLOBAL, { value: fn, configurable: true, writable: false, enumerable: false });
    try {
      return this.limited(() => RUN_SCRIPTS.runInContext(this.context, { timeout: timeoutMs, displayErrors: false }));
    } catch (err: any) {
      if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
        this.overruns++;
        counters.scriptsTerminated++;
        throw new Error(`Script terminated after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      delete (this.context as any)[SCRIPT_RUNNER_GLOBAL];
    }
  }

  // Runs a worker script. Unlike page scripts, errors go to the caller (importScripts() throws them)
  public runClassic(code: string, url: string): void {
    if (this.disposed) return;
    if (this.timed) vm.runInContext(code, this.context, { filename: url });
    else this.limited(() => vm.runInContext(code, this.context, { filename: url, timeout: SCRIPT_TIMEOUT_MS }));
  }

  // Module script of a worker
  private modules?: ModuleGraph;
  public async loadModule(url: string, source?: string): Promise<void> {
    this.modules ??= new ModuleGraph({ fetcher: this.moduleFetcher!, baseUrl: url, importMap: {}, pageUrl: url, sandbox: () => this });
    const graph = this.modules;
    const record = source === undefined ? await graph.load(url) : await graph.loadInline(source);
    await this.runTimed(() => graph.evaluate(record));
  }

  public get busy(): boolean { return !this.disposed && !this.isIdle(); }

  // Compiles a strict function body inside the page realm
  public compileFunction(body: string, params: string[], filename: string): Function {
    // Compiled without running anything, which would run the page's promise callbacks early
    return vm.compileFunction(`"use strict"; ${body}`, params, { parsingContext: this.context, filename });
  }

  // Wraps async host work as a function returning a page-realm promise. The work counts as pending page work
  // (settle), and a rejection nobody handles is reported to the page console like any other
  public pagePromise(work: (...args: any[]) => Promise<any>): (...args: any[]) => Promise<any> {
    return (...args) => this.toPagePromise(this.track(work(...args)));
  }

  // Host promises handed to page code: a chain the page builds on one (fetch(url).then(...)) would be a host
  // promise too, and its unhandled rejection would end the Node process instead of reaching the page console
  private promises: { create(): { promise: Promise<any>; resolve(v: any): void; reject(e: any): void }; enqueue(fn: () => void): void; evaluate(code: string): void };
  private toPagePromise(host: Promise<any>): Promise<any> {
    const { promise, resolve, reject } = this.promises.create();
    host.then(v => { resolve(this.realm.adopt(v)); this.drain(); }, e => { reject(e); this.drain(); });
    return promise;
  }

  private microtask(fn: () => void): void {
    this.promises.enqueue(() => { try { fn(); } catch (err) { this.reportError('Uncaught', err); } });
    this.drainSoon();
  }

  // Runs the promise callbacks waiting in the page's queue. Calls into the page do so by themselves; this is for what the
  // engine settled or queued in between
  public drain(): void {
    if (this.timed) return;
    try {
      this.limited(() => NOTHING.runInContext(this.context, { timeout: SCRIPT_TIMEOUT_MS }));
    } catch { this.terminated(); }
    this.drainLinked();
  }
  private draining = false;
  private drainSoon(): void {
    if (this.timed || this.draining) return;
    this.draining = true;
    queueMicrotask(() => { this.draining = false; this.drain(); });
  }

  // For host code waiting on a page value. `await` would leave its first step in the page's queue, which nobody runs then
  public settled(value: any): Promise<any> {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return Promise.resolve(value);
    return new Promise((resolve, reject) => {
      this.enter(() => {
        try {
          const { then } = value;
          if (typeof then === 'function') then.call(value, resolve, reject);
          else resolve(value);
        } catch (err) { reject(err); }
      });
    });
  }

  // Times page code ran into its time limit
  private overruns = 0;
  private terminated(): void {
    this.overruns++;
    counters.scriptsTerminated++;
    this.log('error', [`Script terminated after ${SCRIPT_TIMEOUT_MS}ms`]);
  }

  // Same-origin frames this page's code can call into, and the other way round: a call leaves work in the other's queue
  private readonly linked = new Set<V8Sandbox>();
  public link(other: V8Sandbox): void {
    if (other === this) return;
    this.linked.add(other);
    other.linked.add(this);
  }
  private drainLinked(): void {
    for (const other of this.linked) {
      if (other.disposed) this.linked.delete(other);
      else if (!other.timed) { try { other.limited(() => NOTHING.runInContext(other.context, { timeout: SCRIPT_TIMEOUT_MS })); } catch { other.terminated(); } }
    }
  }

  // Calls page code from the engine: under the time limit, unless a call with one is running already. Errors are thrown
  public enter<T>(fn: () => T): T | undefined { return this.timed ? fn() : this.runTimed(fn); }

  // ---- console

  public log(type: V8ConsoleLog['type'], args: any[]): void {
    this.logs.push({ type, text: args.map(formatLogArg).join(' '), timestamp: Date.now() });
    try {
      this.consoleHook?.(type, args);
    } catch {}
  }

  public reportError(prefix: string, err: any): void {
    if (this.onError) { this.onError(String(err?.message ?? err), err); return; }
    this.log('error', [`${prefix} ${formatLogArg(err)}`]);
  }

  // ---- timers (ids are per page; every handle is unref'd and cleared on dispose)

  private addTimer(fn: any, delay: any, args: any[], repeat: boolean): number {
    if (this.disposed) return 0;
    const id = this.nextTimerId++;
    const ms = Math.max(0, Number(delay) || 0);
    const depth = this.timerDepth + 1;
    const tracked = !repeat && ms <= MAX_TRACKED_TIMER_DELAY_MS && depth <= MAX_TRACKED_TIMER_NESTING;
    const optional = tracked && !!this.thirdParty && (depth >= TIMER_LOOP_NESTING || this.calledByThirdParty());
    const callback = typeof fn === 'function' ? fn : null;
    const source = callback ? null : String(fn);
    const run = () => {
      if (this.disposed) return;
      const prevDepth = this.timerDepth;
      const { overruns } = this;
      this.timerDepth = depth;
      const doc = this.document;
      const script = doc.currentScript;
      doc.currentScript = null;
      try {
        this.guard(() => (callback ? callback.apply(undefined, args) : vm.runInContext(source!, this.context)));
      } finally {
        this.timerDepth = prevDepth;
        doc.currentScript = script;
        // removed after the callback so work it starts (fetch, nested timer) is already counted
        if (!repeat) this.removeTimer(id);
        // It would block the process again and again
        else if (this.overruns !== overruns) this.clearTimer(id);
      }
    };
    const handle = repeat ? setInterval(run, Math.max(ms, 1)) : setTimeout(run, ms);
    // Page timers never keep the Node process alive on their own (navigation / settle waits do)
    handle.unref();
    this.timers.set(id, { handle, tracked, optional });
    if (tracked) this.trackedTimers++;
    if (optional) this.optionalTimers++;
    return id;
  }

  private removeTimer(id: number): void {
    const t = this.timers.get(id);
    if (!t) return;
    this.timers.delete(id);
    if (t.tracked) {
      this.trackedTimers--;
      if (t.optional) this.optionalTimers--;
      else this.lastWorkAt = Date.now();
      this.notify();
    }
  }

  private clearTimer(id: any): void {
    const key = Number(id);
    const t = this.timers.get(key);
    if (!t) return;
    clearTimeout(t.handle);
    clearInterval(t.handle);
    this.removeTimer(key);
  }

  // ---- fetch tracking

  private track<T>(p: Promise<T>, optional = false): Promise<T> {
    this.pendingOps++;
    if (optional) this.optionalOps++;
    const tracked = p.finally(() => {
      this.pendingOps--;
      if (optional) this.optionalOps--;
      else this.lastWorkAt = Date.now();
      this.notify();
    });
    hostPagePromises.set(tracked, this);
    return tracked;
  }

  private trackedFetch(rawFetch: (input: any, init?: any) => Promise<any>, input: any, init?: any): Promise<any> {
    if (this.disposed) {
      const p = Promise.reject(new TypeError('Failed to fetch: page was unloaded'));
      hostPagePromises.set(p, this);
      return p;
    }
    const pageSignal: AbortSignal | undefined = init?.signal ?? undefined;
    const signal = pageSignal ? AbortSignal.any([pageSignal, this.abortController.signal]) : this.abortController.signal;
    const request = Promise.resolve()
      .then(() => rawFetch(input, { ...(init || {}), signal }));
    // keepalive: the page does not wait for the answer (analytics), so neither does whoever waits for the page
    if (init?.keepalive ?? (input instanceof Request && input.keepalive)) {
      hostPagePromises.set(request, this);
      return request;
    }
    const optional = this.isOptionalRequest(input, init);
    return this.track(optional ? request.then(resp => { this.optionalResponses.add(resp); return resp; }) : request, optional);
  }

  // Requests that do not decide what this page shows: prefetches of other pages, and what a script of another site
  // asks another site for (analytics, ads, chat widgets). Only judged for waitForReady()
  private isOptionalRequest(input: any, init?: any): boolean {
    if (!this.thirdParty) return false;
    try {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (headers.has('next-router-prefetch') || ['purpose', 'sec-purpose', 'x-purpose', 'x-moz'].some(h => /\bprefetch\b/i.test(headers.get(h) ?? ''))) return true;
      return this.thirdParty(new URL(String(input?.url ?? input), this.url).href) && this.calledByThirdParty();
    } catch { return false; }
  }

  // Whether only scripts of other sites are on the call stack. Inline and unknown code counts as the page's own
  private calledByThirdParty(): boolean {
    if (!this.thirdParty) return false;
    const { stackTraceLimit } = Error;
    Error.stackTraceLimit = 100;
    const stack = String(new Error().stack);
    Error.stackTraceLimit = stackTraceLimit;
    if (stack.includes('evalmachine.<anonymous>')) return false;
    const scripts = new Set(stack.match(/https?:\/\/[^\s()]+?(?=:\d+:\d+)/g));
    return scripts.size > 0 && [...scripts].every(this.thirdParty);
  }

  // Web Crypto; subtle's promises become page-realm ones
  private pageCrypto(): object {
    const subtle: Record<string, Function> = {};
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(webcrypto.subtle))) {
      const fn = (webcrypto.subtle as any)[name];
      if (name !== 'constructor' && typeof fn === 'function') subtle[name] = (...args: any[]) => this.toPagePromise(this.track(fn.apply(webcrypto.subtle, args)));
    }
    return {
      getRandomValues: (array: any) => webcrypto.getRandomValues(array),
      randomUUID: () => webcrypto.randomUUID(),
      subtle,
    };
  }

  public get pendingWork(): { fetches: number; timers: number } {
    return { fetches: this.pendingOps, timers: this.trackedTimers };
  }

  private isIdle(): boolean {
    return this.pendingOps <= 0 && this.trackedTimers <= 0 && !this.otherWork.some(busy => busy());
  }

  public notify(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
    this.onIdleChange?.();
  }

  // Resolves once the page has no in-flight fetch()/body reads and no pending short timers,
  // and the microtask queue has drained (promise chains of finished requests ran). Repeating
  // timers, long timeouts and deeply nested timer chains are ignored. Returns false when the
  // timeout elapsed first.
  public async waitForIdle(timeoutMs: number = 5000): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const turn = () => new Promise<void>(r => setImmediate(r));
    while (!this.disposed) {
      // one macrotask turn: every microtask queued so far (promise continuations) has run
      await turn();
      this.drain();
      if (this.isIdle()) {
        await turn();
        if (this.isIdle()) return true;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { if (this.wake === done) this.wake = null; resolve(); }, remaining);
        this.wake = done;
      });
    }
    return true;
  }

  // Resolves once nothing the page's own content depends on is pending and `view` has been the same for quietMs; at the
  // latest when waitForIdle() would. view() describes what the page shows, or is null while it is empty or loading.
  // Returns false when the timeout elapsed first
  public async waitForReady(timeoutMs: number, quietMs: number, view: () => string | null): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let shown: string | null = null;
    let since = Date.now();
    while (!this.disposed) {
      await new Promise<void>(r => setImmediate(r));
      this.drain();
      if (this.isIdle()) {
        await new Promise<void>(r => setImmediate(r));
        if (this.isIdle()) return true;
      }
      const start = Date.now();
      const now = view();
      if (now === null || now !== shown) { shown = now; since = start; }
      const blocked = this.pendingOps > this.optionalOps || this.trackedTimers > this.optionalTimers || this.otherWork.some(busy => busy());
      if (!blocked && shown !== null && start - Math.max(since, this.lastWorkAt) >= quietMs) return true;
      if (start >= deadline) return false;
      // Large pages take longer to look at: spend at most a fifth of the time on it
      await new Promise<void>(r => setTimeout(r, Math.min(Math.max(15, (Date.now() - start) * 4), Math.max(1, deadline - Date.now()))));
    }
    return true;
  }

  // Page unload: stop timers and abort in-flight requests; later callbacks become no-ops
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.timers.values()) {
      clearTimeout(t.handle);
      clearInterval(t.handle);
    }
    this.timers.clear();
    this.trackedTimers = 0;
    this.optionalTimers = 0;
    for (const ws of this.sockets) ws.shutdown();
    this.sockets.clear();
    for (const r of [...this.resources]) r.dispose();
    this.resources.clear();
    this.otherWork = [];
    disconnectAll(this.observers);
    this.observers.clear();
    this.abortController.abort();
    this.notify();
  }

  public get isDisposed(): boolean {
    return this.disposed;
  }
}

function serializeV8Result(val: any): any {
  if (val === undefined) return { type: 'undefined' };
  if (val === null) return { type: 'null', value: null };
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean') {
    return { type: t, value: val };
  }
  if (Array.isArray(val)) {
    return { type: 'object', subtype: 'array', value: val.slice(0, 50).map(serializeV8Result) };
  }
  if (val instanceof MemoraElement) {
    return { type: 'object', subtype: 'node', description: `<${val.localName}>` };
  }
  if (typeof val === 'object') {
    try {
      return { type: 'object', value: JSON.parse(JSON.stringify(val)) };
    } catch {
      return { type: 'object', description: Object.prototype.toString.call(val) };
    }
  }
  return { type: t, description: String(val) };
}
