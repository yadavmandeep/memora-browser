import { REALM, type ObjectRealm } from '../dom/node.js';

// What engine classes exposed to a page (EventSource, workers, IndexedDB...) use of it. They find it through the realm
// their instances belong to: this[REALM].host
export interface PageHost {
  url(): string;
  readonly origin: string;
  readonly disposed: boolean;
  // Aborted when the page unloads
  readonly signal: AbortSignal;
  // Page network access (proxy, cookies, firewall); not counted as pending page work
  fetch(input: any, init?: any): Promise<any>;
  track<T>(work: Promise<T>): Promise<T>;
  // Runs page code in a task of its own, under the page's time limit. `tracked`: the page is busy until it ran
  task(fn: () => void, tracked?: boolean, delayMs?: number): void;
  run<T>(fn: () => T): T | undefined;
  report(err: unknown): void;
  log(type: 'warn' | 'error' | 'info', text: string): void;
  // Released when the page unloads. Returns a function that forgets it
  own(resource: { dispose(): void }): () => void;
  // Identity of the browser context: databases, caches and channels are shared within it, per origin
  readonly storageKey: object;
  // Creates the JS context of a worker started by this page
  createWorker(url: string, name: string, kind: WorkerKind): WorkerSandbox;
}

export type WorkerKind = 'worker' | 'shared' | 'service';

// The part of V8Sandbox workers need
export interface WorkerSandbox {
  settled(value: any): Promise<any>;
  readonly realm: ObjectRealm & { host: PageHost; adoptDeep<T>(value: T): T; adopt<T>(value: T): T; expose(Class: any): any };
  readonly globals: any;
  readonly globalThis: any;
  readonly isDisposed: boolean;
  dispose(): void;
  runClassic(code: string, url: string): void;
  loadModule(url: string, source?: string): Promise<void>;
  // Work not finished yet
  readonly busy: boolean;
  onError?: (message: string, err: unknown) => void;
  onIdleChange?: () => void;
}

export const hostOf = (object: any): PageHost => (object[REALM] as any).host;
export const originOf = (url: string): string => { try { const { origin, protocol } = new URL(url); return protocol === 'blob:' ? new URL(url.slice(5)).origin : origin; } catch { return 'null'; } };

// ---- EventTarget of these classes. Listener errors are page errors

type Listener = { fn: any; once: boolean };

export class PageEventTarget {
  readonly #listeners = new Map<string, Listener[]>();

  addEventListener(type: string, fn: any, options?: boolean | { once?: boolean; signal?: AbortSignal }): void {
    if (!fn) return;
    const list = this.#listeners.get(String(type)) ?? [];
    if (list.some(l => l.fn === fn)) return;
    this.#listeners.set(String(type), [...list, { fn, once: typeof options === 'object' && !!options?.once }]);
    if (typeof options === 'object') options?.signal?.addEventListener('abort', () => this.removeEventListener(type, fn));
  }

  removeEventListener(type: string, fn: any): void {
    const list = this.#listeners.get(String(type));
    if (list) this.#listeners.set(String(type), list.filter(l => l.fn !== fn));
  }

  dispatchEvent(event: any): boolean {
    fireEvent(this, event);
    return !event.defaultPrevented;
  }

  static listeners(target: PageEventTarget, type: string): Listener[] { return target.#listeners.get(type) ?? []; }
  static clear(target: PageEventTarget): void { target.#listeners.clear(); }
}

function fireEvent(target: PageEventTarget, event: any): void {
  const realm = (target as any)[REALM];
  event.target ??= target;
  event.currentTarget = target;
  const call = (fn: any) => {
    try {
      if (typeof fn === 'function') { if (fn.call(target, event) === false) event.preventDefault?.(); } else fn?.handleEvent?.(event);
    } catch (err) { event.__threw = true; realm.host.report(err); }
  };
  const property = (target as any)[`on${event.type}`];
  if (property) call(property);
  for (const l of PageEventTarget.listeners(target, event.type)) {
    if (event.__immediateStopped) break;
    if (l.once) target.removeEventListener(event.type, l.fn);
    call(l.fn);
  }
}

// Fires an engine event at one of these objects; returns the event
export function emit(target: PageEventTarget, type: string, init: Record<string, any> = {}): any {
  const event = eventObject(target, type, init);
  fireEvent(target, event);
  return event;
}

export function eventObject(target: any, type: string, init: Record<string, any> = {}): any {
  const { messageEvent } = target[REALM];
  if (messageEvent && 'ports' in init) {
    const message = messageEvent(type, init);
    message.target = message.currentTarget = target;
    message.eventPhase = 2;
    return message;
  }
  const event: any = {
    type, target, currentTarget: target, srcElement: target, bubbles: false, cancelable: false, composed: false, defaultPrevented: false,
    eventPhase: 2, isTrusted: true, timeStamp: Date.now(),
    preventDefault() { if (event.cancelable) event.defaultPrevented = true; },
    stopPropagation() { event.__stopped = true; },
    stopImmediatePropagation() { event.__immediateStopped = true; },
    composedPath() { return [target]; },
    ...init,
  };
  return (target[REALM] as any).adopt(event);
}

// on<type> properties, readable and assignable like in browsers ('onmessage' in port)
export function handlers(Class: any, ...types: string[]): void {
  for (const type of types) Object.defineProperty(Class.prototype, `on${type}`, { value: null, writable: true, configurable: true, enumerable: true });
}

