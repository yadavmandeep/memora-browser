import vm from 'node:vm';
import { defineLazy } from './realm.js';
import { GEOMETRY } from './geometry.js';
import { PagePerformanceEntry, PagePerformanceMark, PagePerformanceMeasure, PagePerformanceNavigationTiming, PagePerformanceResourceTiming, PERFORMANCE_OBSERVER } from './page-performance.js';
import type { V8Sandbox } from './v8-sandbox.js';

// Globals pages and workers have in common

// Event classes: created inside the page realm, when one is first needed. Part of its boot script (v8-sandbox.ts)
const EVENT_NAMES = ['Event', 'CustomEvent', 'MessageEvent', 'ErrorEvent', 'ProgressEvent', 'CloseEvent', 'PromiseRejectionEvent'];
export const EVENTS = `() => {
    const g = globalThis;
    const classes = {};
    const def = (name, value) => { classes[name] = value; };
    class Event {
      constructor(type, init) {
        if (!arguments.length) throw new TypeError("Failed to construct 'Event': 1 argument required, but only 0 present.");
        if (init === undefined || init === null) init = {};
        else if (typeof init !== 'object' && typeof init !== 'function') throw new TypeError("Failed to construct 'Event': The provided value is not of type 'EventInit'.");
        this.type = String(type);
        this.bubbles = !!init.bubbles;
        this.cancelable = !!init.cancelable;
        this.composed = !!init.composed;
        this.defaultPrevented = false;
        this.isTrusted = false;
        this.timeStamp = (g.performance ? g.performance.now() : Date.now());
        this.target = null;
        this.currentTarget = null;
        this.eventPhase = 0;
      }
      get srcElement() { return this.target; }
      preventDefault() { if (this.cancelable && !this.__passive) this.defaultPrevented = true; }
      stopPropagation() { this.__stopped = true; }
      stopImmediatePropagation() { this.__stopped = true; this.__immediateStopped = true; }
      composedPath() { return this.currentTarget ? (this.__path ? [...this.__path, ...(this.__toWindow ? [g] : [])] : [this.currentTarget]) : []; }
      get cancelBubble() { return !!this.__stopped; }
      set cancelBubble(v) { if (v) this.__stopped = true; }
      get returnValue() { return !this.defaultPrevented; }
      set returnValue(v) { if (!v) this.preventDefault(); }
      initEvent(type, bubbles = false, cancelable = false) {
        if (!arguments.length) throw new TypeError("Failed to execute 'initEvent' on 'Event': 1 argument required, but only 0 present.");
        if (this.__dispatching) return;
        this.__blank = this.__stopped = this.__immediateStopped = false;
        this.type = String(type); this.bubbles = !!bubbles; this.cancelable = !!cancelable;
        this.defaultPrevented = false; this.isTrusted = false; this.target = null;
      }
    }
    // State of a dispatch, out of sight of page code
    for (const k of ['__stopped', '__immediateStopped', '__blank', '__passive', '__dispatching', '__toWindow']) {
      Object.defineProperty(Event.prototype, k, { get() { return undefined; }, set(value) { Object.defineProperty(this, k, { value, writable: true, configurable: true, enumerable: false }); }, configurable: true });
    }
    for (const [k, value] of [['NONE', 0], ['CAPTURING_PHASE', 1], ['AT_TARGET', 2], ['BUBBLING_PHASE', 3]]) for (const o of [Event, Event.prototype]) Object.defineProperty(o, k, { value, enumerable: true });
    Object.defineProperty(Event.prototype, Symbol.toStringTag, { value: 'Event', configurable: true });
    def('Event', Event);
    def('CustomEvent', class CustomEvent extends Event {
      constructor(t, i) { super(...arguments); this.detail = !i || i.detail === undefined ? null : i.detail; }
      initCustomEvent(type, bubbles = false, cancelable = false, detail = null) { if (this.__dispatching) return; this.initEvent(type, bubbles, cancelable); this.detail = detail; }
    });
    // Events that only carry values: [property, value when not given]
    const carrying = (name, fields) => def(name, { [name]: class extends Event {
      constructor(t, i) { super(...arguments); i = i || {}; for (const [k, v] of fields) this[k] = i[k] === undefined ? (Array.isArray(v) ? [] : v) : i[k]; }
    } }[name]);
    def('MessageEvent', class MessageEvent extends Event {
      constructor(t, i) { super(...arguments); i = i || {}; fill(this, i.data, i.origin, i.lastEventId, i.source, i.ports); }
      initMessageEvent(type, bubbles = false, cancelable = false, data = null, origin = '', lastEventId = '', source = null, ports = []) {
        if (this.__dispatching) return;
        this.initEvent(...arguments);
        fill(this, data, origin, lastEventId, source, ports);
      }
    });
    function fill(event, data = null, origin = '', lastEventId = '', source = null, ports = []) {
      if (ports === null || typeof ports[Symbol.iterator] !== 'function') throw new TypeError("Failed to read the 'ports' property from 'MessageEventInit': The provided value cannot be converted to a sequence.");
      event.data = data; event.origin = String(origin); event.lastEventId = String(lastEventId); event.source = source; event.ports = Object.freeze([...ports]);
    }
    carrying('ErrorEvent', [['message', ''], ['filename', ''], ['lineno', 0], ['colno', 0], ['error', undefined]]);
    carrying('ProgressEvent', [['lengthComputable', false], ['loaded', 0], ['total', 0]]);
    carrying('CloseEvent', [['wasClean', false], ['code', 0], ['reason', '']]);
    carrying('PromiseRejectionEvent', [['promise', undefined], ['reason', undefined]]);
    // A message of the engine
    const message = (type, init) => { const event = new classes.MessageEvent(type, init); event.data = init.data; event.isTrusted = true; return event; };
    return { classes, message };
  }`;

