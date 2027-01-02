import { selectAll } from '../dom/selector.js';
import vm from 'node:vm';
import { BEACON } from '../network/network-log.js';
import { webcrypto } from 'node:crypto';
import { MemoraDocument, MemoraElement, REALM } from '../dom/node.js';
import { revealTarget } from '../dom/html-members.js';
import { forgetReactions } from '../dom/custom-elements.js';
import { PageMutationObserver, adoptRecords, disconnectAll, type MutationHost } from '../dom/mutation-observer.js';
import { mediaChanged } from '../dom/style.js';
import { GLOBAL_EVENTS, TOUCH_EVENTS, WINDOW_EVENTS, WORKER_EVENTS, handlerMembers, installGlobalHandlers, noticeBody, type WindowHandlers } from '../dom/event-handlers.js';
import { PAGE_HISTORY, canRewrite, installHistory, withPart, type HistoryBridge, type HistoryObjects } from './history.js';
import { SessionHistory, type HistoryEntry } from './session-history.js';
import { createPageConsole } from './page-console.js';
import { originOf, type PageHost, type WorkerKind, type WorkerSandbox } from './page-host.js';
import { PageEventSource } from './event-source.js';
import { PageBroadcastChannel, PageMessageChannel, PageMessagePort, open as openMessage, pack, required, targetUrl } from './messaging.js';
import { PageSharedWorker, PageWorker, fireScope } from './worker.js';
import { IDB_CLASSES, PageIDBFactory } from './indexed-db.js';
import { SERVICE_CLASSES, SERVICE_SCOPE_CLASSES, PageCacheStorage, PageServiceWorkerContainer, attachToServiceWorker, serviceWorkerFetch, serviceWorkersAvailable } from './service-worker.js';
import { ModuleGraph } from './esm-loader.js';
import { counters } from '../engine/metrics.js';
import type { NetworkFetcher } from '../network/fetcher.js';
import { pageFormData, PageDataTransfer } from './file-api.js';
import { createPageWebSocketClass, PageWebSocket, InnerWebSocket } from './websocket.js';
import { PageRealm, runningRealm, setRunningRealm, defineLazy, isLazy, shareLazy, nameApiClass, REALM_INTRINSICS_SOURCE, type RealmIntrinsics } from './realm.js';
import { undiciFull } from '../network/undici.js';
import { generateStealthScript } from '../stealth/fingerprint.js';
import { replaceImports, transformInlineModule } from './esm-loader.js';
import { PagePerformance, type PageTiming } from './page-performance.js';
import { baselineEnv, evaluateMediaQuery, type SandboxEnv } from '../engine/native-emulation.js';
import { WEB_CLASSES, WEB_CLASS_NAMES } from './web-classes.js';
import { PAGE_EVENTS } from './page-events.js';
import { EVENTS } from './common-globals.js';
import { WINDOW_SCRIPT, type WindowBridge, type WindowControl } from '../engine/native-window.js';

export class MemoraStorage {
  private data: Map<string, string> = new Map();

  public getItem(key: string): string | null { need(arguments, 1, 'getItem'); return this.data.get(String(key)) ?? null; }
  public setItem(key: string, value: string): void {
    need(arguments, 2, 'setItem');
    [key, value] = [String(key), String(value)];
    this.data.set(key, value);
  }
  public removeItem(key: string): void { need(arguments, 1, 'removeItem'); this.data.delete(String(key)); }
  public clear(): void { this.data.clear(); }
  public key(index: number): string | null { need(arguments, 1, 'key'); return [...this.data.keys()][Number(index) >>> 0] ?? null; }
  public get length(): number { return this.data.size; }
  public dump(): Record<string, string> { return Object.fromEntries(this.data); }
  public restore(items: Record<string, string>): void {
    this.data.clear();
    for (const [k, v] of Object.entries(items)) this.data.set(k, v);
  }
}
const need = (given: ArrayLike<unknown>, n: number, method: string) => {
  if (given.length < n) throw new TypeError(`Failed to execute '${method}' on 'Storage': ${n} argument${n > 1 ? 's' : ''} required, but only ${given.length} present.`);
};

// Items are properties too (localStorage.theme = 'dark')
const storageView = (target: object, store: MemoraStorage): object => new Proxy(target, {
  get: (own, key) => (typeof key === 'symbol' || key in own ? Reflect.get(own, key, own) : store.getItem(key) ?? undefined),
  has: (own, key) => key in own || (typeof key === 'string' && store.getItem(key) !== null),
  set: (own, key, value) => { if (typeof key === 'symbol') return Reflect.set(own, key, value); store.setItem(key, value); return true; },
  defineProperty: (own, key, d) => { if (typeof key === 'symbol') return Reflect.defineProperty(own, key, d); if ('value' in d) store.setItem(key, d.value); return true; },
  deleteProperty: (own, key) => { if (typeof key === 'symbol') return Reflect.deleteProperty(own, key); store.removeItem(key); return true; },
  ownKeys: own => [...new Set([...Object.keys(store.dump()), ...Reflect.ownKeys(own).filter(k => typeof k === 'symbol')])],
  getOwnPropertyDescriptor: (own, key) => {
    if (typeof key === 'symbol') return Reflect.getOwnPropertyDescriptor(own, key);
    const value = key in own ? null : store.getItem(key);
    return value === null ? undefined : { value, writable: true, enumerable: true, configurable: true };
  },
});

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
  // The page's part in the session history of its tab. Omitted: a history of its own, within this document
  history?: { session: SessionHistory; go?(delta: number): void; ancestors?(): string[]; shown?(): boolean };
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
  // When the page started to load, and its events
  timing?: PageTiming;
}

export type DialogKind = 'alert' | 'confirm' | 'prompt';

