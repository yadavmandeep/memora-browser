import vm from 'node:vm';
import { defineLazy } from './realm.js';
import { PagePerformance } from './page-performance.js';
import type { V8Sandbox } from './v8-sandbox.js';

// Globals pages and workers have in common

// Event classes: created inside the page realm, compiled once
const EVENTS = new vm.Script(`(() => {
    const g = globalThis;
    const def = (name, cls) => { if (!(name in g)) g[name] = cls; };
    class Event {
      constructor(type, init = {}) {
        this.type = String(type);
        this.bubbles = !!init.bubbles;
        this.cancelable = !!init.cancelable;
        this.composed = !!init.composed;
        this.defaultPrevented = false;
        this.isTrusted = false;
        this.timeStamp = (g.performance ? g.performance.now() : Date.now());
        this.currentTarget = null;
        this.eventPhase = 0;
      }
      preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
      stopPropagation() { this.__stopped = true; }
      stopImmediatePropagation() { this.__stopped = true; this.__immediateStopped = true; }
      composedPath() { return this.currentTarget && this.__path ? [...this.__path, g] : []; }
      get returnValue() { return !this.defaultPrevented; }
    }
    Event.NONE = 0; Event.CAPTURING_PHASE = 1; Event.AT_TARGET = 2; Event.BUBBLING_PHASE = 3;
    def('Event', Event);
    def('CustomEvent', class CustomEvent extends Event { constructor(t, i = {}) { super(t, i); this.detail = i.detail === undefined ? null : i.detail; } });
    // Events that only carry values: [property, value when not given]
    const carrying = (name, fields) => def(name, { [name]: class extends Event {
      constructor(t, i = {}) { super(t, i); for (const [k, v] of fields) this[k] = i[k] === undefined ? (Array.isArray(v) ? [] : v) : i[k]; }
    } }[name]);
    carrying('MessageEvent', [['data', null], ['origin', ''], ['lastEventId', ''], ['source', null], ['ports', []]]);
    carrying('ErrorEvent', [['message', ''], ['filename', ''], ['lineno', 0], ['colno', 0], ['error', undefined]]);
    carrying('ProgressEvent', [['lengthComputable', false], ['loaded', 0], ['total', 0]]);
    carrying('CloseEvent', [['wasClean', false], ['code', 0], ['reason', '']]);
    carrying('PromiseRejectionEvent', [['promise', undefined], ['reason', undefined]]);
    def('EventTarget', class EventTarget {
      constructor() { Object.defineProperty(this, '__l', { value: new Map() }); }
      addEventListener(t, f, o) {
        if (!f) return;
        if (!this.__l.has(t)) this.__l.set(t, new Map());
        if (!this.__l.get(t).has(f)) this.__l.get(t).set(f, !!(o && o.once));
        if (o && o.signal) o.signal.addEventListener('abort', () => this.removeEventListener(t, f));
      }
      removeEventListener(t, f) { this.__l.get(t)?.delete(f); }
      dispatchEvent(e) {
        if (!e.target) e.target = this;
        e.currentTarget = this;
        for (const [f, once] of [...(this.__l.get(e.type) || [])]) {
          if (e.__immediateStopped) break;
          if (once) this.__l.get(e.type).delete(f);
          try { typeof f === 'function' ? f.call(this, e) : f.handleEvent(e); } catch (err) { g.reportError(err); }
        }
        return !e.defaultPrevented;
      }
    });
  })()`, { filename: 'orbis-events.js' });

export function installCommonGlobals(sandbox: V8Sandbox): void {
  const { realm, globals: g } = sandbox;
  const plain: Record<string, any> = {
    structuredClone: (v: any, options?: any) => realm.adoptDeep(structuredClone(v, options)),
    atob: (s: string) => Buffer.from(String(s), 'base64').toString('latin1'),
    btoa: (s: string) => Buffer.from(String(s), 'latin1').toString('base64'),
    reportError: (err: unknown) => sandbox.reportError('Uncaught', err),
    isSecureContext: true,
  };
  for (const [k, v] of Object.entries(plain)) if (!(k in g)) g[k] = v;
  sandbox.runEngineScript(EVENTS);
  const lazy: Record<string, () => any> = {};
  for (const Host of [TextEncoder, TextDecoder, DOMException, ReadableStream, WritableStream, TransformStream, TextDecoderStream, TextEncoderStream, CompressionStream, DecompressionStream]) {
    if (!(Host.name in g)) lazy[Host.name] = () => realm.expose(Host as any);
  }
  let perf: ReturnType<typeof realm.facade> | undefined;
  const performanceFacade = () => (perf ??= realm.facade('Performance', new PagePerformance()));
  lazy.performance = () => performanceFacade().objects[0];
  lazy.Performance = () => performanceFacade().Class;
  defineLazy(g, lazy);
}