const STRATEGIES = new vm.Script(`(() => {
  const sizes = [function size() { return 1; }, function size(chunk) { return chunk.byteLength; }]
    .map(fn => Object.defineProperty({ size: (...a) => fn(...a) }.size, 'length', { value: fn.length, configurable: true }));
  const make = (name, size) => {
    const C = { [name]: class {
      #mark;
      constructor(init) {
        if (!arguments.length) throw new TypeError("Failed to construct '" + name + "': 1 argument required, but only 0 present.");
        if (init === null || (typeof init !== 'object' && typeof init !== 'function') || init.highWaterMark === undefined) throw new TypeError("Failed to construct '" + name + "': Failed to read the 'highWaterMark' property from 'QueuingStrategyInit': Required member is undefined.");
        this.#mark = +init.highWaterMark;
      }
      get highWaterMark() { return this.#mark; }
      get size() { this.#mark; return size; }
    } }[name];
    for (const key of ['highWaterMark', 'size']) Object.defineProperty(C.prototype, key, { enumerable: true });
    Object.defineProperty(C.prototype, Symbol.toStringTag, { value: name, configurable: true });
    return C;
  };
  return { CountQueuingStrategy: make('CountQueuingStrategy', sizes[0]), ByteLengthQueuingStrategy: make('ByteLengthQueuingStrategy', sizes[1]) };
})()`, { filename: 'orbis-strategies.js' });

