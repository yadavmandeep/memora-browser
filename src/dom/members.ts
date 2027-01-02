import { REALM, MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, MemoraTextNode, getAttr, hasAttr, removeAttr, setAttr, tokenList } from './node.js';
import { installDocumentApi } from './document-api.js';
import { installAria } from './aria.js';
import { completeInternals } from './element-internals.js';
import { installShadowMarkup } from './shadow-markup.js';
import { assignedSlot } from './flat-tree.js';
import { bumpStyleSheetVersion } from './node.js';
import { constructedFor } from './cssom.js';
import { initialOf, initialText, setInitial, setInitialText } from '../engine/activation.js';
import { installXPathMembers } from './xpath-api.js';
import { DOCUMENT_EVENTS, GLOBAL_EVENTS, handlerMembers } from './event-handlers.js';

// Standard DOM members page scripts and frameworks use, added to Memora's node prototypes. Only members with
// real behaviour belong here: an API Orbis cannot provide stays undefined so that pages detect it is missing.

type Define = (proto: any, name: string, desc: PropertyDescriptor) => void;

// Only sheets made with `new CSSStyleSheet()` of the same document can be adopted
function checkAdopted(root: any, sheet: unknown): void {
  const from = constructedFor(sheet), doc = root.nodeType === 9 ? root : root.host.ownerDocument ?? root[REALM]?.document;
  const fail = (err: Error) => { throw root[REALM]?.fault(err) ?? err; };
  if (from === undefined) fail(new TypeError("Failed to set the 'adoptedStyleSheets' property on 'Document': Failed to convert value to 'CSSStyleSheet'."));
  if (from === null) fail(new DOMException("Failed to set the 'adoptedStyleSheets' property on 'Document': Can't adopt non-constructed stylesheets.", 'NotAllowedError'));
  if (from !== doc) fail(new DOMException("Failed to set the 'adoptedStyleSheets' property on 'Document': Sharing constructed stylesheets in multiple documents is not allowed", 'NotAllowedError'));
}

