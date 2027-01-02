// IntersectionObserver and ResizeObserver against the estimated layout, as page code: the body of a function that gets
// `host` and returns the classes. Compiled when a page first asks for one of them.
//
// host.measure(el): [x, y, width, height, shown]; host.version(): changes with the DOM; host.report(error);
// host.isElement(o), host.isDocument(o)
export const OBSERVERS = `
const g = globalThis;
const { setTimeout, setInterval, clearInterval, performance, DOMRectReadOnly } = g;
const define = (C, name, own) => Object.defineProperties(C.prototype, { [Symbol.toStringTag]: { value: name, configurable: true }, ...Object.fromEntries((own || []).map((k) => [k, { enumerable: true }])) });
const need = (given, call, C) => { if (!given.length) throw new TypeError("Failed to execute '" + call + "' on '" + C + "': 1 argument required, but only 0 present."); if (!host.isElement(given[0])) throw new TypeError("Failed to execute '" + call + "' on '" + C + "': parameter 1 is not of type 'Element'."); };
const callback = (given, C) => { const fail = (why) => { throw new TypeError("Failed to construct '" + C + "': " + why); }; if (!given.length) fail('1 argument required, but only 0 present.'); if (typeof given[0] !== 'function') fail("parameter 1 is not of type 'Function'."); };

// ---- When to look: once after observe(), then whenever the DOM changed (polled) or the window scrolled. As in a
// browser frame everything is measured first, then the callbacks run: one that changes the DOM would otherwise force a
// new layout for each observer after it
const observers = new Set();
let timer = null, version = -1, scheduled = false;
const check = () => {
  scheduled = false;
  // Sizes are told before positions
  for (const o of [...observers].sort((a, b) => a.order - b.order)) o.collect();
  for (const o of [...observers].sort((a, b) => a.order - b.order)) o.deliver();
};
const schedule = () => { if (!scheduled) { scheduled = true; setTimeout(check, 0); } };
const watch = (o) => {
  observers.add(o);
  schedule();
  if (timer !== null) return;
  timer = setInterval(() => {
    if (!observers.size) { clearInterval(timer); timer = null; return; }
    const now = host.version();
    if (now !== version) { version = now; check(); }
  }, 100);
};
if (typeof g.addEventListener === 'function') g.addEventListener('scroll', () => { if (observers.size) check(); });
const start = (observer, fn, order, look) => {
  const o = {
    order, targets: new Map(), queue: [],
    collect() { look(o); },
    deliver() {
      const entries = o.queue.splice(0);
      if (entries.length) try { fn.call(observer, entries, observer); } catch (e) { host.report(e); }
    },
    stop() { o.targets.clear(); o.queue.length = 0; observers.delete(o); },
    drop(el) { o.targets.delete(el); o.queue = o.queue.filter((e) => e.target !== el); if (!o.targets.size) observers.delete(o); },
  };
  return o;
};

// ---- IntersectionObserver
class IntersectionObserverEntry {
  #i;
  constructor(init) {
    if (!arguments.length) throw new TypeError("Failed to construct 'IntersectionObserverEntry': 1 argument required, but only 0 present.");
    this.#i = init;
  }
  get time() { return this.#i.time; }
  get rootBounds() { return this.#i.rootBounds; }
  get boundingClientRect() { return this.#i.boundingClientRect; }
  get intersectionRect() { return this.#i.intersectionRect; }
  get isIntersecting() { return this.#i.isIntersecting; }
  get isVisible() { return false; }
  get intersectionRatio() { return this.#i.intersectionRatio; }
  get target() { return this.#i.target; }
}
define(IntersectionObserverEntry, 'IntersectionObserverEntry', ['time', 'rootBounds', 'boundingClientRect', 'intersectionRect', 'isIntersecting', 'isVisible', 'intersectionRatio', 'target']);

const UNITS = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 96 / 72, pc: 16 };
// '10px 5%' -> top, right, bottom, left
const margins = (text, name) => {
  const fail = (why) => { throw new DOMException("Failed to construct 'IntersectionObserver': " + why, 'SyntaxError'); };
  const parts = String(text).trim().split(/\\s+/).filter(Boolean).map((part) => {
    const m = /^([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?)(px|%|in|cm|mm|q|pt|pc)$/i.exec(part);
    if (!m) fail(name + ' must be specified in absolute length units or percent.');
    return m[2] === '%' ? { n: Number(m[1]), percent: true } : { n: Math.floor(Number(m[1]) * UNITS[m[2].toLowerCase()]) };
  });
  if (parts.length > 4) fail('Extra text found at the end of ' + name + '.');
  const [t = { n: 0 }, r = t, b = t, l = r] = parts;
  return [t, r, b, l];
};
const inPixels = (m, whole) => (m.percent ? m.n * whole / 100 : m.n);

class IntersectionObserver {
  #o; #root; #margins; #scroll; #thresholds;
  constructor(callback_, options) {
    callback(arguments, 'IntersectionObserver');
    const { root = null, rootMargin = '0px', scrollMargin = '0px', threshold = 0 } = options || {};
    if (root !== null && !host.isElement(root) && !host.isDocument(root)) throw new TypeError("Failed to construct 'IntersectionObserver': Failed to read the 'root' property from 'IntersectionObserverInit': The provided value is not of type '(Document or Element)'.");
    this.#root = root;
    this.#margins = margins(rootMargin, 'rootMargin');
    this.#scroll = margins(scrollMargin, 'scrollMargin');
    const list = (threshold !== null && typeof threshold === 'object' ? [...threshold] : [threshold]).map(Number);
    if (!list.every(Number.isFinite)) throw new TypeError("Failed to construct 'IntersectionObserver': Failed to read the 'threshold' property from 'IntersectionObserverInit': The provided double value is non-finite.");
    if (list.some((t) => t < 0 || t > 1)) throw new RangeError("Failed to construct 'IntersectionObserver': Threshold values must be numbers between 0 and 1");
    this.#thresholds = Object.freeze(list.length ? list.sort((a, b) => a - b) : [0]);
    this.#o = start(this, callback_, 1, (o) => {
      for (const [el, before] of [...o.targets]) {
        const i = this.#look(el);
        // Which thresholds the ratio is past; -1: not intersecting
        const band = i.isIntersecting ? this.#thresholds.filter((t) => i.intersectionRatio >= t).length : -1;
        if (before === null || band !== before) { o.targets.set(el, band); o.queue.push(new IntersectionObserverEntry(i)); }
      }
    });
  }
  get root() { return this.#root; }
  get rootMargin() { return this.#margins.map((m) => m.n + (m.percent ? '%' : 'px')).join(' '); }
  get scrollMargin() { return this.#scroll.map((m) => m.n + (m.percent ? '%' : 'px')).join(' '); }
  get thresholds() { return this.#thresholds; }
  get delay() { return 0; }
  get trackVisibility() { return false; }
  observe(target) {
    need(arguments, 'observe', 'IntersectionObserver');
    if (this.#o.targets.has(target)) return;
    this.#o.targets.set(target, null);
    watch(this.#o);
  }
  unobserve(target) { need(arguments, 'unobserve', 'IntersectionObserver'); this.#o.drop(target); }
  disconnect() { this.#o.stop(); }
  takeRecords() { return this.#o.queue.splice(0); }
  #look(el) {
    const [x, y, width, height, shown] = host.measure(el);
    const [rx, ry, rw, rh] = this.#root && host.isElement(this.#root) ? host.measure(this.#root) : [0, 0, g.innerWidth, g.innerHeight];
    const [t, r, b, l] = this.#margins;
    const root = { top: ry - inPixels(t, rh), left: rx - inPixels(l, rw), bottom: ry + rh + inPixels(b, rh), right: rx + rw + inPixels(r, rw) };
    const top = Math.max(y, root.top), bottom = Math.min(y + height, root.bottom), left = Math.max(x, root.left), right = Math.min(x + width, root.right);
    const touching = shown && bottom >= top && right >= left;
    const area = width * height;
    return {
      target: el, time: performance.now(), isIntersecting: touching,
      intersectionRatio: touching ? (area > 0 ? Math.max(0, right - left) * Math.max(0, bottom - top) / area : 1) : 0,
      boundingClientRect: shown ? new DOMRectReadOnly(x, y, width, height) : new DOMRectReadOnly(),
      intersectionRect: touching ? new DOMRectReadOnly(left, top, right - left, bottom - top) : new DOMRectReadOnly(),
      rootBounds: new DOMRectReadOnly(root.left, root.top, root.right - root.left, root.bottom - root.top),
    };
  }
}
define(IntersectionObserver, 'IntersectionObserver', ['root', 'rootMargin', 'scrollMargin', 'thresholds', 'delay', 'trackVisibility', 'observe', 'unobserve', 'disconnect', 'takeRecords']);

// ---- ResizeObserver. Orbis does not know paddings and borders, so the boxes of an element are the same
const KEY = {};
class ResizeObserverSize {
  #w; #h;
  constructor(key, w, h) { if (key !== KEY) throw new TypeError("Failed to construct 'ResizeObserverSize': Illegal constructor"); this.#w = w; this.#h = h; }
  get inlineSize() { return this.#w; }
  get blockSize() { return this.#h; }
}
class ResizeObserverEntry {
  #target; #rect; #box; #device;
  constructor(key, target, w, h) {
    if (key !== KEY) throw new TypeError("Failed to construct 'ResizeObserverEntry': Illegal constructor");
    this.#target = target;
    this.#rect = new DOMRectReadOnly(0, 0, w, h);
    const ratio = g.devicePixelRatio || 1;
    this.#box = Object.freeze([new ResizeObserverSize(KEY, w, h)]);
    this.#device = Object.freeze([new ResizeObserverSize(KEY, Math.round(w * ratio), Math.round(h * ratio))]);
  }
  get target() { return this.#target; }
  get contentRect() { return this.#rect; }
  get borderBoxSize() { return this.#box; }
  get contentBoxSize() { return this.#box; }
  get devicePixelContentBoxSize() { return this.#device; }
}
define(ResizeObserverSize, 'ResizeObserverSize', ['inlineSize', 'blockSize']);
define(ResizeObserverEntry, 'ResizeObserverEntry', ['target', 'contentRect', 'borderBoxSize', 'contentBoxSize', 'devicePixelContentBoxSize']);

class ResizeObserver {
  #o;
  constructor(callback_) {
    callback(arguments, 'ResizeObserver');
    this.#o = start(this, callback_, 0, (o) => {
      for (const [el, before] of [...o.targets]) {
        const [, , w, h, shown] = host.measure(el);
        const size = shown ? w + ' ' + h : '0 0';
        if (size === before) continue;
        o.targets.set(el, size);
        o.queue.push(new ResizeObserverEntry(KEY, el, shown ? w : 0, shown ? h : 0));
      }
    });
  }
  observe(target, options) {
    need(arguments, 'observe', 'ResizeObserver');
    const box = options === undefined || options === null || options.box === undefined ? 'content-box' : String(options.box);
    if (!/^(content-box|border-box|device-pixel-content-box)$/.test(box)) throw new TypeError("Failed to execute 'observe' on 'ResizeObserver': Failed to read the 'box' property from 'ResizeObserverOptions': The provided value '" + box + "' is not a valid enum value of type ResizeObserverBoxOptions.");
    if (this.#o.targets.has(target)) return;
    this.#o.targets.set(target, null);
    watch(this.#o);
  }
  unobserve(target) { need(arguments, 'unobserve', 'ResizeObserver'); this.#o.drop(target); }
  disconnect() { this.#o.stop(); }
}
define(ResizeObserver, 'ResizeObserver', ['observe', 'unobserve', 'disconnect']);

return { IntersectionObserver, IntersectionObserverEntry, ResizeObserver, ResizeObserverEntry, ResizeObserverSize };
`;
