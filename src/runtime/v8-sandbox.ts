import { selectAll } from '../dom/selector.js';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { MemoraDocument, MemoraElement, REALM } from '../dom/node.js';
import { PageFormData, PageDataTransfer } from './file-api.js';
import { createPageWebSocketClass, PageWebSocket, InnerWebSocket } from './websocket.js';
import { PageRealm, defineLazy, REALM_INTRINSICS_SOURCE } from './realm.js';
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
      overrideMimeType() {}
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
          const text = await r.text();
          this.responseText = text;
          if (this.responseType === 'json') { try { this.response = JSON.parse(text); } catch (e) { this.response = null; } }
          else this.response = text;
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
  globalThis.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  globalThis.removeEventListener = (type, fn) => { listeners.get(type)?.delete(fn); };
  globalThis.dispatchEvent = (event) => {
    for (const fn of [...(listeners.get(event.type) || [])]) {
      try { typeof fn === 'function' ? fn.call(globalThis, event) : fn.handleEvent(event); } catch (e) { console.error(String(e)); }
    }
    return !event.defaultPrevented;
  };
  // DOM mutations are not observable yet; scripts may still construct observers
  globalThis.MutationObserver = class MutationObserver {
    constructor(callback) { this.callback = callback; }
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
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
// One-shot timers up to this delay keep the page busy; longer ones (and every setInterval) do not
const MAX_TRACKED_TIMER_DELAY_MS = 1000;
// A timer scheduled from a timer callback is nested one level deeper; polling loops stop
// counting as pending work past this depth (like the browser's nesting-level clamp)
const MAX_TRACKED_TIMER_NESTING = 10;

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

const PROMISE_PROTO = new vm.Script('Promise.prototype');
const OBJECT_PROTO = new vm.Script('Object.prototype');
const REALM_INTRINSICS = new vm.Script(REALM_INTRINSICS_SOURCE);

export class V8Sandbox {
  private context: vm.Context;
  public readonly realm: PageRealm;
  // The object behind the page's globalThis. Defining a global here skips the vm module's slow property interceptors
  public get globals(): any { return this.context; }
  private document: MemoraDocument;
  private url: URL;
  private pendingNavigation: string | null = null;
  // Settle tracking: in-flight fetch()/body reads and short one-shot timers
  private pendingOps = 0;
  private timers = new Map<number, { handle: ReturnType<typeof setTimeout>; tracked: boolean }>();
  private trackedTimers = 0;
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

  constructor(document: MemoraDocument, initialUrl: string = 'about:blank', enableStealth: boolean = true, options: SandboxOptions = {}) {
    this.document = document;
    this.url = new URL(initialUrl);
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
        rawFetch(target.href, { method: 'POST', body, keepalive: true }).then((r: any) => r?.body?.cancel?.(), () => {});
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
      queueMicrotask: (fn: () => void) => queueMicrotask(() => {
        try { fn(); } catch (err) { this.reportError('Uncaught', err); }
      }),
      crypto: this.pageCrypto(),
      fetch: (input: any, init?: any) => this.toPagePromise(this.trackedFetch(rawFetch, input, init)),
      WebSocket: createPageWebSocketClass({
        open: (url, protocols) => {
          if (this.disposed) throw new DOMException('The page was unloaded', 'InvalidStateError');
          return options.webSocket
            ? options.webSocket(url, protocols)
            : new (undiciFull().WebSocket)(url, protocols) as unknown as InnerWebSocket;
        },
        baseUrl: () => this.url.href,
        reportError: (err) => this.reportError('Uncaught', err),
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
    this.context = vm.createContext(sandbox);
    installRejectionGuard();
    contextPromiseProtos.set(PROMISE_PROTO.runInContext(this.context), this);
    contextObjectProtos.set(OBJECT_PROTO.runInContext(this.context), this);
    // Documents of a page are parsed into its realm; others (a document built by the embedding application) join one now
    this.realm = (document[REALM] as PageRealm | undefined) ?? new PageRealm();
    this.realm.attach({
      intrinsics: REALM_INTRINSICS.runInContext(this.context),
      promise: host => this.toPagePromise(host),
      track: work => this.track(work),
    });
    if (!document[REALM]) this.realm.place(document);
    this.installPageClasses(sandbox);
    // window/self/top/parent aliases + window EventTarget, compiled once per process
    PRELUDE_SCRIPT.runInContext(this.context);
    WEB_APIS_SCRIPT.runInContext(this.context);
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
      vm.runInContext(`(function(event) {\n${code}\n})`, this.context);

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

  // Web API classes and objects as this page's own (see realm.ts)
  private installPageClasses(globals: any): void {
    const { realm } = this;
    const entries: Record<string, () => any> = {
      FormData: () => realm.expose(PageFormData),
      DataTransfer: () => realm.expose(PageDataTransfer),
    };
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
    this.windowControl.st.tz = this.env.timezoneId;
    this.windowControl.st.locale = this.env.locale;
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
    this.applyEnvToRealm();
    if (prev.viewport.width !== next.viewport.width || prev.viewport.height !== next.viewport.height) this.windowControl.fire('resize');
    this.windowControl.mediaChanged();
    if (prev.offline !== next.offline) this.windowControl.fire(next.offline ? 'offline' : 'online');
    if (JSON.stringify(prev.geolocation) !== JSON.stringify(next.geolocation)) this.windowControl.geoChanged();
  }

  // Scrolls the window (fires scroll when the position changed)
  public scrollWindowBy(dx: number, dy: number): void {
    if (!this.disposed) this.windowControl.scrollBy(dx, dy);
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
    return fn.apply(null, args);
  }

  // Runs one of the engine's own scripts, compiled once per process. No `timeout`: a watchdog thread per call costs more
  // than these scripts take, and they do not run page code
  public runEngineScript(script: vm.Script): any {
    return script.runInContext(this.context);
  }

  // Evaluates code and returns the raw value (throws on error); used by CDP remote objects
  public evaluateRaw(code: string, timeoutMs: number = 30000): any {
    return vm.runInContext(code, this.context, { timeout: timeoutMs });
  }

  public evaluate(code: string): any {
    try {
      const result = vm.runInContext(code, this.context, {
        timeout: 5000,
        displayErrors: true,
      });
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
        RUN_SCRIPTS.runInContext(this.context, { timeout: SCRIPT_TIMEOUT_MS });
      } catch (_) {
        // timed out (or terminated): skip the script that was running
        this.log('error', [`Script terminated after ${SCRIPT_TIMEOUT_MS}ms`]);
        next++;
      } finally {
        delete (this.context as any)[SCRIPT_RUNNER_GLOBAL];
        doc.currentScript = null;
      }
    }
  }

  // Runs one classic script and the microtasks it queued; resolves when both are done
  public async runScriptElement(script: PageScript): Promise<void> {
    this.executeScriptElements([script]);
    this.document.currentScript = script.element ?? null;
    await new Promise<void>(r => setImmediate(r));
    if (this.document.currentScript === script.element) this.document.currentScript = null;
  }

  // Runs host-driven page code (module evaluation) under the page script time limit
  public runTimed<T>(fn: () => T): T | undefined {
    if (this.disposed) return undefined;
    Object.defineProperty(this.context, SCRIPT_RUNNER_GLOBAL, { value: fn, configurable: true, writable: false, enumerable: false });
    try {
      return RUN_SCRIPTS.runInContext(this.context, { timeout: SCRIPT_TIMEOUT_MS, displayErrors: false });
    } catch (err: any) {
      if (err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw new Error(`Script terminated after ${SCRIPT_TIMEOUT_MS}ms`);
      throw err;
    } finally {
      delete (this.context as any)[SCRIPT_RUNNER_GLOBAL];
    }
  }

  // Compiles a strict function body inside the page realm
  public compileFunction(body: string, params: string[], filename: string): Function {
    return vm.runInContext(`(function (${params.join(', ')}) { "use strict"; ${body}\n})`, this.context, { filename });
  }

  // Wraps async host work as a function returning a page-realm promise. The work counts as pending page work
  // (settle), and a rejection nobody handles is reported to the page console like any other
  public pagePromise(work: (...args: any[]) => Promise<any>): (...args: any[]) => Promise<any> {
    return (...args) => this.toPagePromise(this.track(work(...args)));
  }

  // Host promises handed to page code: a chain the page builds on one (fetch(url).then(...)) would be a host
  // promise too, and its unhandled rejection would end the Node process instead of reaching the page console
  private newPagePromise?: (host: Promise<any>, adopt: (v: any) => any) => Promise<any>;
  private toPagePromise(host: Promise<any>): Promise<any> {
    this.newPagePromise ??= vm.runInContext('((host, adopt) => new Promise((resolve, reject) => { host.then((v) => resolve(adopt(v)), reject); }))', this.context) as NonNullable<V8Sandbox['newPagePromise']>;
    return this.newPagePromise(host, v => this.realm.adopt(v));
  }

  // ---- console

  public log(type: V8ConsoleLog['type'], args: any[]): void {
    this.logs.push({ type, text: args.map(formatLogArg).join(' '), timestamp: Date.now() });
    try {
      this.consoleHook?.(type, args);
    } catch {}
  }

  public reportError(prefix: string, err: any): void {
    this.log('error', [`${prefix} ${formatLogArg(err)}`]);
  }

  // ---- timers (ids are per page; every handle is unref'd and cleared on dispose)

  private addTimer(fn: any, delay: any, args: any[], repeat: boolean): number {
    if (this.disposed) return 0;
    const id = this.nextTimerId++;
    const ms = Math.max(0, Number(delay) || 0);
    const depth = this.timerDepth + 1;
    const tracked = !repeat && ms <= MAX_TRACKED_TIMER_DELAY_MS && depth <= MAX_TRACKED_TIMER_NESTING;
    const callback = typeof fn === 'function' ? fn : null;
    const source = callback ? null : String(fn);
    const run = () => {
      if (this.disposed) return;
      const prevDepth = this.timerDepth;
      this.timerDepth = depth;
      const doc = this.document;
      const script = doc.currentScript;
      doc.currentScript = null;
      try {
        if (callback) callback.apply(undefined, args);
        else vm.runInContext(source!, this.context);
      } catch (err) {
        this.reportError('Uncaught', err);
      } finally {
        this.timerDepth = prevDepth;
        doc.currentScript = script;
        // removed after the callback so work it starts (fetch, nested timer) is already counted
        if (!repeat) this.removeTimer(id);
      }
    };
    const handle = repeat ? setInterval(run, Math.max(ms, 1)) : setTimeout(run, ms);
    // Page timers never keep the Node process alive on their own (navigation / settle waits do)
    handle.unref();
    this.timers.set(id, { handle, tracked });
    if (tracked) this.trackedTimers++;
    return id;
  }

  private removeTimer(id: number): void {
    const t = this.timers.get(id);
    if (!t) return;
    this.timers.delete(id);
    if (t.tracked) {
      this.trackedTimers--;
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

  private track<T>(p: Promise<T>): Promise<T> {
    this.pendingOps++;
    const tracked = p.finally(() => {
      this.pendingOps--;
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
    return this.track(request);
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
    return this.pendingOps <= 0 && this.trackedTimers <= 0;
  }

  private notify(): void {
    const w = this.wake;
    this.wake = null;
    w?.();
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
    for (const ws of this.sockets) ws.shutdown();
    this.sockets.clear();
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