export function installDomMembers(define: Define): void {
  const node = MemoraNode.prototype;
  const el = MemoraElement.prototype;
  const doc = MemoraDocument.prototype;
  const method = (proto: any, name: string, value: (this: any, ...args: any[]) => any) => define(proto, name, { value, writable: true });

  // ---- Event handler properties of the document; those of elements belong to HTMLElement and SVGElement (html-members.ts)
  for (const [name, d] of Object.entries(handlerMembers([...GLOBAL_EVENTS, ...DOCUMENT_EVENTS]))) define(doc, name, d);

  installDocumentApi(define, method);
  method(el, 'webkitMatchesSelector', function (this: MemoraElement, s: string) { return this.matches(s); });

  // ---- Slots
  // Page code does not get the slot of a closed shadow tree
  for (const proto of [el, MemoraTextNode.prototype]) define(proto, 'assignedSlot', { get(this: MemoraNode) { return this.parentNode?._shadow?.mode === 'open' ? assignedSlot(this) ?? null : null; } });
  installShadowMarkup(method);
  installAria(define);
  completeInternals();

  // ---- Reflected attributes
  const text = (name: string, attr = name.toLowerCase()) => define(el, name, {
    get(this: MemoraElement) { return getAttr(this, attr) ?? ''; },
    set(this: MemoraElement, v: any) { setAttr(this, attr, String(v)); },
  });
  const nullable = (name: string, attr: string) => define(el, name, {
    get(this: MemoraElement) { return getAttr(this, attr); },
    set(this: MemoraElement, v: any) { if (v === null || v === undefined) removeAttr(this, attr); else setAttr(this, attr, String(v)); },
  });
  const flag = (name: string, attr = name.toLowerCase(), tags?: string[]) => define(el, name, {
    get(this: MemoraElement) { return !tags || tags.includes(this.localName) ? hasAttr(this, attr) : undefined; },
    set(this: MemoraElement, v: any) { if (v) setAttr(this, attr, ''); else removeAttr(this, attr); },
  });
  const url = (name: string, tags: string[]) => define(el, name, {
    get(this: MemoraElement) {
      const v = getAttr(this, name);
      if (!tags.includes(this.localName)) return undefined;
      if (!v) return name === 'action' ? this.ownerDocument?.URL ?? '' : '';
      try { return new URL(v, (this as any).baseURI).href; } catch { return v; }
    },
    set(this: MemoraElement, v: any) { setAttr(this, name, String(v)); },
  });
  url('src', ['script', 'img', 'iframe', 'frame', 'source', 'video', 'audio', 'embed', 'track', 'input']);
  url('action', ['form']);
  for (const n of ['rel', 'target', 'alt', 'media', 'integrity', 'slot', 'dir']) text(n);
  nullable('crossOrigin', 'crossorigin');
  flag('defer', 'defer', ['script']);
  // A script made by createElement is async unless the page says `async = false` (then such scripts run in order)
  define(el, 'async', {
    get(this: MemoraElement) { return this.localName === 'script' ? hasAttr(this, 'async') || (!!this[REALM]?.unstarted.has(this) && !(this as any)._inOrder) : undefined; },
    set(this: MemoraElement, v: any) { if (v) setAttr(this, 'async', ''); else { removeAttr(this, 'async'); Object.defineProperty(this, '_inOrder', { value: true, configurable: true }); } },
  });
  flag('noModule', 'nomodule', ['script']);
  flag('inert');
  flag('open', 'open', ['dialog']);
  define(el, 'method', {
    get(this: MemoraElement) {
      if (this.localName !== 'form') return undefined;
      const m = (getAttr(this, 'method') || '').toLowerCase();
      return m === 'post' || m === 'dialog' ? m : 'get';
    },
    set(this: MemoraElement, v: any) { setAttr(this, 'method', String(v)); },
  });
  define(el, 'defaultValue', {
    get(this: MemoraElement) { return this.localName === 'textarea' ? initialText(this) : initialOf(this, 'value') ?? ''; },
    set(this: MemoraElement, v: any) {
      if (this.localName === 'textarea') { if (!setInitialText(this, String(v))) this.textContent = String(v); }
      else if (!setInitial(this, 'value', String(v))) setAttr(this, 'value', String(v));
    },
  });
  define(el, 'defaultChecked', {
    get(this: MemoraElement) { return initialOf(this, 'checked') !== null; },
    set(this: MemoraElement, v: any) {
      if (setInitial(this, 'checked', v ? '' : null)) return;
      if (v) setAttr(this, 'checked', ''); else removeAttr(this, 'checked');
    },
  });
  define(el, 'defaultSelected', {
    get(this: MemoraElement) { return this.localName === 'option' ? initialOf(this, 'selected') !== null : undefined; },
    set(this: MemoraElement, v: any) { if (!setInitial(this, 'selected', v ? '' : null)) { if (v) setAttr(this, 'selected', ''); else removeAttr(this, 'selected'); } },
  });
  for (const [name, attr] of [['relList', 'rel'], ['part', 'part']]) {
    define(el, name, { get(this: MemoraElement) { return tokenList(this, attr); }, set(this: MemoraElement, v: any) { setAttr(this, attr, String(v)); } });
  }
  define(el, 'contentEditable', {
    get(this: MemoraElement) { return getAttr(this, 'contenteditable') ?? 'inherit'; },
    set(this: MemoraElement, v: any) { setAttr(this, 'contenteditable', String(v)); },
  });

  // ---- Constructed stylesheets of a document or shadow root
  for (const proto of [doc, MemoraShadowRoot.prototype]) {
    define(proto, 'adoptedStyleSheets', {
      get(this: any) {
        // Arrays are changed in place too (push)
        return (this._adopted ??= new Proxy([] as any[], { set: (list, key, value) => { if (key !== 'length') checkAdopted(this, value); (list as any)[key] = value; bumpStyleSheetVersion(); return true; } }));
      },
      set(this: any, sheets: Iterable<any>) { const own = [...sheets]; for (const s of own) checkAdopted(this, s); const list = this.adoptedStyleSheets; list.length = 0; list.push(...own); },
    });
  }

  installXPathMembers(method);

  // ---- Document
  define(doc, 'documentURI', { get(this: MemoraDocument) { return this.URL; } });
  for (const name of ['characterSet', 'charset', 'inputEncoding']) define(doc, name, { get(this: MemoraDocument) { return this._charset ?? 'UTF-8'; } });
  define(doc, 'domain', { get(this: MemoraDocument) { try { return new URL(this.URL).hostname; } catch { return ''; } } });
  // A document that is not shown has no window (the page's own is set in dom-compat.ts)
  define(doc, 'defaultView', { get: () => null });
  define(doc, 'location', { get: () => null });
  define(doc, 'referrer', { value: '', writable: true });

}
