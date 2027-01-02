import { REALM, type MemoraDocument, type MemoraElement } from './node.js';
import { formOf } from './form-owner.js';

// Event handlers: element.onclick, <button onclick="..."> and window.onload. A handler is one of the listeners of its
// target, at the place where it was first set (HTML Standard, "event handlers"). The code of an attribute is compiled when
// the handler is first asked for or runs.

const words = (text: string) => text.trim().split(/\s+/);

// Events of every element, the document and the window
export const GLOBAL_EVENTS = words(`abort animationcancel animationend animationiteration animationstart auxclick beforeinput beforematch
  beforetoggle blur cancel canplay canplaythrough change click close command contextlost contextmenu contextrestored copy cuechange cut dblclick
  drag dragend dragenter dragleave dragover dragstart drop durationchange emptied ended error focus formdata gotpointercapture input invalid
  keydown keypress keyup load loadeddata loadedmetadata loadstart lostpointercapture mousedown mouseenter mouseleave mousemove mouseout
  mouseover mouseup paste pause play playing pointercancel pointerdown pointerenter pointerleave pointermove pointerout pointerover
  pointerrawupdate pointerup progress ratechange reset resize scroll scrollend securitypolicyviolation seeked seeking select selectionchange
  selectstart slotchange stalled submit suspend timeupdate toggle transitioncancel transitionend transitionrun transitionstart volumechange
  waiting webkitAnimationEnd webkitAnimationIteration webkitAnimationStart webkitTransitionEnd wheel`);
// Only of the window. <body> and <frameset> have them too, and the next ones, for the window
export const WINDOW_EVENTS = words(`afterprint beforeprint beforeunload hashchange languagechange message messageerror offline online pagehide
  pageshow popstate rejectionhandled storage unhandledrejection unload`);
export const BODY_EVENTS = [...words('blur error focus load resize scroll'), ...WINDOW_EVENTS];
export const DOCUMENT_EVENTS = words('readystatechange visibilitychange');
// Where the device has a touch screen
export const TOUCH_EVENTS = words('touchcancel touchend touchmove touchstart');
export const WORKER_EVENTS: Record<string, string[]> = {
  worker: words('error languagechange message messageerror offline online rejectionhandled unhandledrejection'),
  shared: words('connect error languagechange offline online rejectionhandled unhandledrejection'),
  service: words('activate error fetch install languagechange message messageerror offline online rejectionhandled unhandledrejection'),
};

const attributeName = (type: string): string => `on${type.toLowerCase()}`;
// By attribute
const EVENT_OF = new Map([...GLOBAL_EVENTS, ...WINDOW_EVENTS, ...TOUCH_EVENTS].map(type => [attributeName(type), type]));
const OF_WINDOW = new Set(BODY_EVENTS);
const isBody = (el: MemoraElement) => el.localName === 'body' || el.localName === 'frameset';

// `code`: an attribute that is not compiled yet
export interface Handler { value: any; code?: string; listener: object | null }
// Handlers of a window, kept with its listeners (runtime/v8-sandbox.ts)
export interface WindowHandlers { get(type: string): any; set(type: string, value: any, code?: string): void }

// The window of a document that is shown in one
const windowOf = (el: MemoraElement): WindowHandlers | undefined => (el.ownerDocument as any)?.__window?.handlers;

function place(el: MemoraElement, type: string, h: Handler): void {
  const map = (el._listeners ??= new Map());
  const list = map.get(type);
  const listener = { fn: h as any, capture: false, once: false, handler: h };
  h.listener = listener;
  map.set(type, list ? [...list, listener] : [listener]);
}
function displace(el: MemoraElement, type: string, h: Handler): void {
  if (!h.listener) return;
  (h.listener as any).removed = true;
  el._listeners!.set(type, el._listeners!.get(type)!.filter(l => l !== h.listener));
  h.listener = null;
}