// Context setup scripts are identical for every page: compile them once and only run
// them per context (saves a parse/compile per navigation).
// window / self / globalThis must be the real global so builtins (eval, Array, ...) and
// globals declared by page scripts are reachable through window.*
// window is an EventTarget (load, message, custom events used by automation scripts)
const PRELUDE_SCRIPT = `() => {
  globalThis.window = globalThis; globalThis.self = globalThis; globalThis.top = globalThis; globalThis.parent = globalThis;
  const g = globalThis;
  // Node loses the value (or getter) of a property of the window when a page changes only its flags, as in
  // Object.defineProperty(window, 'x', { writable: false }): what is not given is added from the property as it is
  const { getOwnPropertyDescriptor, defineProperty, defineProperties } = Object;
  const { defineProperty: reflectDefine, ownKeys } = Reflect;
  const whole = (key, d) => {
    if (d === null || (typeof d !== 'object' && typeof d !== 'function')) return d;
    const own = getOwnPropertyDescriptor(g, key);
    if (!own || ('value' in own ? 'get' in d || 'set' in d : 'value' in d || 'writable' in d)) return d;
    for (const k of ['value', 'writable', 'get', 'set', 'enumerable', 'configurable']) if (k in d) own[k] = d[k];
    return own;
  };
  const keyOf = (key) => (typeof key === 'symbol' ? key : String(key));
  const patch = (owner, name, length, fn) => defineProperty(owner, name, { value: defineProperties(fn.bind(null), { name: { value: name }, length: { value: length } }), writable: true, enumerable: false, configurable: true });
  patch(Object, 'defineProperty', 3, (target, key, d) => (target === g ? defineProperty(g, (key = keyOf(key)), whole(key, d)) : defineProperty(target, key, d)));
  patch(Reflect, 'defineProperty', 3, (target, key, d) => (target === g ? reflectDefine(g, (key = keyOf(key)), whole(key, d)) : reflectDefine(target, key, d)));
  // Node lists: see PageRealm.isList()
  const { isArray } = Array, { getPrototypeOf } = Object, arrayProto = Array.prototype, isList = g.__orbisIsList;
  delete g.__orbisIsList;
  if (isList) patch(Array, 'isArray', 1, (value) => isArray(value) && (getPrototypeOf(value) === arrayProto || !isList(value)));
  // What is built when it is first read (realm.ts, defineLazy()) is built for whoever asks for its descriptor too
  const isLazy = g.__orbisIsLazy;
  delete g.__orbisIsLazy;
  const described = (target, key) => {
    const d = getOwnPropertyDescriptor(target, key);
    if (d === undefined || d.get === undefined || !isLazy(d.get)) return d;
    target[key];
    return getOwnPropertyDescriptor(target, key);
  };
  const { getOwnPropertyDescriptor: reflectDescriptor } = Reflect;
  patch(Object, 'getOwnPropertyDescriptor', 2, (target, key) => described(target, typeof key === 'symbol' ? key : (key = String(key))));
  patch(Reflect, 'getOwnPropertyDescriptor', 2, (target, key) => { reflectDescriptor(target, key = typeof key === 'symbol' ? key : String(key)); return described(target, key); });
  patch(Object, 'getOwnPropertyDescriptors', 1, (target) => {
    const all = {}, from = Object(target);
    for (const key of ownKeys(from)) { const d = described(from, key); if (d !== undefined) defineProperty(all, key, { value: d, writable: true, enumerable: true, configurable: true }); }
    return all;
  });
  patch(Object, 'defineProperties', 2, (target, all) => {
    if (target !== g) return defineProperties(target, all);
    const from = Object(all);
    for (const key of ownKeys(from)) if (getOwnPropertyDescriptor(from, key)?.enumerable) defineProperty(g, key, whole(key, from[key]));
    return g;
  });
  const heard = Object.create(null);
  // Listeners of an EventTarget: type -> [{ fn, capture, once, passive }]
  const lists = new WeakMap();
  const listsOf = (target) => { let m = lists.get(target); if (!m) lists.set(target, (m = new Map())); return m; };
  const add = (target, type, fn, options) => {
    if (fn === undefined) fn = null;
    if (typeof fn !== 'function' && typeof fn !== 'object') throw new TypeError("Failed to execute 'addEventListener' on 'EventTarget': parameter 2 is not of type 'Object'.");
    const o = options !== null && (typeof options === 'object' || typeof options === 'function') ? options : { capture: !!options };
    const capture = !!o.capture, once = !!o.once, asked = o.passive, signal = o.signal;
    if (signal === null) throw new TypeError("Failed to execute 'addEventListener' on 'EventTarget': member signal is not of type 'AbortSignal'.");
    // Pages ask this way which options there are
    if (fn === null || (signal && signal.aborted)) return;
    type = String(type);
    const passive = asked === undefined ? target === g && /^(touchstart|touchmove|wheel|mousewheel)$/.test(type) : !!asked;
    if (target === g) bridge.notice();
    const map = listsOf(target);
    const list = map.get(type) || [];
    if (list.some((l) => l.fn === fn && l.capture === capture)) return;
    const entry = { fn, capture, once, passive, removed: false };
    map.set(type, [...list, entry]);
    if (target === g) heard[type] = true;
    if (signal) signal.addEventListener('abort', () => remove(target, type, fn, capture));
  };
  const remove = (target, type, fn, options) => {
    const capture = options !== null && typeof options === 'object' ? !!options.capture : !!options;
    type = String(type);
    const map = lists.get(target);
    const entry = map && (map.get(type) || []).find((l) => l.fn === fn && l.capture === capture);
    // A new array: a dispatch that is running keeps its own
    if (entry) { entry.removed = true; map.set(type, map.get(type).filter((l) => l !== entry)); }
  };
  const report = (e) => { if (typeof g.reportError === 'function') g.reportError(e); else console.error(String(e)); };
  // Handlers of the window (window.onload, <body onload>): one of the listeners each, at the place where it was first set
  const on = Object.create(null);
  let bridge;
  const current = (type) => {
    const h = on[type];
    if (!h) return null;
    if (h.code === undefined) return h.value;
    const code = h.code;
    h.code = undefined;
    try { h.value = bridge.compile(type, code); } catch (e) { report(e); }
    return h.value;
  };
  const run = (target, event, h) => {
    const fn = current(h.type);
    if (typeof fn !== 'function') return;
    // window.onerror gets the parts of the event, and says "handled" with true
    if (h.type === 'error' && 'lineno' in event && 'colno' in event) { if (fn.call(target, event.message, event.filename, event.lineno, event.colno, event.error) === true) event.preventDefault(); }
    else if (fn.call(target, event) === false) event.preventDefault();
  };
  const handlers = {
    get(type) { bridge.notice(); return current(type); },
    set(type, value, code) {
      if (code === undefined) bridge.notice();
      const h = on[type] || (on[type] = { type, value: null, code: undefined, entry: null });
      h.value = value;
      h.code = code;
      const map = listsOf(g);
      const list = map.get(type) || [];
      if (value === null && code === undefined) {
        if (h.entry) { h.entry.removed = true; map.set(type, list.filter((l) => l !== h.entry)); h.entry = null; }
      } else if (!h.entry) {
        h.entry = { fn: h, handler: h, capture: false, once: false, passive: false, removed: false };
        map.set(type, [...list, h.entry]);
        heard[type] = true;
      }
    },
  };
  // capture: true, false, or undefined for both
  const call = (target, event, capture) => {
    const map = lists.get(target);
    for (const l of (map && map.get(event.type)) || []) {
      if (event.__immediateStopped) return;
      if (l.removed || (capture !== undefined && l.capture !== capture)) continue;
      if (l.once) remove(target, event.type, l.fn, l.capture);
      const outer = event.__passive, before = windowEvent.event;
      if (l.passive) event.__passive = true;
      windowEvent.event = event;
      try {
        if (l.handler) run(target, event, l.handler);
        else if (typeof l.fn === 'function') l.fn.call(target, event);
        else { const h = l.fn.handleEvent; if (typeof h !== 'function') throw new TypeError('EventListener.handleEvent is not a function'); h.call(l.fn, event); }
      } catch (e) { if (l.handler) event.__threw = true; report(e); }
      windowEvent.event = before;
      if (l.passive) event.__passive = outer;
    }
  };
  const checked = (event) => {
    if (event === null || typeof event !== 'object' || !('type' in event)) throw new TypeError("Failed to execute 'dispatchEvent' on 'EventTarget': parameter 1 is not of type 'Event'.");
    if (event.__dispatching || event.__blank) throw new DOMException("Failed to execute 'dispatchEvent' on 'EventTarget': The event is " + (event.__blank ? 'not initialized.' : 'already being dispatched.'), 'InvalidStateError');
    return event;
  };
  const dispatch = (target, event) => {
    checked(event);
    if (!event.isTrusted) event.isTrusted = false;
    if (event.srcElement !== undefined || event.target === undefined || event.target === null) { try { event.target = target; } catch (e) { /* read-only */ } }
    event.currentTarget = target;
    event.eventPhase = 2;
    event.__dispatching = true;
    // As in browsers: capturing listeners first, also on the target itself
    call(target, event, true);
    if (!event.__stopped) call(target, event, false);
    event.__dispatching = false;
    event.currentTarget = null;
    event.eventPhase = 0;
    event.__stopped = event.__immediateStopped = false;
    return !event.defaultPrevented;
  };
  class EventTarget {
    addEventListener(type, callback, options) { if (arguments.length < 2) throw new TypeError("Failed to execute 'addEventListener' on 'EventTarget': 2 arguments required, but only " + arguments.length + ' present.'); add(this === undefined || this === null ? g : this, type, callback, options); }
    removeEventListener(type, callback, options) { if (arguments.length < 2) throw new TypeError("Failed to execute 'removeEventListener' on 'EventTarget': 2 arguments required, but only " + arguments.length + ' present.'); remove(this === undefined || this === null ? g : this, type, callback, options); }
    dispatchEvent(event) { return dispatch(this === undefined || this === null ? g : this, event); }
  }
  for (const k of ['addEventListener', 'removeEventListener', 'dispatchEvent']) Object.defineProperty(EventTarget.prototype, k, { enumerable: true });
  Object.defineProperty(EventTarget.prototype, Symbol.toStringTag, { value: 'EventTarget', configurable: true });
  if (!('EventTarget' in g)) Object.defineProperty(g, 'EventTarget', { value: EventTarget, writable: true, configurable: true, enumerable: false });
  g.addEventListener = (...a) => EventTarget.prototype.addEventListener.apply(g, a);
  g.removeEventListener = (...a) => EventTarget.prototype.removeEventListener.apply(g, a);
  g.dispatchEvent = (event) => dispatch(g, event);
  // An event of the document at the window: in the capturing phase, or after it bubbled up
  // Its property "event" is window.event
  const windowEvent = g.__orbisWindowEvent = (event, capture) => {
    event.currentTarget = g;
    if (capture === undefined) { event.eventPhase = 2; call(g, event, true); }
    if (!event.__stopped || capture === undefined) call(g, event, capture === true);
  };
  Object.assign(g.__orbisWindowEvent, { heard, handlers, connect(b) { bridge = b; } });
  // document.open()
  g.__orbisWindowEvent.forget = () => {
    for (const list of (lists.get(g) || new Map()).values()) for (const l of list) l.removed = true;
    lists.delete(g);
    for (const k in heard) delete heard[k];
    for (const k in on) delete on[k];
  };
  // Whether a capturing listener waits there
  g.__orbisWindowEvent.captures = (type) => { const map = lists.get(g); return !!map && (map.get(type) || []).some((l) => l.capture); };
}`;