export function installCommonGlobals(sandbox: V8Sandbox): void {
  const { realm, globals: g } = sandbox;
  const own = <T extends any[]>(fn: (...args: T) => any) => (...args: T) => { try { return fn(...args); } catch (err) { throw realm.fault(err); } };
  const plain: Record<string, any> = {
    structuredClone: own((v: any, options?: any) => realm.adoptDeep(structuredClone(v, options))),
    atob: own(decode64),
    btoa: own(encode64),
    reportError: own(function (err: unknown) {
      if (!arguments.length) throw new TypeError("Failed to execute 'reportError' on 'Window': 1 argument required, but only 0 present.");
      sandbox.reportError('Uncaught', err);
    }),
    isSecureContext: true,
  };
  for (const [k, v] of Object.entries(plain)) if (!(k in g)) g[k] = v;
  let events: ReturnType<typeof sandbox.boot.events> | undefined;
  const made = () => (events ??= sandbox.boot.events());
  realm.messageEvent = (type, init) => made().message(type, init);
  realm.eventClass = () => made().classes.Event;
  const lazy: Record<string, () => any> = {};
  for (const name of EVENT_NAMES) if (!(name in g)) lazy[name] = () => made().classes[name];
  for (const Host of [TextEncoder, TextDecoder, DOMException, ReadableStream, WritableStream, TransformStream, TextDecoderStream, TextEncoderStream, CompressionStream, DecompressionStream,
    ReadableStreamDefaultReader, ReadableStreamBYOBReader, ReadableStreamDefaultController, ReadableByteStreamController,
    ReadableStreamBYOBRequest, WritableStreamDefaultWriter, WritableStreamDefaultController, TransformStreamDefaultController]) {
    if (!(Host.name in g)) lazy[Host.name] = () => realm.expose(Host as any);
  }
  realm.clock = () => sandbox.performance.now();
  lazy.PerformanceEntry = () => realm.expose(PagePerformanceEntry as any);
  lazy.PerformanceMark = () => realm.expose(PagePerformanceMark);
  lazy.PerformanceMeasure = () => realm.expose(PagePerformanceMeasure);
  if (sandbox.globals.document) {
    lazy.PerformanceResourceTiming = () => realm.expose(PagePerformanceResourceTiming);
    lazy.PerformanceNavigationTiming = () => realm.expose(PagePerformanceNavigationTiming);
  }
  let strategies: any;
  for (const name of ['CountQueuingStrategy', 'ByteLengthQueuingStrategy']) if (!(name in g)) lazy[name] = () => (strategies ??= sandbox.runEngineScript(STRATEGIES))[name];
  let perf: ReturnType<typeof realm.facade> | undefined;
  const performanceFacade = () => (perf ??= realm.facade('Performance', sandbox.performance));
  lazy.performance = () => performanceFacade().objects[0];
  lazy.Performance = () => performanceFacade().Class;
  const several = (make: () => Record<string, any>, names: string[]) => {
    let all: Record<string, any> | undefined;
    for (const name of names) if (!(name in g)) lazy[name] = () => (all ??= make())[name];
  };
  several(() => sandbox.runEngineScript(PERFORMANCE_OBSERVER)(
    own((type: string) => realm.array(sandbox.performance.getEntriesByType(type).map(e => realm.adopt(e)))),
    own((fn: (entry: any) => void) => { sandbox.performance.added = entry => fn(realm.adopt(entry)); }),
  ), ['PerformanceObserver', 'PerformanceObserverEntryList']);
  several(() => sandbox.runEngineScript(GEOMETRY), ['DOMPointReadOnly', 'DOMPoint', 'DOMRectReadOnly', 'DOMRect', 'DOMQuad', 'DOMMatrixReadOnly', 'DOMMatrix', 'WebKitCSSMatrix']);
  defineLazy(g, lazy, true, true);
}

function decode64(s: string): string {
  if (!arguments.length) throw new TypeError("Failed to execute 'atob' on 'Window': 1 argument required, but only 0 present.");
  let text = String(s).replace(/[\t\n\f\r ]+/g, '');
  if (text.length % 4 === 0) text = text.replace(/={1,2}$/, '');
  if (text.length % 4 === 1 || /[^A-Za-z\d+/]/.test(text)) throw new DOMException("Failed to execute 'atob' on 'Window': The string to be decoded is not correctly encoded.", 'InvalidCharacterError');
  return Buffer.from(text, 'base64').toString('latin1');
}
function encode64(s: string): string {
  if (!arguments.length) throw new TypeError("Failed to execute 'btoa' on 'Window': 1 argument required, but only 0 present.");
  const text = String(s);
  if (/[^\0-\xff]/.test(text)) throw new DOMException("Failed to execute 'btoa' on 'Window': The string to be encoded contains characters outside of the Latin1 range.", 'InvalidCharacterError');
  return Buffer.from(text, 'latin1').toString('base64');
}
