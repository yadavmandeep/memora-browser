import { getAttr, type MemoraElement } from '../dom/node.js';
import { selectAll } from '../dom/selector.js';
import { open, pack, required, targetUrl } from '../runtime/messaging.js';
import { fireScope } from '../runtime/worker.js';
import type { MemoraPage } from './page.js';

// Windows of other documents as page code sees them: iframe.contentWindow, parent, top and the source of a message.
// Each page has one object per other window. It stays the same when that window loads another document, everything of a
// same-origin window can be reached through it, and of other windows only what browsers allow.

// Documents without an address of their own belong to the page they are in
function originOfPage(page: MemoraPage): string {
  let p = page;
  while (/^about:/.test(p.url) && p.parentFrame) p = p.parentFrame;
  try { return new URL(p.url).origin; } catch { return 'null'; }
}
export function sameOriginPages(a: MemoraPage, b: MemoraPage): boolean {
  const origin = originOfPage(a);
  return a === b || (origin === originOfPage(b) && (origin !== 'null' || a.topPage === b.topPage));
}

// location.ancestorOrigins
export function ancestorOrigins(page: MemoraPage): string[] {
  const out: string[] = [];
  for (let p = page.parentFrame; p; p = p.parentFrame) out.push(originOfPage(p));
  return out;
}

const views = new WeakMap<MemoraPage, WeakMap<MemoraPage, object>>();
export function windowOf(target: MemoraPage, viewer: MemoraPage): object {
  if (target === viewer) return viewer.sandbox.globalThis;
  let own = views.get(viewer);
  if (!own) views.set(viewer, (own = new WeakMap()));
  let view = own.get(target);
  if (!view) own.set(target, (view = createView(target, viewer)));
  return view;
}

function post(from: MemoraPage, to: MemoraPage, message: any, target?: any, transfer?: any): void {
  const options = target !== null && typeof target === 'object' ? target : { targetOrigin: target, transfer };
  const packed = pack(message, options.transfer);
  const wanted = String(options.targetOrigin ?? '/');
  const origin = originOfPage(from);
  if (wanted !== '*') {
    const allowed = wanted === '/' ? origin : new URL(targetUrl(wanted)).origin;
    if (allowed !== originOfPage(to)) return;
  }
  // Nobody listens in a document without scripts
  if (!to.hasSandbox) return;
  const { sandbox } = to;
  sandbox.realm.host.task(() => {
    const { data, ports } = open(packed, sandbox.realm as any);
    fireScope(sandbox, 'message', { data, ports, origin, lastEventId: '', source: windowOf(from, to) });
  });
}