let stealthScript: vm.Script | undefined;

const SCRIPT_TIMEOUT_MS = 5000;
const IMPORTER = '__orbisImportFrom';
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
      if (owner.rejected(promise, reason)) owner.reportError('Uncaught (in promise)', reason);
      return;
    }
    // Not page work: keep Node's default (crash) unless the application handles rejections itself
    if (process.listenerCount('unhandledRejection') > 1) return;
    throw reason;
  });
}

const reportedRejections = new WeakMap<object, { page: V8Sandbox; reason: unknown }>();
process.on('rejectionHandled', (promise: Promise<any>) => {
  const known = reportedRejections.get(promise);
  if (known) known.page.guard(() => (known.page.globals.dispatchEvent as any)?.(new (known.page.globals.PromiseRejectionEvent)('rejectionhandled', { promise, reason: known.reason })));
});

// The calls in progress, without those of the engine
function pageStack(): string {
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = 40;
  const { stack } = new Error();
  Error.stackTraceLimit = stackTraceLimit;
  return String(stack).replace(/^.*file:.*$/gm, '');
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

const WINDOW_HANDLERS = [...GLOBAL_EVENTS, ...WINDOW_EVENTS];
const NOTHING = new vm.Script('0', { filename: 'orbis-drain.js' });
// Taken before page code can replace Promise
const PROMISE_TOOLS = `(() => {
  const P = Promise, done = P.resolve(), { then } = P.prototype, { call } = then;
  const run = call.bind(then, done);
  const indirect = eval;
  return {
    create() { const out = {}; out.promise = new P((a, b) => { out.resolve = a; out.reject = b; }); return out; },
    enqueue(fn) { run(() => { fn(); }); },
    evaluate(code) { indirect(code); },
  };
})()`;
// What the engine needs from a new context, and the classes of a page that are written as page code. One script: each run of a
// script has a cost of its own, and a function in it is compiled once per process, when it is first called
const BOOT = new vm.Script(`({
  global: globalThis,
  promises: ${PROMISE_TOOLS},
  promiseProto: Promise.prototype,
  objectProto: Object.prototype,
  intrinsics: ${REALM_INTRINSICS_SOURCE},
  newPromise: (executor) => new Promise(executor),
  events: ${EVENTS},
  pageEvents: ${PAGE_EVENTS},
  webClasses: ${WEB_CLASSES},
  prelude: ${PRELUDE_SCRIPT},
  history: ${PAGE_HISTORY},
  historyGetter: (read) => Object.getOwnPropertyDescriptor({ get history() { return read(); } }, 'history'),
  window: ${WINDOW_SCRIPT},
})`, { filename: 'orbis-boot.js' });
export interface SandboxBoot {
  prelude(): void;
  history(bridge: HistoryBridge): HistoryObjects;
  historyGetter(read: () => any): PropertyDescriptor;
  window(bridge: WindowBridge, navigator: object, globals: object): WindowControl;
  global: any;
  promises: { create(): { promise: Promise<any>; resolve(v: any): void; reject(e: any): void }; enqueue(fn: () => void): void; evaluate(code: string): void };
  promiseProto: object;
  objectProto: object;
  intrinsics: RealmIntrinsics;
  newPromise(executor: (resolve: (v: any) => void, reject: (e: any) => void) => void): Promise<any>;
  events(): { classes: Record<string, any>; message(type: string, init: object): any };
  pageEvents(Event: any): Record<string, any>;
  webClasses(EventTarget: any, fetch: any, setTimeout: any): NonNullable<PageRealm['webParts']> & { classes: Record<string, any> };
}

export class V8Sandbox {
  private context: vm.Context;
  public readonly realm: PageRealm;
  // The object behind the page's globalThis. Defining a global here skips the vm module's slow property interceptors
  public get globals(): any { return this.context; }
  // globalThis as page code has it: another object than `globals`
  public get globalThis(): any { return this.boot.global; }
  public readonly boot: SandboxBoot;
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
  private readonly windowHandlers: WindowHandlers;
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
    const navigate = (v: string, what = "set the 'href' property on", replace = false) => {
      if (self.disposed) return;
      let to: URL;
      try { to = new URL(v, (V8Sandbox.entered ?? self).baseUrl()); } catch { throw new DOMException(`Failed to ${what} 'Location': '${v}' is not a valid URL.`, 'SyntaxError'); }
      if (to.protocol === 'javascript:') { self.runJavaScriptUrl(to.href); return; }
      // To another place of the same document
      if (to.href.includes('#') && to.href.split('#')[0] === self.url.href.split('#')[0]) { self.toFragment(to, replace); return; }
      leave(to.href, replace || to.href === self.url.href ? 'replace' : undefined);
    };
    const leave = (url: string, mode?: 'replace' | 'none') => {
      self.pendingNavigation = url;
      self.pendingHistory = mode;
      options.onNavigationRequested?.();
    };

    // userAgent, language(s), onLine, maxTouchPoints and geolocation are live accessors (installWindow)
    this.performance = new PagePerformance(options.timing);
    // Navigator.prototype: the page gets an object without members of its own, as in browsers
    const navigatorObj = {
      webdriver: false,
      hardwareConcurrency: 8,
      deviceMemory: 8,
      platform: 'Win32',
      cookieEnabled: true,
      javaEnabled: (): boolean => false,
      // The same in every browser (HTML Standard, NavigatorID)
      appCodeName: 'Mozilla',
      appName: 'Netscape',
      product: 'Gecko',
      ...(this.kind === 'page' ? { productSub: '20030107', vendorSub: '' } : {}),
      get onLine(): boolean { return !self.env.offline; },
      // Fire-and-forget POST: never delays load or settle
      sendBeacon: (url: string, body?: any): boolean => {
        const refused = (why: string) => self.realm.fault(new TypeError(`Failed to execute 'sendBeacon' on 'Navigator': ${why}`));
        let target: URL;
        try { target = new URL(String(url), self.url); } catch { throw refused('The URL argument is ill-formed or unsupported.'); }
        if (!/^https?:$/.test(target.protocol)) throw refused('Beacons are only supported over HTTP(S).');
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
      navigator: navigatorObj,
      screen: screenObj,
      console: createPageConsole((type, args) => this.log(type, args)),
      setTimeout: (fn: any, delay?: number, ...args: any[]) => this.addTimer(fn, delay, args, false),
      clearTimeout: (id: any) => this.clearTimer(id),
      setInterval: (fn: any, delay?: number, ...args: any[]) => this.addTimer(fn, delay, args, true),
      clearInterval: (id: any) => this.clearTimer(id),
      queueMicrotask: (fn: () => void) => {
        if (typeof fn !== 'function') throw new TypeError("Failed to execute 'queueMicrotask' on 'Window': parameter 1 is not of type 'Function'.");
        this.microtask(fn);
      },
      crypto: this.pageCrypto(),
      fetch: (input: any, init?: any, ...from: any[]) => this.toPagePromise(this.trackedFetch(this.noted(
        this.kind === 'page' ? (i, o) => serviceWorkerFetch(this.realm.host, i, o, () => rawFetch(i, o)) : rawFetch, from[0] === 'xmlhttprequest' ? from[0] : 'fetch'), input, init)),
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

    installCodeGenGuard();
    // Promise callbacks of the page run in a queue of its own, at the end of each call into the page and within that call's
    // time limit. In the queue of the process, code after an await could run forever and nothing would stop it
    this.context = vm.createContext(sandbox, { microtaskMode: 'afterEvaluate' });
    this.boot = BOOT.runInContext(this.context) as SandboxBoot;
    this.promises = this.boot.promises;
    shareLazy(sandbox, this.boot.global);
    installRejectionGuard();
    contextPromiseProtos.set(this.boot.promiseProto, this);
    contextObjectProtos.set(this.boot.objectProto, this);
    // Documents of a page are parsed into its realm; others (a document built by the embedding application) join one now
    this.realm = (document[REALM] as PageRealm | undefined) ?? new PageRealm();
    this.realm.attach({
      intrinsics: this.boot.intrinsics,
      promise: host => this.toPagePromise(host),
      drainLater: () => this.drainLater(),
      track: (work, source) => this.track(this.bodyOf(work, source), !!source && this.optionalResponses.has(source)),
      run: fn => this.guard(fn),
      enter: fn => this.enter(fn),
      report: err => this.reportError('Uncaught', err),
      host: this.createHost(rawFetch, options),
    });
    let mutationHost: MutationHost | undefined;
    this.realm.mutationHost = () => (mutationHost ??= this.mutationHost());
    if (!document[REALM]) this.realm.place(document);
    this.installPageClasses(sandbox);
    if (options.serviceWorkers !== false && serviceWorkersAvailable(this.realm.host.origin)) this.installServiceWorkers(navigatorObj);
    // window/self/top/parent aliases + window EventTarget, compiled once per process
    (this.context as any).__orbisIsLazy = isLazy;
    (this.context as any).__orbisIsList = (value: object) => this.realm.isList(value);
    this.boot.prelude();
    const windowEvent = (this.context as any).__orbisWindowEvent;
    const { heard } = windowEvent;
    this.windowHandlers = windowEvent.handlers;
    (document as any).__window = windowEvent;
    // Whether the window may have a listener: plain lookups that run no page code
    const notice = this.kind === 'page' ? () => noticeBody(document, windowEvent.handlers) : () => {};
    (document as any).__windowHears = (type: string): boolean => { notice(); return !!heard[type]; };
    windowEvent.connect({
      notice,
      compile: (type: string, code: string) => document.inlineHandlerCompiler!(code, `on${type}`, type === 'error' ? ['event', 'source', 'lineno', 'colno', 'error'] : ['event'], [document]),
    });
    installGlobalHandlers(sandbox, this.globalThis, this.kind === 'page' ? WINDOW_HANDLERS : WORKER_EVENTS[this.kind], windowEvent.handlers);
    delete (this.context as any).__orbisWindowEvent;
    this.forgetListeners = windowEvent.forget;
    if (this.kind === 'page') replaceable(this.context, 'event', () => windowEvent.event);
    this.session = options.history?.session ?? new SessionHistory(this);
    this.setUrl = url => { self.url = url; options.onUrlChange?.(url.href); };
    const makeHistory = this.createHistory(options, navigate, leave);
    let shown: HistoryObjects | undefined;
    this.shown = () => (shown ??= makeHistory());
    if (this.kind === 'page') {
      Object.defineProperty(sandbox, 'history', this.boot.historyGetter(() => this.shown().history));
      defineLazy(this.context, { Location: () => this.shown().Location, History: () => this.shown().History }, true, true);
    }
    if (this.kind !== 'service') {
      const { EventTarget, fetch, setTimeout } = this.context as any;
      let parts: ReturnType<SandboxBoot['webClasses']> | undefined;
      const make = () => (parts ??= this.boot.webClasses(EventTarget, fetch, setTimeout));
      Object.defineProperty(this.realm, 'webParts', { get: make, configurable: true });
      defineLazy(this.context, Object.fromEntries(WEB_CLASS_NAMES.map(name => [name, () => make().classes[name]])), true, true);
    }
    Object.defineProperty(sandbox, 'location', this.kind === 'page' ? { get: () => this.shown().location, set: v => { try { navigate(String(v)); } catch (err) { throw this.realm.fault(err); } }, configurable: true, enumerable: true } : { value: this.shown().location, writable: true, configurable: true, enumerable: true });
    if (this.kind === 'page') this.installPostMessage(); else (sandbox as any).origin = this.url.protocol === 'data:' ? 'null' : this.realm.host.origin;
    this.windowControl = this.boot.window({
      page: this.kind === 'page',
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
        try { href = new URL(url, self.url).href; } catch { throw this.realm.fault(new DOMException(`Failed to execute 'open' on 'Window': Unable to open a window with invalid URL '${url}'.`, 'SyntaxError')); }
        if (target === '_self' || target === '_top' || target === '_parent') {
          navigate(href);
          return href;
        }
        if (!options.onWindowOpen) return null;
        return options.onWindowOpen(href) ? href : null;
      },
    }, navigatorObj, sandbox);
    this.applyEnvToRealm();

    // Lets the DOM run inline handlers like onclick="..." inside this page's context
    this.document.inlineHandlerCompiler = (code, name = 'onclick', params = ['event'], scope = []) =>
      Object.defineProperty(vm.compileFunction(code, params, { parsingContext: this.context, contextExtensions: scope }), 'name', { value: name, configurable: true });

    if (enableStealth) {
      try {
        (stealthScript ??= new vm.Script(generateStealthScript(), { filename: 'memora-stealth.js' })).runInContext(this.context);
      } catch (err: any) {
        process.stderr.write(`[Stealth Init Warning]: ${err.message}\n`);
      }
    }
    // The stealth script replaces screen and redefines navigator.languages with constants
    this.windowControl.installAfterStealth();
    Object.defineProperty(navigatorObj, Symbol.toStringTag, { value: this.kind === 'page' ? 'Navigator' : 'WorkerNavigator', configurable: true });
    this.context.navigator = Object.create(navigatorObj);
  }

  // history and location (history.ts)
  private readonly session: SessionHistory;
  // Built when first read: most pages use neither
  private readonly shown: () => HistoryObjects;
  private readonly setUrl: (url: URL) => void;
  private createHistory(options: SandboxOptions, navigate: (url: string, what?: string, replace?: boolean) => void, leave: (url: string, mode?: 'replace' | 'none') => void): () => HistoryObjects {
    const { session } = this;
    const nowhere = new URL('about:blank');
    const reload = () => { if (shown()) leave(this.url.href, 'none'); };
    const none: string[] = [];
    let ancestors: string[] | undefined;
    // Not for a document that was left, or whose frame was removed
    const shown = () => !this.disposed && options.history?.shown?.() !== false;
    const bridge: Omit<HistoryBridge, 'find' | 'own'> = {
      url: () => (shown() ? this.url : nowhere).href,
      read: part => (shown() ? this.url : nowhere)[part],
      navigate: (url, what, replace) => { if (shown()) navigate(url, what, replace); },
      write: (part, value) => {
        if (!shown()) return;
        if (part === 'hash') {
          const to = new URL(this.url);
          to.hash = value;
          if (to.hash === this.url.hash) return;
          // An empty one stays visible
          if (!to.hash) to.href = `${to.href.split('#')[0]}#`;
          this.toFragment(to);
          return;
        }
        const to = withPart(this.url, part, value);
        if (to) navigate(to.href);
      },
      reload,
      ancestors: () => (shown() ? (ancestors ??= options.history?.ancestors?.() ?? []) : none),
      active: () => { if (!shown()) throw new DOMException('May not use a History object associated with a Document that is not fully active', 'SecurityError'); },
      length: () => session.tab.length,
      state: () => this.state(),
      scroll: mode => (mode ? (session.current.scroll = mode) : session.current.scroll),
      change: (state, url, replace) => {
        const copy = state !== null && /^(object|function|symbol)$/.test(typeof state) ? structuredClone(state) : state;
        let to: URL | null = this.url;
        if (url) try { to = new URL(url, this.baseUrl()); } catch { to = null; }
        if (!to || !canRewrite(this.url, to)) throw new DOMException(`Failed to execute '${replace ? 'replaceState' : 'pushState'}' on 'History': A history state object with URL '${to?.href ?? url}' cannot be created in a document with origin '${originOf(this.url.href)}' and URL '${this.url.href}'.`, 'SecurityError');
        session[replace ? 'replace' : 'push'](to.href, copy, session.current.document);
        this.setUrl(new URL(to));
      },
      go: delta => {
        if (!delta) { reload(); return; }
        this.realm.host.task(() => {
          if (options.history?.go) options.history.go(delta);
          else for (const { entry } of session.tab.move(delta) ?? []) if (entry.document === session.current.document) this.showEntry(entry);
        });
      },
    };
    return () => {
    const safe = Object.fromEntries(Object.entries(bridge).map(([key, fn]) => [key, (...args: any[]) => { try { return (fn as any)(...args); } catch (err) { throw this.realm.fault(err); } }]));
    return installHistory(this.context, safe as unknown as typeof bridge, this.kind === 'page' ? this.boot.history : undefined);
    };
  }

  private baseUrl(): string { return (this.document as any).baseURI || this.url.href; }

  // history.state: the same object until the entry changes
  private stateView?: { entry: HistoryEntry; value: any };
  private state(): any {
    const { current } = this.session;
    if (this.stateView?.entry !== current) this.stateView = { entry: current, value: current.state !== null && typeof current.state === 'object' ? this.realm.adoptDeep(structuredClone(current.state)) : current.state };
    return this.stateView.value;
  }

  // Another entry of this document: nothing is loaded
  public showEntry(entry: HistoryEntry): void {
    const from = this.url.href;
    this.session.select(entry);
    this.setUrl(new URL(entry.url));
    this.moved(from, () => this.state());
  }

  // Goes to a place in the same document: the URL changes, "popstate" and "hashchange" follow, nothing is loaded
  public toFragment(to: URL, replace = false): void {
    const from = this.url.href;
    if (to.href !== from) {
      this.session[replace ? 'replace' : 'push'](to.href, null, this.session.current.document);
      this.setUrl(new URL(to));
    }
    this.moved(from, () => null);
    const target = to.hash.length > 1 ? this.document.querySelector(':target') : null;
    if (target) revealTarget(target);
  }

  private moved(from: string, state: () => any): void {
    const trusted = (event: any) => { event.isTrusted = true; };
    this.guard(() => {
      const later = this.shown().moved(state(), from, this.url.href, trusted);
      if (later) this.realm.host.task(later);
    });
  }

  private installServiceWorkers(navigator: object): void {
    const { realm } = this;
    const classes = this.kind === 'service' ? { ...SERVICE_CLASSES, ...SERVICE_SCOPE_CLASSES } : SERVICE_CLASSES;
    const entries: Record<string, () => any> = { caches: () => realm.build(PageCacheStorage, []) };
    for (const [name, Host] of Object.entries(classes)) entries[name] = () => realm.expose(Host);
    defineLazy(this.context, entries, true, true);
    if (this.kind !== 'page') return;
    let container: PageServiceWorkerContainer | undefined;
    Object.defineProperty(navigator, 'serviceWorker', { get: () => (container ??= realm.build(PageServiceWorkerContainer, [])), configurable: true, enumerable: true });
    attachToServiceWorker(realm.host);
  }

  // window.postMessage
  private installPostMessage(): void {
    const { realm } = this;
    this.context.postMessage = function (message: any, target?: any, transfer?: any) { try { required(arguments.length, 'postMessage', 'Window'); send(message, target, transfer); } catch (err) { throw realm.fault(err); } };
    const send = (message: any, target?: any, transfer?: any) => {
      const options = target !== null && typeof target === 'object' ? target : { targetOrigin: target, transfer };
      const packed = pack(message, options.transfer);
      const { host } = this.realm;
      const wanted = String(options.targetOrigin ?? '/');
      if (wanted !== '*' && wanted !== '/' && originOf(targetUrl(wanted)) !== host.origin) return;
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
      FormData: () => { const Host = pageFormData(); nameApiClass(Host, 'FormData'); return realm.expose(Host); },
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
    // By name: see pageFormData()
    for (const name of ['URL', 'URLSearchParams', 'Headers', 'Request', 'Response', 'AbortController', 'AbortSignal', 'Blob', 'File']) entries[name] = () => realm.expose((globalThis as any)[name]);
    let storage: ReturnType<typeof realm.facade> | undefined;
    const storages = () => (storage ??= realm.facade('Storage', this.localStorage, this.sessionStorage));
    entries.Storage = () => storages().Class;
    entries.localStorage = () => storages().alias(storageView(storages().objects[0], this.localStorage), storages().objects[0]);
    entries.sessionStorage = () => storages().alias(storageView(storages().objects[1], this.sessionStorage), storages().objects[1]);
    defineLazy(globals, entries, true, true);
    for (const name of ['navigator', 'screen', 'crypto']) Object.setPrototypeOf(globals[name], realm.objectProto);
    Object.setPrototypeOf(globals.console, Object.create(realm.objectProto));
    Object.defineProperty(globals, 'console', { enumerable: false });
    Object.setPrototypeOf(globals.crypto.subtle, realm.objectProto);
  }

  private applyEnvToRealm(): void {
    this.windowControl.zone(this.env.timezoneId, this.env.locale);
    this.setTouch(this.env.hasTouch);
  }

  // The handlers of touch events: pages tell a touch screen by them
  private touch = false;
  private setTouch(has: boolean): void {
    if (has === this.touch) return;
    this.touch = has;
    const nodes = [this.realm.htmlProto('HTMLElement'), this.realm.htmlProto('SVGElement'), this.realm.dom('document')];
    if (has) {
      if (this.kind === 'page') installGlobalHandlers(this.context, this.globalThis, TOUCH_EVENTS, this.windowHandlers);
      for (const proto of nodes) Object.defineProperties(proto, handlerMembers(TOUCH_EVENTS));
    } else for (const type of TOUCH_EVENTS) for (const target of [this.context, ...nodes]) delete target[`on${type}`];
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

  // <a href="javascript:..."> and location = 'javascript:...'
  public runJavaScriptUrl(url: string): void {
    let code = url.slice('javascript:'.length);
    try { code = decodeURIComponent(code); } catch { /* run as written */ }
    this.realm.host.task(() => { this.guard(() => vm.runInContext(code, this.context, { filename: 'javascript-url.js', timeout: SCRIPT_TIMEOUT_MS })); });
  }

  public peekPendingNavigation(): string | null { return this.pendingNavigation; }

  public hasPendingNavigation(): boolean {
    return this.pendingNavigation !== null;
  }

  // How the pending navigation enters the history; undefined: as a new entry
  public pendingHistory?: 'replace' | 'none';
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
        const code = this.withImports(typeof s === 'string' ? s : s.code, typeof s === 'string' ? undefined : s.filename);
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

  // Those of the window
  public forgetListeners!: () => void;
  // window.performance
  public readonly performance: PagePerformance;

  // import() in ordinary scripts: vm has none, so they call the page's module loader. `from`: address of the script
  public importFrom?: (from?: string) => (spec: any) => Promise<any>;
  private readonly importers = new Map<string, (spec: any) => Promise<any>>();
  private withImports(code: string, from?: string): string {
    if (!this.importFrom || !/\bimport\s*\(/.test(code)) return code;
    this.queued = true;
    if (!(IMPORTER in this.context)) {
      Object.defineProperty(this.context, IMPORTER, { value: (at: string) => {
        let load = this.importers.get(at);
        if (!load) this.importers.set(at, (load = this.importFrom!(at || undefined)));
        return load;
      }, enumerable: false });
    }
    const changed = replaceImports(code, `${IMPORTER}(${JSON.stringify(from ?? '')})`);
    // Taken for an import() what is none: only code that still is valid counts
    try { new vm.Script(changed); return changed; } catch { return code; }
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
      const { filename } = script;
      const code = this.withImports(script.code, filename);
      this.guard(() => (this.timed && !/\b(let|const|class|use strict)\b/.test(code)
        ? this.promises.evaluate(code)
        : vm.runInContext(code, this.context, filename ? { filename } : undefined)));
    } finally { doc.currentScript = outer; }
  }

  // The page whose code was called first. Addresses are relative to it, also when it uses the location of a frame
  private static entered?: V8Sandbox;
  // Marks the time a call with its own limit runs: page code calling back into the engine needs no second one
  private limited<T>(fn: () => T): T {
    const outer = this.timed;
    const { entered } = V8Sandbox;
    this.timed = true;
    V8Sandbox.entered ??= this;
    const running = runningRealm();
    setRunningRealm(this.realm);
    try { return fn(); } finally {
      this.timed = outer;
      setRunningRealm(running);
      V8Sandbox.entered = entered;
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
  // Tasks without a delay run in order: a timer set after one of them must not overtake it
  private tasksAsked = 0;
  private tasksRun = 0;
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
    if (delayMs > 0) { setTimeout(run, delayMs).unref(); return; }
    this.tasksAsked++;
    setImmediate(() => { this.tasksRun++; run(); });
  }

  private mutationObserverClass(): any {
    const { observers } = this;
    const host = this.realm.mutationHost!();
    const Host = class MutationObserver extends PageMutationObserver {
      constructor(callback: Function) { super(host, callback); observers.add(this); }
      public takeRecords() { const r = super.takeRecords(); return r.length ? adoptRecords(r, r[0].target) : r; }
    };
    return this.realm.expose(Host);
  }

  private mutationHost(): MutationHost {
    return {
      microtask: (fn: () => void) => { if (!this.disposed) this.microtask(fn); },
      task: (fn: () => void) => this.addTask(fn, false, 0),
      call: (callback: Function, observer: PageMutationObserver, records: any[]) => {
        if (this.disposed) return;
        for (const r of adoptRecords(records, records[0].target)) this.realm.adopt(r);
        try { callback.call(observer, this.realm.array(records), observer); } catch (err) { this.reportError('Uncaught', err); }
      },
    };
  }

  // Runs one classic script and the microtasks it queued; resolves when both are done
  public async runScriptElement(script: PageScript): Promise<void> {
    this.executeScriptElements([script]);
    this.document.currentScript = script.element ?? null;
    // A tick asked for by a microtask comes after all microtasks and before any other task
    await Promise.resolve().then(() => new Promise<void>(r => { process.nextTick(r); }));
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
  private promises: SandboxBoot['promises'];
  private toPagePromise(host: Promise<any>): Promise<any> {
    this.queued = true;
    const { promise, resolve, reject } = this.promises.create();
    host.then(v => { resolve(this.realm.adopt(v)); this.drain(); }, e => { reject(this.realm.fault(e)); this.drain(); });
    this.drainLater();
    return promise;
  }
  // Steps of Node's own async functions that page code called wait in the page's queue, one after the other
  private drainRounds = 0;
  private drainLater(): void {
    this.queued = true;
    const planned = this.drainRounds > 0;
    this.drainRounds = 3;
    const round = () => { if (!this.disposed) { this.drain(); if (--this.drainRounds > 0) setImmediate(round); } };
    if (!planned) setImmediate(round);
  }

  private microtask(fn: () => void): void {
    this.queued = true;
    this.promises.enqueue(() => { try { fn(); } catch (err) { this.reportError('Uncaught', err); } });
    this.drainSoon();
  }

  // Whether something outside of a call into the page may have put callbacks into its queue: a call empties the queue at its end.
  // Most pages without requests never have such work, and looking for it costs a timer thread
  private queued = false;
  // The engine waits for a promise that page code made (a module with top-level await)
  public usesModules(): void { this.queued = true; }
  // A promise of the page that the engine settles
  public newPromise(executor: (resolve: (v: any) => void, reject: (e: any) => void) => void): Promise<any> {
    this.queued = true;
    return this.boot.newPromise(executor);
  }

  // Runs the promise callbacks waiting in the page's queue. Calls into the page do so by themselves; this is for what the
  // engine settled or queued in between
  public drain(): void {
    if (this.timed || (!this.queued && !this.linked.size)) return;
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
    this.queued = true;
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
    this.queued = true;
    this.overruns++;
    forgetReactions();
    counters.scriptsTerminated++;
    this.log('error', [`Script terminated after ${SCRIPT_TIMEOUT_MS}ms`]);
  }

  // Same-origin frames this page's code can call into, and the other way round: a call leaves work in the other's queue
  private readonly linked = new Set<V8Sandbox>();
  public link(other: V8Sandbox): void {
    if (other === this) return;
    this.queued = other.queued = true;
    this.linked.add(other);
    other.linked.add(this);
  }
  // One round at a time: the others would otherwise start one for this window again, and so on
  private static inRound = false;
  private drainLinked(): void {
    if (V8Sandbox.inRound || !this.linked.size) return;
    V8Sandbox.inRound = true;
    try {
      // This window last: the others may have settled promises of it
      for (const one of [...this.linked, this]) {
        if (one.disposed) this.linked.delete(one);
        else if (!one.timed) { try { one.limited(() => NOTHING.runInContext(one.context, { timeout: SCRIPT_TIMEOUT_MS })); } catch { one.terminated(); } }
      }
    } finally { V8Sandbox.inRound = false; }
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

  // "unhandledrejection"; false when the page dealt with it
  public rejected(promise: Promise<any>, reason: unknown): boolean {
    const Class = this.globals.PromiseRejectionEvent;
    if (this.disposed || typeof Class !== 'function' || contextPromiseProtos.get(Object.getPrototypeOf(promise)) !== this) return true;
    // Dealt with by a listener of this event: no "rejectionhandled"
    setImmediate(() => reportedRejections.set(promise, { page: this, reason }));
    return this.tellWindow(() => new Class('unhandledrejection', { cancelable: true, promise, reason }));
  }

  // window.onerror and "error" listeners. False when the page dealt with it
  private windowError(err: any): boolean {
    const Class = this.globals.ErrorEvent;
    if (typeof Class !== 'function') return true;
    // A value without a stack: where the page reported it
    const stack = typeof err?.stack === 'string' ? err.stack : pageStack();
    const at = /(?:\(|at |@)((?:https?|file|blob|data):[^\s)]*?):(\d+):(\d+)/.exec(stack);
    const message = `Uncaught ${err !== null && typeof err === 'object' && typeof err.message === 'string' ? `${err.name}: ${err.message}` : formatLogArg(err)}`;
    return this.tellWindow(() => new Class('error', { cancelable: true, message, filename: at?.[1] ?? this.url.href, lineno: Number(at?.[2] ?? 0), colno: Number(at?.[3] ?? 0), error: err }));
  }

  // Dispatches an event at the window. False when a listener called preventDefault()
  private telling = false;
  private tellWindow(make: () => any): boolean {
    if (this.telling) return true;
    this.telling = true;
    try {
      let go = true;
      this.enter(() => { const event = make(); event.isTrusted = true; go = this.globals.dispatchEvent(event); });
      return go;
    } catch { return true; } finally { this.telling = false; }
  }

  public reportError(prefix: string, err: any): void {
    if (!this.disposed && prefix === 'Uncaught' && (this.kind !== 'page' || !this.onError) && !this.windowError(err)) return;
    if (this.onError) { this.onError(String(err?.message ?? err), err); return; }
    this.log('error', [`${prefix} ${formatLogArg(err)}`]);
  }

  // ---- timers (ids are per page; every handle is unref'd and cleared on dispose)

  // A page callback the engine runs once, counted like the page's own timers
  public later(fn: () => void, ms: number): number { return this.addTimer(fn, ms, [], false); }
  public cancel(id: any): void { this.clearTimer(id); }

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
    const before = this.tasksAsked;
    const due = () => { if (this.tasksRun >= before) run(); else setImmediate(() => { if (this.timers.has(id)) run(); }); };
    const handle = repeat ? setInterval(due, Math.max(ms, 1)) : setTimeout(due, ms);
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

  // Requests of page code as entries of performance: a request is over when its body is read, or when nobody reads it
  private readonly requests = new WeakMap<object, (size?: number) => void>();
  private noted(fetch: (input: any, init?: any) => Promise<any>, initiator: string): typeof fetch {
    return async (input, init) => {
      const start = performance.now();
      let url = '';
      try { url = new URL(String(input?.url ?? input), (this.document as any).baseURI || this.url).href; } catch { /* fetch() refuses it */ }
      const note = (end: number, resp?: any, response?: number, size = 0) => {
        if (!this.disposed) this.performance.request({ url, initiator, start, response, end, size, status: resp?.status ?? 0, headers: resp ? { 'timing-allow-origin': resp.headers?.get('timing-allow-origin') ?? '' } : {}, finalUrl: resp?.url || url });
      };
      let resp: any;
      try { resp = await fetch(input, init); } catch (err) { if (!init?.signal?.aborted) note(performance.now()); throw err; }
      const response = performance.now();
      const unread = setTimeout(() => { if (this.requests.delete(resp)) note(response, resp, response); }, 100);
      unread.unref();
      this.requests.set(resp, size => { clearTimeout(unread); this.requests.delete(resp); note(performance.now(), resp, response, size); });
      return resp;
    };
  }
  private bodyOf<T>(work: Promise<T>, source?: object): Promise<T> {
    const over = source && this.requests.get(source);
    if (!over) return work;
    return work.then(v => { over(typeof v === 'string' ? Buffer.byteLength(v) : (v as any)?.byteLength ?? (v as any)?.size); return v; }, err => { over(); throw err; });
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

// [Replaceable] attributes of the window: what a page assigns takes their place
export function replaceable(target: object, name: string, get: () => any): void {
  Object.defineProperty(target, name, { get, set(value) { Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: true }); }, configurable: true, enumerable: true });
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