// Makes the handler of an attribute one of the listeners. Called before a listener is added and when an event arrives, so
// that it has its place among them without any work for attributes nobody needs
export function noticeAttribute(el: MemoraElement, type: string, name: string): void {
  const code = el._attrs!.get(name);
  if (code === undefined || el._handlers?.has(type) || EVENT_OF.get(name) !== type || (OF_WINDOW.has(type) && isBody(el))) return;
  const h: Handler = { value: null, code, listener: null };
  (el._handlers ??= new Map()).set(type, h);
  place(el, type, h);
}

// ---- Attributes of <body>, which stand for handlers of the window

const noticed = new WeakSet<MemoraElement>();
export function noticeBody(doc: MemoraDocument, win: WindowHandlers): void {
  const root = doc._kids.find(n => n.nodeType === 1) as MemoraElement | undefined;
  const body = root?._kids.find(n => n.nodeType === 1 && isBody(n as MemoraElement)) as MemoraElement | undefined;
  if (body?._attrs && !noticed.has(body)) readBody(body, win);
}
function readBody(body: MemoraElement, win: WindowHandlers): void {
  noticed.add(body);
  for (const [name, code] of body._attrs!) {
    const type = name.startsWith('on') ? EVENT_OF.get(name) : undefined;
    if (type && OF_WINDOW.has(type)) win.set(type, null, code);
  }
}

// An attribute whose name starts with "on" was written or (null) removed
export function attributeWritten(el: MemoraElement, name: string, code: string | null): void {
  const type = EVENT_OF.get(name);
  if (!type) return;
  if (OF_WINDOW.has(type) && isBody(el)) {
    const win = windowOf(el);
    if (!win) return;
    if (code !== null && !noticed.has(el)) readBody(el, win); else win.set(type, null, code ?? undefined);
    return;
  }
  const h = el._handlers?.get(type);
  if (!h) return;
  h.value = null;
  h.code = code ?? undefined;
  if (code === null) displace(el, type, h); else if (!h.listener) place(el, type, h);
}

// ---- The properties

function current(el: MemoraElement, type: string, h: Handler): any {
  if (h.code === undefined) return h.value;
  const doc = el.nodeType === 9 ? el as MemoraDocument : el.ownerDocument;
  // No window, no scripts
  if (!doc?.inlineHandlerCompiler || inTemplate(el)) return null;
  const { code } = h;
  h.code = undefined;
  try {
    h.value = doc.inlineHandlerCompiler(code, attributeName(type), [el._ns && !isHtml(el) ? 'evt' : 'event'], el.nodeType === 9 ? [doc] : [doc, ...[formFor(el)].filter(form => form !== null), el]);
  } catch (err) { failed(el, type, err); }
  return h.value;
}
const inTemplate = (el: any): boolean => { while (el.parentNode) el = el.parentNode; return !!el._templateOf; };
// Only elements that belong to forms; images count here too
const FORM_PARTS = new Set(['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea']);
const formFor = (el: MemoraElement): MemoraElement | null => {
  if (el.localName !== 'img') return FORM_PARTS.has(el.localName) || el.localName.includes('-') ? formOf(el) : null;
  let p = el.parentNode;
  while (p && p.localName !== 'form') p = p.parentNode;
  return p;
};
const isHtml = (el: MemoraElement) => el.namespaceURI === 'http://www.w3.org/1999/xhtml';

function failed(el: MemoraElement, type: string, err: unknown): void {
  const realm = el[REALM];
  if (realm) realm.report(err); else console.error(`[MemoraDOM] Error in ${type} listener:`, err);
}

function getHandler(el: MemoraElement, type: string): any {
  if (OF_WINDOW.has(type) && isBody(el)) return windowOf(el)?.get(type) ?? null;
  if (el._attrs) noticeAttribute(el, type, attributeName(type));
  const h = el._handlers?.get(type);
  return h ? current(el, type, h) : null;
}