function createView(target: MemoraPage, viewer: MemoraPage): object {
  const postMessage = function (message: any, options?: any, transfer?: any) {
    try { required(arguments.length, 'postMessage', 'Window'); post(viewer, target, message, options, transfer); } catch (err) { throw viewer.sandbox.realm.fault(err); }
  };
  const nothing = () => {};
  const location = Object.freeze(Object.defineProperties(Object.create(null), {
    // Only the frames of a page may be sent elsewhere: a frame that wants to break out of its page is ignored
    href: { set: (url: string) => navigate(url) },
    replace: { value: (url: string) => navigate(url, 'replace') },
  }));
  const navigate = (url: string, history: 'push' | 'replace' = 'push') => {
    let href: string;
    try { href = new URL(String(url), (viewer.document as any).baseURI || viewer.url).href; } catch { throw viewer.sandbox.realm.fault(new DOMException(`Failed to set the 'href' property on 'Location': '${url}' is not a valid URL.`, 'SyntaxError')); }
    if (!isInside(target, viewer)) return;
    void target.goto(href, { history, initiator: viewer.initiator() }).catch(() => {});
  };
  const open_: Record<string, () => any> = {
    postMessage: () => postMessage, focus: () => nothing, blur: () => nothing, close: () => nothing,
    closed: () => false, length: () => frameElements(target).length, opener: () => null,
    window: () => view, self: () => view, frames: () => view,
    parent: () => windowOf(target.parentFrame ?? target, viewer), top: () => windowOf(target.topPage, viewer),
    // Looked at by code that awaits or prints a value
    then: () => undefined,
  };
  const OWN = new Set(['postMessage', 'window', 'self', 'parent', 'top', 'closed']);
  const real = (): any => {
    if (!sameOriginPages(target, viewer)) return null;
    viewer.sandbox.link(target.sandbox);
    return target.sandbox.globalThis;
  };
  const refuse = (what: PropertyKey): never => {
    throw viewer.sandbox.realm.fault(new DOMException(`Failed to read a named property '${String(what)}' from 'Window': Blocked a frame with origin "${originOfPage(viewer)}" from accessing a cross-origin frame.`, 'SecurityError'));
  };
  const child = (key: string) => {
    const page = frameByKey(target, key);
    return page && windowOf(page, viewer);
  };
  const view: object = new Proxy(Object.create(null), {
    get(_t, key) {
      if (typeof key === 'string' && OWN.has(key)) return open_[key]();
      const g = real();
      if (g && key in g) return g[key];
      const frame = typeof key === 'string' ? child(key) : undefined;
      if (frame || g) return frame ?? undefined;
      if (key === 'location') return location;
      if (typeof key === 'string' && Object.hasOwn(open_, key)) return open_[key]();
      return typeof key === 'symbol' ? undefined : refuse(key);
    },
    set(_t, key, value) {
      const g = real();
      if (g) g[key] = value;
      else if (key === 'location') navigate(String(value));
      else refuse(key);
      return true;
    },
    has(_t, key) { const g = real(); return g ? key in g : typeof key === 'string' && (Object.hasOwn(open_, key) || key === 'location'); },
    deleteProperty(_t, key) { const g = real(); return g ? delete g[key] : refuse(key); },
    ownKeys() { const g = real(); return g ? Reflect.ownKeys(g) : ['postMessage', 'closed', 'length', 'location', 'parent', 'top', 'self', 'window']; },
    getOwnPropertyDescriptor(_t, key) {
      const g = real();
      const d = g && Object.getOwnPropertyDescriptor(g, key);
      return d ? { ...d, configurable: true } : undefined;
    },
    defineProperty(_t, key, d) { const g = real(); return g ? Reflect.defineProperty(g, key, d) && d.configurable !== false : refuse(key); },
    getPrototypeOf() { const g = real(); return g ? Object.getPrototypeOf(g) : null; },
    setPrototypeOf: () => false,
    preventExtensions: () => false,
  });
  return view;
}

export function isInside(page: MemoraPage, ancestor: MemoraPage): boolean {
  for (let p = page.parentFrame; p; p = p.parentFrame) if (p === ancestor) return true;
  return false;
}

const frameElements = (page: MemoraPage): MemoraElement[] => selectAll('iframe, frame', page.document);
function frameByKey(page: MemoraPage, key: string): MemoraPage | null {
  const all = frameElements(page);
  const el = /^\d{1,5}$/.test(key) ? all[Number(key)] : all.find(e => getAttr(e, 'name') === key);
  return el ? page.loadedFrame(el) : null;
}

// parent, top, frameElement, frames and length of a page's window
export function installFrameWindows(page: MemoraPage): void {
  const g = page.sandbox.globals;
  const replaceable = (name: string, get: () => any) => Object.defineProperty(g, name, {
    get, set(value) { Object.defineProperty(g, name, { value, writable: true, configurable: true, enumerable: true }); }, configurable: true, enumerable: true,
  });
  replaceable('length', () => frameElements(page).length);
  const own = page.sandbox.globalThis;
  replaceable('frames', () => (frameElements(page).length ? frames : own));
  const frames = new Proxy(own, {
    get(_t, key) {
      const frame = typeof key === 'string' ? frameByKey(page, key) : null;
      return frame ? windowOf(frame, page) : own[key];
    },
    set(_t, key, value) { own[key] = value; return true; },
  });
  const { parentFrame } = page;
  if (!parentFrame) return;
  replaceable('parent', () => windowOf(parentFrame, page));
  Object.defineProperty(g, 'top', { get: () => windowOf(page.topPage, page), configurable: true, enumerable: true });
  Object.defineProperty(g, 'frameElement', { get: () => (sameOriginPages(page, parentFrame) ? parentFrame.elementOfFrame(page) : null), configurable: true, enumerable: true });
}