export const asHandler = (value: any): any => (typeof value === 'function' || (typeof value === 'object' && value !== null) ? value : null);

function setHandler(el: MemoraElement, type: string, value: any): void {
  value = asHandler(value);
  if (OF_WINDOW.has(type) && isBody(el)) { windowOf(el)?.set(type, value); return; }
  if (el._attrs) noticeAttribute(el, type, attributeName(type));
  let h = el._handlers?.get(type);
  if (!h) {
    if (value === null) return;
    (el._handlers ??= new Map()).set(type, (h = { value, listener: null }));
  }
  h.value = value;
  h.code = undefined;
  if (value === null) displace(el, type, h); else if (!h.listener) place(el, type, h);
}

export function runHandler(el: MemoraElement, event: any, h: Handler): void {
  const fn = current(el, event.type, h);
  if (typeof fn === 'function' && fn.call(el, event) === false) event.preventDefault();
}

// Called on a prototype, they have no element
const checked = (node: any): MemoraElement => { if (node === null || typeof node !== 'object' || !Object.hasOwn(node, 'nodeType')) throw node?.[REALM]?.fault(new TypeError('Illegal invocation')) ?? new TypeError('Illegal invocation'); return node; };
// Descriptors of on<event> for classes of nodes
export function handlerMembers(types: string[]): PropertyDescriptorMap {
  return Object.fromEntries(types.map((type) => {
    const name = attributeName(type);
    const members = {
      get [name](): any { return getHandler(checked(this), type); },
      set [name](value: any) { setHandler(checked(this), type, value); },
    };
    return [name, Object.getOwnPropertyDescriptor(members, name)!];
  }));
}

// Names the code of an attribute does not take from its element or document (onclick="remove(this)" calls the page's own
// function): those of the standard, and members the engine has where a browser has none
const UNSCOPABLE = {
  element: ['after append before prepend remove replaceChildren replaceWith slot', 'content attributeMap layoutBox insertAdjacentNodes isFileInput selectedOption assignedNodes assignedElements composedRoot'].map(words),
  document: ['append prepend replaceChildren', `content attributeMap layoutBox insertAdjacentNodes isFileInput selectedOption assignedNodes assignedElements composedRoot
    localName inlineHandlerCompiler cookieAccessor locationAccessor attributes tagName prefix namespaceURI shadowRoot attachShadow matches closest id className classList innerHTML outerHTML
    click focus slot role part blur tabIndex style checkVisibility scrollIntoView scrollTop scrollLeft scrollTo scroll scrollBy clientWidth clientHeight scrollWidth scrollHeight clientTop clientLeft
    dataset own nextElementSibling previousElementSibling before after remove replaceWith assignedSlot`].map(words),
};
export function unscopables(kind: 'element' | 'document'): object {
  const [standard, own] = UNSCOPABLE[kind];
  const names = Object.create(null);
  for (const name of own) Object.defineProperty(names, name, { value: true, writable: true, configurable: true, enumerable: false });
  for (const name of standard) Object.defineProperty(names, name, { value: true, writable: true, configurable: true, enumerable: true });
  return names;
}

// ---- The same on window objects and the global objects of workers

const windows = new WeakMap<object, WindowHandlers>();
const globalMembers = new Map<string, PropertyDescriptorMap>();
export function installGlobalHandlers(global: object, seen: object, types: string[], handlers: WindowHandlers): void {
  windows.set(global, handlers);
  // The object page code has
  windows.set(seen, handlers);
  const key = types.join();
  let members = globalMembers.get(key);
  if (!members) {
    globalMembers.set(key, (members = Object.fromEntries(types.map((type) => {
      const name = attributeName(type);
      const own = {
        get [name](): any { return windows.get(this)?.get(type); },
        set [name](value: any) { windows.get(this)?.set(type, asHandler(value)); },
      };
      return [name, Object.getOwnPropertyDescriptor(own, name)!];
    }))));
  }
  Object.defineProperties(global, members);
}
