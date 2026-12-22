import vm from 'node:vm';
import { MemoraNode, MemoraElement, MemoraDocument, MemoraTextNode, MemoraCommentNode, MemoraFragment, MemoraShadowRoot, MemoraTokenList, getAttr, hasAttr, insertNode, make, removeAttr, removeNode, setAttr } from '../dom/node.js';
import { NODE_FILTER, NodeIterator, TreeWalker, type NodeFilterLike } from '../dom/traversal.js';
import { PagePerformance } from '../runtime/page-performance.js';
import { HTML_CLASSES, defineLazy } from '../runtime/realm.js';
import { installDomMembers } from '../dom/members.js';
import { parseHTML } from '../dom/parser.js';
import { CustomElementRegistry } from '../dom/custom-elements.js';
import type { MemoraPage } from '../engine/page.js';
import { documentBox, contentSize, viewportOf } from '../dom/layout.js';
import { domVersion } from '../dom/node.js';

// Browser surface that CDP automation clients (Playwright's injected script in particular)
// expect from a page, layered on top of Memora's DOM without touching the engine:
//  - additive DOM members (focus tracking, form control properties, computed style, ...)
//  - per-sandbox globals (Event classes, Node/Element for instanceof, rAF, viewport, ...)
//  - a synthetic layout so protocol hit-testing (content quads -> elementsFromPoint -> input
//    events) resolves back to the element the client targeted.

export const VIEWPORT = { width: 1280, height: 720 };

export interface Rect { x: number; y: number; width: number; height: number }

// ---------------------------------------------------------------------------------------------
// Synthetic layout: every element a client asks geometry for gets its own cell in a grid that
// fits the viewport, so a point maps back to exactly one element.
// ---------------------------------------------------------------------------------------------
const CELL_W = 80;
const CELL_H = 24;
const COLS = Math.floor(VIEWPORT.width / CELL_W);
const ROWS = Math.floor(VIEWPORT.height / CELL_H);
const SLOTS = COLS * ROWS;

export class LayoutModel {
  private rects: Map<MemoraElement, number> = new Map();
  private slots: Array<MemoraElement | undefined> = new Array(SLOTS);
  private next = 0;

  public rectFor(el: MemoraElement): Rect {
    let slot = this.rects.get(el);
    if (slot === undefined) {
      slot = this.next++ % SLOTS;
      const evicted = this.slots[slot];
      if (evicted) this.rects.delete(evicted);
      this.slots[slot] = el;
      this.rects.set(el, slot);
    }
    const col = slot % COLS;
    const row = Math.floor(slot / COLS);
    return { x: col * CELL_W + 2, y: row * CELL_H + 2, width: CELL_W - 4, height: CELL_H - 4 };
  }

  public elementAt(x: number, y: number): MemoraElement | null {
    if (x < 0 || y < 0 || x >= COLS * CELL_W || y >= ROWS * CELL_H) return null;
    const slot = Math.floor(y / CELL_H) * COLS + Math.floor(x / CELL_W);
    const el = this.slots[slot];
    return el && el.isConnected ? el : null;
  }
}

const layouts: WeakMap<MemoraDocument, LayoutModel> = new WeakMap();

export function layoutFor(doc: MemoraDocument): LayoutModel {
  let l = layouts.get(doc);
  if (!l) {
    l = new LayoutModel();
    layouts.set(doc, l);
  }
  return l;
}

export function quadFor(r: Rect): number[] {
  return [r.x, r.y, r.x + r.width, r.y, r.x + r.width, r.y + r.height, r.x, r.y + r.height];
}

// Deepest element at a point followed by its ancestors, like document.elementsFromPoint()
export function elementsFromPoint(doc: MemoraDocument, x: number, y: number): MemoraElement[] {
  const hit = layoutFor(doc).elementAt(x, y) || doc.body || doc.documentElement;
  const out: MemoraElement[] = [];
  for (let cur: MemoraElement | null = hit; cur && cur.nodeType === 1; cur = cur.parentNode) out.push(cur);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Computed style (heuristic: inline style + hidden attribute + UA defaults)
// ---------------------------------------------------------------------------------------------
const HIDDEN_TAGS = new Set(['head', 'script', 'style', 'title', 'meta', 'link', 'template', 'noscript', 'base', 'datalist', 'param']);
const INLINE_TAGS = new Set(['a', 'span', 'b', 'i', 'em', 'strong', 'small', 'code', 'label', 'abbr', 'cite', 'q', 'sub', 'sup', 'u', 's', 'mark', 'time', 'kbd', 'var', 'img', 'br']);
const INLINE_BLOCK_TAGS = new Set(['input', 'button', 'select', 'textarea']);

export function parseInlineStyle(css: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!css) return out;
  for (const decl of css.split(';')) {
    const i = decl.indexOf(':');
    if (i <= 0) continue;
    const name = decl.slice(0, i).trim().toLowerCase();
    const value = decl.slice(i + 1).replace(/!important/i, '').trim();
    if (name) out[name] = value;
  }
  return out;
}

function serializeInlineStyle(decls: Record<string, string>): string {
  return Object.entries(decls).map(([k, v]) => `${k}: ${v};`).join(' ');
}

const camelToKebab = (s: string) => s.startsWith('--') ? s : s.replace(/[A-Z]/g, m => '-' + m.toLowerCase());

function defaultDisplay(el: MemoraElement): string {
  const tag = el.localName;
  if (HIDDEN_TAGS.has(tag)) return 'none';
  if (tag === 'input' && (getAttr(el, 'type') || '').toLowerCase() === 'hidden') return 'none';
  if (INLINE_TAGS.has(tag)) return 'inline';
  if (INLINE_BLOCK_TAGS.has(tag)) return 'inline-block';
  if (tag === 'li') return 'list-item';
  if (tag === 'table') return 'table';
  if (tag === 'tr') return 'table-row';
  if (tag === 'td' || tag === 'th') return 'table-cell';
  return 'block';
}

export function computedStyle(el: MemoraElement): Record<string, any> {
  const inline = parseInlineStyle(getAttr(el, 'style'));
  let display = inline['display'] || (hasAttr(el, 'hidden') ? 'none' : defaultDisplay(el));
  let visibility = inline['visibility'] || '';
  if (!visibility) {
    visibility = 'visible';
    for (let p = el.parentNode; p && p.nodeType === 1; p = p.parentNode) {
      const v = parseInlineStyle(getAttr(p, 'style'))['visibility'];
      if (v) { visibility = v; break; }
    }
  }
  if (display === 'contents' && !el.parentNode) display = 'block';
  const style: Record<string, any> = {
    display,
    visibility,
    opacity: inline['opacity'] || '1',
    cursor: inline['cursor'] || (el.localName === 'a' && hasAttr(el, 'href') ? 'pointer' : 'auto'),
    pointerEvents: inline['pointer-events'] || 'auto',
    position: inline['position'] || 'static',
    transform: inline['transform'] || 'none',
    overflow: inline['overflow'] || 'visible',
    overflowX: inline['overflow-x'] || inline['overflow'] || 'visible',
    overflowY: inline['overflow-y'] || inline['overflow'] || 'visible',
    borderLeftWidth: '0px',
    borderTopWidth: '0px',
    direction: 'ltr',
    fontSize: '16px',
    content: 'normal',
    zIndex: 'auto',
  };
  for (const [k, v] of Object.entries(inline)) {
    const camel = k.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    if (!(camel in style)) style[camel] = v;
  }
  style.getPropertyValue = (name: string) => {
    const camel = String(name).replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
    return style[camel] ?? inline[String(name)] ?? '';
  };
  return style;
}

function isRendered(el: MemoraElement): boolean {
  for (let cur: MemoraElement | null = el; cur && cur.nodeType === 1; cur = cur.parentNode) {
    if (computedStyle(cur).display === 'none') return false;
  }
  return true;
}

export function isElementRendered(el: MemoraElement): boolean {
  return el.isConnected && isRendered(el);
}

// The page a document is loaded in (form submission from script needs the page's navigation)
const pageOfDocument: WeakMap<MemoraDocument, MemoraPage> = new WeakMap();

// <iframe> element -> the page its document is loaded in (native frames, see MemoraPage.loadFrames)
const framePages: WeakMap<MemoraElement, MemoraPage> = new WeakMap();
export function registerFramePage(el: MemoraElement, page: MemoraPage): void {
  framePages.set(el, page);
}
const sameOrigin = (a: string, b: string) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };

// HTMLCollection-like array with named access (collection.name / namedItem / item)
function namedCollection(items: MemoraElement[]): MemoraElement[] {
  const out: any = [...items];
  const byName = (n: string) => items.find((e) => getAttr(e, 'id') === n) ?? items.find((e) => getAttr(e, 'name') === n) ?? null;
  Object.defineProperty(out, 'item', { value: (i: number) => items[i] ?? null });
  Object.defineProperty(out, 'namedItem', { value: (n: string) => byName(String(n)) });
  for (const e of items) {
    for (const key of [getAttr(e, 'name'), getAttr(e, 'id')]) {
      if (key && !/^\d+$/.test(key) && !(key in out)) Object.defineProperty(out, key, { value: e, enumerable: false });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Additive prototype members (only defined when Memora's DOM does not provide them already)
// ---------------------------------------------------------------------------------------------
let prototypesPatched = false;

function define(proto: any, name: string, desc: PropertyDescriptor): void {
  if (Object.prototype.hasOwnProperty.call(proto, name) || name in proto) return;
  Object.defineProperty(proto, name, { configurable: true, enumerable: false, ...desc });
}

const FOCUSABLE = new Set(['input', 'textarea', 'select', 'button', 'a', 'iframe', 'summary']);

export function isFocusable(el: MemoraElement): boolean {
  if (hasAttr(el, 'tabindex') || hasAttr(el, 'contenteditable')) return true;
  if (el.localName === 'a') return hasAttr(el, 'href');
  return FOCUSABLE.has(el.localName) && !hasAttr(el, 'disabled');
}

function textValue(el: MemoraElement): string {
  if (el.localName === 'textarea' && !hasAttr(el, 'value')) return el.textContent;
  return el.value;
}

export function setTextValue(el: MemoraElement, value: string): void {
  if (el.localName === 'textarea') {
    el.textContent = value;
    setAttr(el, 'value', value);
    return;
  }
  el.value = value;
}

export function installPrototypeCompat(): void {
  if (prototypesPatched) return;
  prototypesPatched = true;
  const nodeProto = MemoraNode.prototype as any;
  const elProto = MemoraElement.prototype as any;
  const docProto = MemoraDocument.prototype as any;
  const textProto = MemoraTextNode.prototype as any;
  installDomMembers(define);

  define(nodeProto, 'compareDocumentPosition', {
    value(this: MemoraNode, other: MemoraNode): number {
      if (this === other) return 0;
      const chain = (n: MemoraNode) => { const c: MemoraNode[] = []; for (let x: MemoraNode | null = n; x; x = x.parentNode) c.unshift(x); return c; };
      const a = chain(this);
      const b = chain(other);
      if (a[0] !== b[0]) return 1 | 32 | 2; // DISCONNECTED | IMPLEMENTATION_SPECIFIC | PRECEDING
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      if (i === a.length) return 16 | 4; // other is contained by this, follows
      if (i === b.length) return 8 | 2; // other contains this, precedes
      const parent = a[i - 1];
      return parent._kids.indexOf(b[i]) > parent._kids.indexOf(a[i]) ? 4 : 2;
    },
  });
  define(nodeProto, 'isSameNode', { value(this: MemoraNode, o: MemoraNode) { return this === o; } });
  define(nodeProto, 'cloneNode', {
    value(this: MemoraNode, deep?: boolean): MemoraNode {
      if (this instanceof MemoraTextNode) return make(this, MemoraTextNode, this.data);
      if (this instanceof MemoraCommentNode) return make(this, MemoraCommentNode, this.data);
      if (this instanceof MemoraElement) {
        const copy = this instanceof MemoraFragment ? make(this, MemoraFragment) : make(this, MemoraElement, this.localName);
        copy._creatorDocument = this.ownerDocument ?? undefined;
        for (const [k, v] of this.attributeMap) copy.attributeMap.set(k, v);
        if (deep) for (const c of this._kids) insertNode(copy, (c as any).cloneNode(true));
        if (deep && this.localName === 'template') insertNode(copy.content, this.content.cloneNode(true));
        return copy;
      }
      return this;
    },
  });
  define(textProto, 'nodeValue', { get(this: MemoraTextNode) { return this.data; }, set(this: MemoraTextNode, v: string) { this.data = String(v); } });

  // ---- focus tracking
  const originalFocus = elProto.focus;
  if (!elProto.__memoraFocusTracked) {
    Object.defineProperty(elProto, '__memoraFocusTracked', { value: true });
    elProto.focus = function (this: MemoraElement, ...args: any[]) {
      const doc = this.ownerDocument as any;
      if (doc) {
        if (doc.__memoraActive === this) return;
        const prev: MemoraElement | undefined = doc.__memoraActive;
        doc.__memoraActive = this;
        // Browser order: blur, focusout (old element), focus, focusin (new element)
        if (prev && prev !== this && prev.isConnected) {
          prev.dispatchEvent({ type: 'blur', target: prev, bubbles: false, relatedTarget: this });
          prev.dispatchEvent({ type: 'focusout', target: prev, bubbles: true, relatedTarget: this });
        }
      }
      const out = originalFocus.apply(this, args);
      this.dispatchEvent({ type: 'focusin', target: this, bubbles: true });
      return out;
    };
    const originalDispatch = elProto.dispatchEvent;
    elProto.dispatchEvent = function (this: MemoraElement, event: any) {
      if (event && typeof event === 'object' && event.target == null) {
        try { event.target = this; } catch { /* read-only target */ }
      }
      return originalDispatch.call(this, event);
    };
  }
  define(elProto, 'blur', {
    value(this: MemoraElement) {
      const doc = this.ownerDocument as any;
      if (doc && doc.__memoraActive === this) {
        doc.__memoraActive = undefined;
        this.dispatchEvent({ type: 'blur', target: this, bubbles: false });
        this.dispatchEvent({ type: 'focusout', target: this, bubbles: true });
      }
    },
  });

  // ---- form control properties
  define(elProto, 'type', {
    get(this: MemoraElement) {
      const t = (getAttr(this, 'type') || '').toLowerCase();
      if (this.localName === 'input') return t || 'text';
      if (this.localName === 'button') return t === 'reset' || t === 'button' ? t : 'submit';
      if (this.localName === 'select') return hasAttr(this, 'multiple') ? 'select-multiple' : 'select-one';
      if (this.localName === 'textarea') return 'textarea';
      return t || undefined;
    },
    set(this: MemoraElement, v: string) { setAttr(this, 'type', v); },
  });
  const boolAttr = (name: string, attr = name) => define(elProto, name, {
    get(this: MemoraElement) { return hasAttr(this, attr); },
    set(this: MemoraElement, v: any) { if (v) setAttr(this, attr, ''); else removeAttr(this, attr); },
  });
  boolAttr('checked');
  boolAttr('disabled');
  boolAttr('selected');
  boolAttr('readOnly', 'readonly');
  boolAttr('required');
  boolAttr('multiple');
  boolAttr('hidden');
  boolAttr('indeterminate', 'data-memora-indeterminate');
  const strAttr = (name: string, attr = name) => define(elProto, name, {
    get(this: MemoraElement) { return getAttr(this, attr) ?? ''; },
    set(this: MemoraElement, v: any) { setAttr(this, attr, String(v)); },
  });
  strAttr('name');
  strAttr('placeholder');
  strAttr('title');
  strAttr('lang');
  strAttr('htmlFor', 'for');
  define(elProto, 'tabIndex', {
    get(this: MemoraElement) { const t = getAttr(this, 'tabindex'); return t !== null ? Number(t) : (isFocusable(this) ? 0 : -1); },
    set(this: MemoraElement, v: any) { setAttr(this, 'tabindex', String(v)); },
  });
  define(elProto, 'isContentEditable', {
    get(this: MemoraElement) {
      for (let cur: MemoraElement | null = this; cur && cur.nodeType === 1; cur = cur.parentNode) {
        const v = getAttr(cur, 'contenteditable');
        if (v !== null) return v.toLowerCase() !== 'false';
      }
      return false;
    },
  });
  define(elProto, 'form', {
    get(this: MemoraElement) {
      for (let cur = this.parentNode; cur && cur.nodeType === 1; cur = cur.parentNode) if (cur.localName === 'form') return cur;
      return null;
    },
  });
  // HTMLFormElement.submit() / requestSubmit() and form.elements; the page runs the submission
  const isSubmitter = (el: MemoraElement) => {
    const t = (getAttr(el, 'type') || '').toLowerCase();
    return (el.localName === 'button' && (t === '' || t === 'submit')) || (el.localName === 'input' && (t === 'submit' || t === 'image'));
  };
  define(elProto, 'submit', {
    value(this: MemoraElement) {
      if (this.localName !== 'form') return;
      pageOfDocument.get(this.ownerDocument as MemoraDocument)?.requestFormSubmit(this, null, false);
    },
  });
  define(elProto, 'requestSubmit', {
    value(this: MemoraElement, submitter?: MemoraElement | null) {
      if (this.localName !== 'form') return;
      if (submitter != null) {
        const page = pageOfDocument.get(this.ownerDocument as MemoraDocument);
        if (!isSubmitter(submitter)) throw new TypeError("Failed to execute 'requestSubmit' on 'HTMLFormElement': The specified element is not a submit button.");
        if (page && page.formOwner(submitter) !== this) throw new DOMException("Failed to execute 'requestSubmit' on 'HTMLFormElement': The specified element is not owned by this form element.", 'NotFoundError');
      }
      pageOfDocument.get(this.ownerDocument as MemoraDocument)?.requestFormSubmit(this, submitter ?? null, true);
    },
  });
  define(elProto, 'elements', {
    get(this: MemoraElement) {
      if (this.localName !== 'form' && this.localName !== 'fieldset') return undefined;
      const doc = this.ownerDocument;
      const form = this;
      const page = doc ? pageOfDocument.get(doc) : undefined;
      const controls = this.localName === 'fieldset'
        ? this.querySelectorAll('button, fieldset, input, object, output, select, textarea')
        : (doc ?? this).querySelectorAll('button, fieldset, input, object, output, select, textarea')
          .filter((c) => (page ? page.formOwner(c) === form : c.closest('form') === form));
      return namedCollection(controls);
    },
  });
  // Same-origin frames are scriptable from the parent, as in browsers; cross-origin ones are not
  define(elProto, 'contentDocument', {
    get(this: MemoraElement) {
      const child = framePages.get(this);
      const parent = this.ownerDocument ? pageOfDocument.get(this.ownerDocument) : undefined;
      if (!child || !parent || !(sameOrigin(child.url, parent.url) || /^about:/.test(child.url))) return null;
      return child.document;
    },
  });
  define(elProto, 'contentWindow', {
    get(this: MemoraElement) {
      const child = framePages.get(this);
      const parent = this.ownerDocument ? pageOfDocument.get(this.ownerDocument) : undefined;
      if (!child || !parent || !(sameOrigin(child.url, parent.url) || /^about:/.test(child.url))) return null;
      return child.sandbox.evaluateRaw('globalThis');
    },
  });
  define(elProto, 'labels', {
    get(this: MemoraElement) {
      const doc = this.ownerDocument;
      const out: MemoraElement[] = [];
      const id = getAttr(this, 'id');
      if (doc && id) for (const l of doc.querySelectorAll('label')) if (getAttr(l, 'for') === id) out.push(l);
      for (let cur = this.parentNode; cur && cur.nodeType === 1; cur = cur.parentNode) if (cur.localName === 'label' && !out.includes(cur)) out.push(cur);
      return out;
    },
  });
  define(elProto, 'control', {
    get(this: MemoraElement) {
      if (this.localName !== 'label') return undefined;
      const f = getAttr(this, 'for');
      const doc = this.ownerDocument;
      if (f && doc) return doc.querySelector(`[id="${f.replace(/"/g, '\\"')}"]`);
      return this.querySelector('input, select, textarea, button');
    },
  });
  define(elProto, 'options', {
    get(this: MemoraElement) { return this.localName === 'select' || this.localName === 'datalist' ? this.querySelectorAll('option') : undefined; },
  });
  define(elProto, 'selectedOptions', {
    get(this: MemoraElement) {
      if (this.localName !== 'select') return undefined;
      const opts = this.querySelectorAll('option');
      const sel = opts.filter(o => hasAttr(o, 'selected'));
      return sel.length || hasAttr(this, 'multiple') ? sel : opts.slice(0, 1);
    },
  });
  define(elProto, 'selectedIndex', {
    get(this: MemoraElement) {
      if (this.localName !== 'select') return undefined;
      const opts = this.querySelectorAll('option');
      const i = opts.findIndex(o => hasAttr(o, 'selected'));
      return i >= 0 ? i : (opts.length && !hasAttr(this, 'multiple') ? 0 : -1);
    },
  });
  define(elProto, 'href', {
    get(this: MemoraElement) {
      const h = getAttr(this, 'href');
      if (h === null) return '';
      try { return new URL(h, (this.ownerDocument as any)?.__memoraUrl || undefined).toString(); } catch { return h; }
    },
    set(this: MemoraElement, v: string) { setAttr(this, 'href', v); },
  });
  define(elProto, 'select', {
    value(this: MemoraElement) { (this as any).__selStart = 0; (this as any).__selEnd = textValue(this).length; },
  });
  define(elProto, 'setSelectionRange', {
    value(this: MemoraElement, start: number, end: number) {
      const len = textValue(this).length;
      (this as any).__selStart = Math.max(0, Math.min(start, len));
      (this as any).__selEnd = Math.max((this as any).__selStart, Math.min(end, len));
    },
  });
  define(elProto, 'selectionStart', {
    get(this: MemoraElement) { return (this as any).__selStart ?? textValue(this).length; },
    set(this: MemoraElement, v: number) { (this as any).__selStart = v; },
  });
  define(elProto, 'selectionEnd', {
    get(this: MemoraElement) { return (this as any).__selEnd ?? textValue(this).length; },
    set(this: MemoraElement, v: number) { (this as any).__selEnd = v; },
  });

  // ---- style / geometry
  define(elProto, 'style', {
    get(this: MemoraElement) {
      const el = this;
      const read = () => parseInlineStyle(getAttr(el, 'style'));
      const write = (d: Record<string, string>) => {
        const s = serializeInlineStyle(d);
        if (s) setAttr(el, 'style', s); else removeAttr(el, 'style');
      };
      const api: Record<string, any> = {
        getPropertyValue: (n: string) => read()[String(n).toLowerCase()] ?? '',
        setProperty: (n: string, v: string) => { const d = read(); if (v === null || v === '') delete d[n]; else d[n] = String(v); write(d); },
        removeProperty: (n: string) => { const d = read(); const old = d[n] ?? ''; delete d[n]; write(d); return old; },
      };
      return new Proxy(api, {
        get(target, prop) {
          if (typeof prop !== 'string') return undefined;
          if (prop in target) return target[prop];
          if (prop === 'cssText') return getAttr(el, 'style') || '';
          if (prop === 'length') return Object.keys(read()).length;
          return read()[camelToKebab(prop)] ?? '';
        },
        set(_target, prop, value) {
          if (typeof prop !== 'string') return true;
          if (prop === 'cssText') { setAttr(el, 'style', String(value)); return true; }
          const d = read();
          const k = camelToKebab(prop);
          if (value === null || value === undefined || value === '') delete d[k]; else d[k] = String(value);
          write(d);
          return true;
        },
      });
    },
  });
  // Node.baseURI: the document URL, or its first <base href> resolved against it (documents and elements)
  define(elProto, 'baseURI', {
    get(this: MemoraElement) {
      const doc = this instanceof MemoraDocument ? this : this.ownerDocument;
      if (!doc) return 'about:blank';
      const loc = doc.URL;
      const base = doc.querySelector('base[href]')?.getAttribute('href');
      if (!base) return loc;
      try { return new URL(base, loc).href; } catch { return loc; }
    },
  });
  define(elProto, 'httpEquiv', { get(this: MemoraElement) { return getAttr(this, 'http-equiv') ?? ''; } });
  define(elProto, 'currentSrc', {
    get(this: MemoraElement) {
      const src = getAttr(this, 'src');
      if (!src) return '';
      try { return new URL(src, (this.ownerDocument as any)?.baseURI).href; } catch { return src; }
    },
  });
  define(elProto, 'checkVisibility', { value(this: MemoraElement) { return isElementRendered(this); } });
  define(elProto, 'getClientRects', {
    value(this: MemoraElement) { return isElementRendered(this) ? [this.getBoundingClientRect()] : []; },
  });
  // Scrolls the window so the element is in view (block: start by default, center / end / nearest)
  const scrollIntoView = function (this: MemoraElement, arg?: any) {
    const doc: any = this.ownerDocument;
    const win = doc?.defaultView;
    if (!win || typeof win.scrollTo !== 'function' || !this.isConnected) return;
    const box = documentBox(this);
    const vh = viewportOf(doc).height;
    const block = arg === false ? 'end' : (arg && typeof arg === 'object' && arg.block) || 'start';
    const sy = Number(win.scrollY) || 0;
    let y = box.y;
    if (block === 'center') y = box.y - (vh - box.height) / 2;
    else if (block === 'end') y = box.y + box.height - vh;
    else if (block === 'nearest') y = box.y < sy ? box.y : box.y + box.height > sy + vh ? box.y + box.height - vh : sy;
    win.scrollTo(Number(win.scrollX) || 0, Math.max(0, y));
  };
  define(elProto, 'scrollIntoView', { value: scrollIntoView });
  define(elProto, 'scrollIntoViewIfNeeded', {
    value(this: MemoraElement) {
      const r = this.getBoundingClientRect();
      const vh = viewportOf(this.ownerDocument).height;
      if (r.y < 0 || r.y + r.height > vh) scrollIntoView.call(this, { block: 'center' });
    },
  });
  // Element scroll offsets: no layout, so only the lower bound (0) applies; a change fires "scroll"
  const setScroll = (el: any, left: number, top: number) => {
    const l = Math.max(0, Number.isFinite(left) ? left : el.__scrollLeft || 0);
    const t = Math.max(0, Number.isFinite(top) ? top : el.__scrollTop || 0);
    if (l === (el.__scrollLeft || 0) && t === (el.__scrollTop || 0)) return;
    el.__scrollLeft = l;
    el.__scrollTop = t;
    el.dispatchEvent({ type: 'scroll', target: el, bubbles: false });
  };
  define(elProto, 'scrollTop', { get(this: any) { return this.__scrollTop || 0; }, set(this: any, v: any) { setScroll(this, this.__scrollLeft || 0, Number(v)); } });
  define(elProto, 'scrollLeft', { get(this: any) { return this.__scrollLeft || 0; }, set(this: any, v: any) { setScroll(this, Number(v), this.__scrollTop || 0); } });
  const scrollArgs = (el: any, a: any, b: any, rel: boolean): [number, number] => {
    const [x, y] = a !== null && typeof a === 'object'
      ? [Number(a.left ?? (rel ? 0 : el.__scrollLeft || 0)), Number(a.top ?? (rel ? 0 : el.__scrollTop || 0))]
      : [Number(a) || 0, Number(b) || 0];
    return rel ? [(el.__scrollLeft || 0) + x, (el.__scrollTop || 0) + y] : [x, y];
  };
  define(elProto, 'scrollTo', { value(this: any, a: any, b: any) { setScroll(this, ...scrollArgs(this, a, b, false)); } });
  define(elProto, 'scroll', { value(this: any, a: any, b: any) { setScroll(this, ...scrollArgs(this, a, b, false)); } });
  define(elProto, 'scrollBy', { value(this: any, a: any, b: any) { setScroll(this, ...scrollArgs(this, a, b, true)); } });
  // Geometry from the estimated layout (dom/layout.ts). The root element's client box is the viewport.
  const isRoot = (el: MemoraElement) => !!el.ownerDocument && el.ownerDocument.documentElement === el;
  const sized = (el: MemoraElement, dim: 'width' | 'height') => (isElementRendered(el) ? Math.round(documentBox(el)[dim]) : 0);
  define(elProto, 'clientWidth', { get(this: MemoraElement) { return isRoot(this) ? viewportOf(this.ownerDocument).width : sized(this, 'width'); } });
  define(elProto, 'clientHeight', { get(this: MemoraElement) { return isRoot(this) ? viewportOf(this.ownerDocument).height : sized(this, 'height'); } });
  define(elProto, 'offsetWidth', { get(this: MemoraElement) { return sized(this, 'width'); } });
  define(elProto, 'offsetHeight', { get(this: MemoraElement) { return sized(this, 'height'); } });
  define(elProto, 'scrollWidth', {
    get(this: MemoraElement) { return Math.max((this as any).clientWidth, isElementRendered(this) ? Math.round(contentSize(this).width) : 0); },
  });
  define(elProto, 'scrollHeight', {
    get(this: MemoraElement) { return Math.max((this as any).clientHeight, isElementRendered(this) ? Math.round(contentSize(this).height) : 0); },
  });
  // offsetParent is approximated by <body> (no positioned-ancestor tracking): offsets are document coordinates
  define(elProto, 'offsetTop', { get(this: MemoraElement) { return isElementRendered(this) ? Math.round(documentBox(this).y) : 0; } });
  define(elProto, 'offsetLeft', { get(this: MemoraElement) { return isElementRendered(this) ? Math.round(documentBox(this).x) : 0; } });
  define(elProto, 'offsetParent', {
    get(this: MemoraElement) {
      const doc = this.ownerDocument;
      if (!doc || isRoot(this) || this === doc.body || !isElementRendered(this)) return null;
      return doc.body;
    },
  });
  define(elProto, 'clientTop', { get() { return 0; } });
  define(elProto, 'clientLeft', { get() { return 0; } });
  define(elProto, 'innerText', {
    get(this: MemoraElement) { return isElementRendered(this) ? this.textContent : ''; },
    set(this: MemoraElement, v: string) { this.textContent = v; },
  });
  define(elProto, 'dataset', {
    get(this: MemoraElement) {
      const el = this;
      const key = (p: string) => 'data-' + camelToKebab(p);
      return new Proxy({}, {
        get: (_t, p) => typeof p === 'string' ? getAttr(el, key(p)) ?? undefined : undefined,
        set: (_t, p, v) => { if (typeof p === 'string') setAttr(el, key(p), String(v)); return true; },
        has: (_t, p) => typeof p === 'string' && hasAttr(el, key(p)),
      });
    },
  });
  define(elProto, 'append', { value(this: MemoraElement, ...nodes: any[]) { for (const n of nodes) insertNode(this, typeof n === 'string' ? make(this, MemoraTextNode, n) : n); } });
  define(elProto, 'remove', { value(this: MemoraElement) { removeNode(this.parentNode, this); } });
  define(elProto, 'getAttributeNS', { value(this: MemoraElement, _ns: string, n: string) { return getAttr(this, n); } });
  define(elProto, 'toggleAttribute', {
    value(this: MemoraElement, n: string, force?: boolean) {
      const on = force === undefined ? !hasAttr(this, n) : force;
      if (on) setAttr(this, n, ''); else removeAttr(this, n);
      return on;
    },
  });

  // ---- document
  define(docProto, 'activeElement', {
    get(this: MemoraDocument) {
      const a = (this as any).__memoraActive as MemoraElement | undefined;
      return a && a.isConnected && a.ownerDocument === this ? a : this.body;
    },
  });
  define(docProto, 'hasFocus', { value() { return true; } });
  define(docProto, 'forms', { get(this: MemoraDocument) { return namedCollection(this.querySelectorAll('form')); } });
  define(docProto, 'scrollingElement', { get(this: MemoraDocument) { return this.documentElement; } });
  // The parser drops the DOCTYPE token; HTML documents are served in standards mode almost always
  define(docProto, 'doctype', { get(this: MemoraDocument) { return { nodeType: 10, name: 'html', nodeName: 'html', publicId: '', systemId: '', ownerDocument: this }; } });

  define(docProto, 'visibilityState', { get() { return 'visible'; } });
  define(docProto, 'elementsFromPoint', { value(this: MemoraDocument, x: number, y: number) { return elementsFromPoint(this, x, y); } });
  define(docProto, 'elementFromPoint', { value(this: MemoraDocument, x: number, y: number) { return elementsFromPoint(this, x, y)[0] ?? null; } });
  define(docProto, 'createDocumentFragment', { value(this: MemoraDocument) { return Object.assign(make(this, MemoraFragment), { _creatorDocument: this }); } });
  const adopt = (doc: MemoraDocument, node: MemoraNode) => {
    node._creatorDocument = doc;
    for (const c of node._kids) adopt(doc, c);
    return node;
  };
  define(docProto, 'importNode', { value(this: MemoraDocument, node: any, deep?: boolean) { return adopt(this, node.cloneNode(!!deep)); } });
  define(docProto, 'adoptNode', { value(this: MemoraDocument, node: MemoraNode) { removeNode(node.parentNode, node); return adopt(this, node); } });
  define(docProto, 'createComment', {
    value(this: MemoraDocument, data: string) {
      const c = make(this, MemoraCommentNode, String(data));
      c._creatorDocument = this;
      return c;
    },
  });
  define(docProto, 'createTreeWalker', {
    value(root: MemoraNode, whatToShow: number = NODE_FILTER.SHOW_ALL, filter?: NodeFilterLike) { return make(root, TreeWalker, root, whatToShow >>> 0, filter); },
  });
  define(docProto, 'createNodeIterator', {
    value(root: MemoraNode, whatToShow: number = NODE_FILTER.SHOW_ALL, filter?: NodeFilterLike) { return make(root, NodeIterator, root, whatToShow >>> 0, filter); },
  });
  define(docProto, 'createElementNS', { value(this: MemoraDocument, _ns: string, tag: string) { return this.createElement(tag); } });
  define(docProto, 'createRange', {
    value() {
      let node: MemoraNode | null = null;
      return {
        selectNode(n: MemoraNode) { node = n; },
        selectNodeContents(n: MemoraNode) { node = n; },
        setStart() {}, setEnd() {}, collapse() {}, detach() {},
        getBoundingClientRect() {
          const text = node ? node.textContent.trim() : '';
          const parent = node && (node.nodeType === 1 ? node as MemoraElement : node.parentElement);
          const visible = !!text && !!parent && isElementRendered(parent);
          return { x: 0, y: 0, top: 0, left: 0, right: visible ? 10 : 0, bottom: visible ? 10 : 0, width: visible ? 10 : 0, height: visible ? 10 : 0 };
        },
        getClientRects() { return []; },
      };
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Per-sandbox globals
// ---------------------------------------------------------------------------------------------
const installedGlobals: WeakSet<object> = new WeakSet();

const GLOBAL_THIS = new vm.Script('globalThis');
const NEW_PROMISE = new vm.Script('(executor) => new Promise(executor)');
// Event classes and observers: created inside the page realm, compiled once
const PAGE_EVENTS = new vm.Script(`(() => {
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
      composedPath() { const p = []; for (let n = this.target; n; n = n.parentNode) p.push(n); p.push(g); return p; }
      get returnValue() { return !this.defaultPrevented; }
    }
    Event.NONE = 0; Event.CAPTURING_PHASE = 1; Event.AT_TARGET = 2; Event.BUBBLING_PHASE = 3;
    class CustomEvent extends Event { constructor(t, i = {}) { super(t, i); this.detail = i.detail === undefined ? null : i.detail; } }
    class UIEvent extends Event { constructor(t, i = {}) { super(t, i); this.detail = i.detail || 0; this.view = i.view || null; } }
    class FocusEvent extends UIEvent { constructor(t, i = {}) { super(t, i); this.relatedTarget = i.relatedTarget || null; } }
    class MouseEvent extends UIEvent {
      constructor(t, i = {}) {
        super(t, i);
        for (const k of ['screenX', 'screenY', 'clientX', 'clientY', 'button', 'buttons', 'movementX', 'movementY']) this[k] = i[k] || 0;
        for (const k of ['ctrlKey', 'shiftKey', 'altKey', 'metaKey']) this[k] = !!i[k];
        this.pageX = this.clientX; this.pageY = this.clientY; this.x = this.clientX; this.y = this.clientY;
        this.offsetX = 0; this.offsetY = 0;
        this.relatedTarget = i.relatedTarget || null;
      }
      getModifierState(k) { return !!({ Control: this.ctrlKey, Shift: this.shiftKey, Alt: this.altKey, Meta: this.metaKey })[k]; }
    }
    class PointerEvent extends MouseEvent {
      constructor(t, i = {}) { super(t, i); this.pointerId = i.pointerId || 1; this.pointerType = i.pointerType || 'mouse'; this.isPrimary = i.isPrimary !== false; this.width = i.width || 1; this.height = i.height || 1; this.pressure = i.pressure || 0; }
    }
    class WheelEvent extends MouseEvent { constructor(t, i = {}) { super(t, i); this.deltaX = i.deltaX || 0; this.deltaY = i.deltaY || 0; this.deltaZ = i.deltaZ || 0; this.deltaMode = i.deltaMode || 0; } }
    class DragEvent extends MouseEvent { constructor(t, i = {}) { super(t, i); this.dataTransfer = i.dataTransfer || null; } }
    class KeyboardEvent extends UIEvent {
      constructor(t, i = {}) {
        super(t, i);
        this.key = i.key || ''; this.code = i.code || ''; this.location = i.location || 0; this.repeat = !!i.repeat;
        this.keyCode = i.keyCode || 0; this.which = i.which || this.keyCode; this.charCode = i.charCode || 0; this.isComposing = !!i.isComposing;
        for (const k of ['ctrlKey', 'shiftKey', 'altKey', 'metaKey']) this[k] = !!i[k];
      }
      getModifierState(k) { return !!({ Control: this.ctrlKey, Shift: this.shiftKey, Alt: this.altKey, Meta: this.metaKey })[k]; }
    }
    class InputEvent extends UIEvent { constructor(t, i = {}) { super(t, i); this.data = i.data === undefined ? null : i.data; this.inputType = i.inputType || ''; this.isComposing = !!i.isComposing; } }
    class CompositionEvent extends UIEvent { constructor(t, i = {}) { super(t, i); this.data = i.data || ''; } }
    class SubmitEvent extends Event { constructor(t, i = {}) { super(t, i); this.submitter = i.submitter || null; } }
    def('Event', Event); def('CustomEvent', CustomEvent); def('UIEvent', UIEvent); def('FocusEvent', FocusEvent);
    def('MouseEvent', MouseEvent); def('PointerEvent', PointerEvent); def('WheelEvent', WheelEvent); def('DragEvent', DragEvent);
    def('KeyboardEvent', KeyboardEvent); def('InputEvent', InputEvent); def('CompositionEvent', CompositionEvent); def('SubmitEvent', SubmitEvent);
    def('EventTarget', class EventTarget {
      constructor() { this.__l = new Map(); }
      addEventListener(t, f) { if (!this.__l.has(t)) this.__l.set(t, new Set()); this.__l.get(t).add(f); }
      removeEventListener(t, f) { this.__l.get(t)?.delete(f); }
      dispatchEvent(e) { for (const f of [...(this.__l.get(e.type) || [])]) { typeof f === 'function' ? f.call(this, e) : f.handleEvent(e); } return !e.defaultPrevented; }
    });
    // IntersectionObserver against the estimated layout: an initial entry per target, then one whenever a
    // target crosses a threshold. Re-checked on window scroll and whenever the DOM changed (polled).
    const ioObservers = new Set();
    let ioTimer = null, ioVersion = -1;
    // As in a browser frame: measure for every observer first, then run the callbacks. A callback that changes the
    // DOM would otherwise force a new layout for each observer after it
    let ioScheduled = false;
    const ioCheckAll = () => {
      ioScheduled = false;
      const due = [...ioObservers].map((o) => [o, o.__collect()]);
      for (const [o, entries] of due) if (entries.length) o.__deliver(entries);
    };
    const ioSchedule = () => { if (!ioScheduled) { ioScheduled = true; setTimeout(ioCheckAll, 0); } };
    const ioWatch = () => {
      if (ioTimer !== null) return;
      ioTimer = g.setInterval(() => {
        if (!ioObservers.size) { g.clearInterval(ioTimer); ioTimer = null; return; }
        const v = typeof g.__orbisDomVersion === 'function' ? g.__orbisDomVersion() : 0;
        if (v !== ioVersion) { ioVersion = v; ioCheckAll(); }
      }, 100);
    };
    if (typeof g.addEventListener === 'function') g.addEventListener('scroll', ioCheckAll);
    const parseMargin = (m) => {
      const p = String(m || '0px').trim().split(/\\s+/).map((v) => parseFloat(v) || 0);
      const [t, r = t, b = t, l = r] = p;
      return { t, r, b, l };
    };
    def('IntersectionObserver', class IntersectionObserver {
      constructor(cb, opts = {}) {
        this.cb = cb;
        this.root = opts.root || null;
        this.rootMargin = opts.rootMargin || '0px';
        const t = opts.threshold === undefined ? [0] : [].concat(opts.threshold);
        this.thresholds = t.map(Number).sort((a, b) => a - b);
        this.targets = new Map();
      }
      observe(el) {
        if (!el || this.targets.has(el)) return;
        this.targets.set(el, null);
        ioObservers.add(this);
        ioWatch();
        ioSchedule();
      }
      unobserve(el) { this.targets.delete(el); if (!this.targets.size) ioObservers.delete(this); }
      disconnect() { this.targets.clear(); ioObservers.delete(this); }
      takeRecords() { return []; }
      __entry(el) {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
        const rect = { x: r.x, y: r.y, width: r.width, height: r.height, top: r.y, left: r.x, right: r.x + r.width, bottom: r.y + r.height };
        const m = parseMargin(this.rootMargin);
        const rr = this.root && this.root.getBoundingClientRect ? this.root.getBoundingClientRect() : { x: 0, y: 0, width: g.innerWidth, height: g.innerHeight };
        const root = { top: rr.y - m.t, left: rr.x - m.l, bottom: rr.y + rr.height + m.b, right: rr.x + rr.width + m.r };
        const top = Math.max(rect.top, root.top), bottom = Math.min(rect.bottom, root.bottom);
        const left = Math.max(rect.left, root.left), right = Math.min(rect.right, root.right);
        const visible = (typeof el.checkVisibility === 'function' ? el.checkVisibility() : true) && el.isConnected !== false;
        const touching = visible && bottom >= top && right >= left;
        const area = rect.width * rect.height;
        const inter = touching ? Math.max(0, right - left) * Math.max(0, bottom - top) : 0;
        const ratio = touching ? (area > 0 ? inter / area : 1) : 0;
        const ir = touching ? { x: left, y: top, width: right - left, height: bottom - top, top, left, right, bottom } : { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
        const rb = { x: root.left, y: root.top, width: root.right - root.left, height: root.bottom - root.top, top: root.top, left: root.left, right: root.right, bottom: root.bottom };
        return { target: el, isIntersecting: touching, intersectionRatio: ratio, boundingClientRect: rect, intersectionRect: ir, rootBounds: rb, time: g.performance ? g.performance.now() : Date.now() };
      }
      __collect() {
        const entries = [];
        for (const [el, prev] of [...this.targets]) {
          const e = this.__entry(el);
          // which threshold band the ratio is in (-1: not intersecting)
          const band = e.isIntersecting ? this.thresholds.filter((t) => e.intersectionRatio >= t).length : -1;
          if (prev === null || band !== prev) { this.targets.set(el, band); entries.push(e); }
        }
        return entries;
      }
      __deliver(entries) {
        try { this.cb(entries, this); } catch (err) { console.error(String(err && err.stack || err)); }
      }
    });
    def('ResizeObserver', class ResizeObserver { observe() {} unobserve() {} disconnect() {} });
    def('CSS', { escape: (s) => String(s).replace(/([\\0-\\x1f\\x7f]|^-?\\d)|^-$|[^\\x80-\\uFFFF\\w-]/g, (m, c) => c ? '\\\\' + m.charCodeAt(0).toString(16) + ' ' : '\\\\' + m), supports: () => false });
  })()`, { filename: 'orbis-events.js' });

export function installSandboxCompat(page: MemoraPage): void {
  installPrototypeCompat();
  const g: any = page.sandbox.runEngineScript(GLOBAL_THIS);
  const doc: any = page.document;
  pageOfDocument.set(page.document, page);
  // Document-level properties that point back at this page's realm
  if (doc.defaultView !== g) {
    for (const [k, v] of Object.entries({ defaultView: g, __memoraUrl: page.url, location: g.location })) {
      Object.defineProperty(doc, k, { value: v, configurable: true, writable: true, enumerable: false });
    }
  }
  const { realm } = page.sandbox;
  if (installedGlobals.has(g)) return;
  installedGlobals.add(g);

  const isObj = (o: any) => o !== null && typeof o === 'object';
  const tagTest = (...tags: string[]) => (o: any) => isObj(o) && o.nodeType === 1 && tags.includes(o.localName);
  // A global class of this page, built when first used: a page touches few of them. `proto`: its prototype object;
  // `make`: what `new` returns (default: illegal, as in browsers)
  const win = page.sandbox.globals;
  const builders = new Map<string, () => any>();
  const lazyClasses: Record<string, () => any> = {};
  realm.classOf = name => builders.get(name)?.() ?? g[name];
  const klass = (name: string, test: (o: any) => boolean, statics: Record<string, any> = {}, protoOf: () => object = () => Object.create(realm.objectProto), make?: (...args: any[]) => any) => {
    if (name in win) return;
    let C: any;
    const build = () => {
      if (C) return C;
      C = { [name]: function (...args: any[]) {
        if (!new.target || !make) throw new TypeError(`Failed to construct '${name}': Illegal constructor`);
        return make(...args);
      } }[name];
      const proto = protoOf();
      Object.defineProperty(C, 'prototype', { value: proto, writable: false });
      // Prototypes of the realm know their class already (see PageRealm.classOf)
      if (!Object.hasOwn(proto, 'constructor')) Object.defineProperty(proto, 'constructor', { value: C, writable: true, configurable: true, enumerable: false });
      // Page classes extending one of these (custom elements) keep the ordinary prototype check
      Object.defineProperty(C, Symbol.hasInstance, { value(this: any, o: any) { return this === C ? test(o) : Function.prototype[Symbol.hasInstance].call(this, o); } });
      Object.assign(C, statics);
      return C;
    };
    builders.set(name, build);
    lazyClasses[name] = build;
  };
  const nodeConsts = {
    ELEMENT_NODE: 1, ATTRIBUTE_NODE: 2, TEXT_NODE: 3, CDATA_SECTION_NODE: 4, PROCESSING_INSTRUCTION_NODE: 7,
    COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_TYPE_NODE: 10, DOCUMENT_FRAGMENT_NODE: 11,
    DOCUMENT_POSITION_DISCONNECTED: 1, DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4,
    DOCUMENT_POSITION_CONTAINS: 8, DOCUMENT_POSITION_CONTAINED_BY: 16, DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC: 32,
  };
  klass('Node', o => o instanceof MemoraNode, nodeConsts, () => realm.dom('node'));
  klass('Element', o => isObj(o) && o.nodeType === 1, {}, () => realm.dom('element'));
  if (!('HTMLElement' in g)) {
    const registry = new CustomElementRegistry(page.document, err => page.sandbox.reportError('Uncaught', err), page.sandbox.runEngineScript(NEW_PROMISE));
    const HTMLElement: any = function HTMLElement() {
      if (!new.target) throw new TypeError("Failed to construct 'HTMLElement': Please use the 'new' operator.");
      return registry.construct(new.target);
    };
    // Page element classes inherit the DOM members of Memora's elements
    HTMLElement.prototype = realm.htmlProto('HTMLElement');
    Object.defineProperty(HTMLElement.prototype, 'constructor', { value: HTMLElement, writable: true, configurable: true });
    Object.defineProperty(HTMLElement, Symbol.hasInstance, {
      value(this: any, o: any) { return this === HTMLElement ? isObj(o) && o.nodeType === 1 : Function.prototype[Symbol.hasInstance].call(this, o); },
    });
    g.HTMLElement = HTMLElement;
    if (!('customElements' in g)) g.customElements = realm.adopt(registry);
  }
  klass('NodeFilter', () => false, NODE_FILTER);
  klass('SVGElement', () => false);
  klass('CharacterData', o => isObj(o) && (o.nodeType === 3 || o.nodeType === 8));
  klass('Text', o => o instanceof MemoraTextNode, {}, () => realm.dom('text'), (data = '') => page.document.createTextNode(String(data)));
  klass('Comment', o => isObj(o) && o.nodeType === 8, {}, () => realm.dom('comment'), (data = '') => doc.createComment(String(data)));
  klass('HTMLDocument', o => o instanceof MemoraDocument, {}, () => realm.dom('document'));
  klass('Document', o => o instanceof MemoraDocument, {}, () => realm.dom('document'), () => doc.implementation.createHTMLDocument());
  klass('DocumentFragment', o => isObj(o) && o.nodeType === 11, {}, () => realm.dom('fragment'), () => doc.createDocumentFragment());
  klass('ShadowRoot', o => o instanceof MemoraShadowRoot, {}, () => realm.dom('shadow'));
  const isList = (o: any) => Array.isArray(o) && Object.getPrototypeOf(o) === realm.listProto;
  klass('HTMLCollection', isList, realm.listStatics, () => realm.listProto);
  klass('NodeList', isList, realm.listStatics, () => realm.listProto);
  klass('Window', o => o === g);
  for (const [name, tags] of HTML_CLASSES) klass(name, tagTest(...tags), {}, () => realm.htmlProto(name));
  klass('HTMLMediaElement', tagTest('audio', 'video'), {}, () => realm.htmlProto('HTMLMediaElement'));

  // XMLSerializer (Playwright's page.content() serializes document.doctype with it)
  if (!('XMLSerializer' in g)) {
    g.XMLSerializer = class XMLSerializer {
      serializeToString(node: any): string {
        if (!node || typeof node !== 'object') throw new TypeError("Failed to execute 'serializeToString' on 'XMLSerializer': parameter 1 is not of type 'Node'.");
        if (node.nodeType === 10) {
          const ids = node.publicId ? ` PUBLIC "${node.publicId}"${node.systemId ? ` "${node.systemId}"` : ''}` : node.systemId ? ` SYSTEM "${node.systemId}"` : '';
          return `<!DOCTYPE ${node.name}${ids}>`;
        }
        if (node instanceof MemoraDocument) return `<!DOCTYPE html>${node.innerHTML}`;
        if (node instanceof MemoraElement) return node.outerHTML;
        if (node instanceof MemoraTextNode) return String(node.data).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return '';
      }
    };
  }
  // CSSOM classes: tools patch their prototypes (Playwright's trace snapshotter). A constructed sheet keeps its rules
  // as text; computed style does not apply stylesheets (it reads inline styles and UA defaults)
  klass('StyleSheet', () => false);
  g.CSSStyleSheet ??= class CSSStyleSheet {
    public cssRules: Array<{ cssText: string }> = [];
    public disabled = false;
    insertRule(rule: string, index = 0): number {
      if (index < 0 || index > this.cssRules.length) throw new DOMException(`Failed to execute 'insertRule' on 'CSSStyleSheet': The index provided (${index}) is larger than the maximum index (${this.cssRules.length}).`, 'IndexSizeError');
      this.cssRules.splice(index, 0, { cssText: String(rule) });
      return index;
    }
    deleteRule(index: number): void {
      if (!(index in this.cssRules)) throw new DOMException("Failed to execute 'deleteRule' on 'CSSStyleSheet': The index provided is out of range.", 'IndexSizeError');
      this.cssRules.splice(index, 1);
    }
    replaceSync(css: string): void { this.cssRules = String(css).trim() ? [{ cssText: String(css) }] : []; }
    replace(css: string): Promise<CSSStyleSheet> { this.replaceSync(css); return Promise.resolve(this as any); }
  };
  klass('CSSRule', () => false);
  klass('CSSGroupingRule', () => false);
  defineLazy(win, lazyClasses);
  // Node.prototype accessors as in browsers: code that grabs the native getters
  // (Object.getOwnPropertyDescriptor(Node.prototype, 'firstChild').get.call(node)) works on Memora nodes
  const nodeProto = realm.dom('node');
  for (const prop of ['firstChild', 'lastChild', 'nextSibling', 'previousSibling', 'parentNode', 'childNodes', 'nodeName', 'nodeType', 'textContent', 'ownerDocument']) {
    if (!Object.getOwnPropertyDescriptor(nodeProto, prop)) {
      Object.defineProperty(nodeProto, prop, { get(this: any) { return this[prop]; }, configurable: true, enumerable: true });
    }
  }

  // Events are created inside the page realm so page code sees ordinary objects
  page.sandbox.runEngineScript(PAGE_EVENTS);

  // Element factories and parsing
  const create = (tag: string) => page.document.createElement(tag);
  g.DOMParser ??= class DOMParser {
    parseFromString(markup: string, type: string) {
      if (type !== 'text/html') throw new DOMException(`DOMParser: ${type} is not supported`, 'NotSupportedError');
      return parseHTML(String(markup), realm);
    }
  };
  g.Image ??= function Image(width?: number, height?: number) {
    const img = create('img');
    if (width !== undefined) setAttr(img, 'width', String(width));
    if (height !== undefined) setAttr(img, 'height', String(height));
    return img;
  };
  g.Option ??= function Option(label = '', value?: string, selected?: boolean) {
    const option = create('option');
    option.textContent = String(label);
    if (value !== undefined) setAttr(option, 'value', String(value));
    if (selected) setAttr(option, 'selected', '');
    return option;
  };

  let rafId = 0;
  // A throwing callback is a page error: it must not reach the host's event loop
  const sandbox = page.sandbox;
  const guarded = (cb: (arg: any) => void, arg: () => any) => () => {
    if (sandbox.isDisposed) return;
    try { cb(arg()); } catch (err) { sandbox.reportError('Uncaught', err); }
  };
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  const globals: Record<string, any> = {
    getComputedStyle: (el: any) => (el instanceof MemoraElement ? computedStyle(el) : computedStyle(new MemoraElement('div'))),
    requestAnimationFrame: (cb: (t: number) => void) => {
      const id = ++rafId;
      rafTimers.set(id, setTimeout(() => { rafTimers.delete(id); guarded(cb, () => performance.now())(); }, 16));
      return id;
    },
    cancelAnimationFrame: (id: number) => { clearTimeout(rafTimers.get(id)); rafTimers.delete(id); },
    requestIdleCallback: (cb: (d: any) => void) => setTimeout(guarded(cb, () => ({ didTimeout: false, timeRemaining: () => 50 })), 1),
    cancelIdleCallback: (id: any) => clearTimeout(id),
    structuredClone: (v: any, options?: any) => realm.adoptDeep(structuredClone(v, options)),
    atob: (s: string) => Buffer.from(String(s), 'base64').toString('latin1'),
    btoa: (s: string) => Buffer.from(String(s), 'latin1').toString('base64'),
    reportError: (err: unknown) => page.sandbox.reportError('Uncaught', err),
    name: '',
    innerWidth: VIEWPORT.width,
    innerHeight: VIEWPORT.height,
    outerWidth: VIEWPORT.width,
    outerHeight: VIEWPORT.height,
    devicePixelRatio: 1,
    scrollX: 0,
    scrollY: 0,
    pageXOffset: 0,
    pageYOffset: 0,
    scrollTo: () => {},
    scrollBy: () => {},
    scroll: () => {},
    focus: () => {},
    blur: () => {},
    matchMedia: (q: string) => ({ matches: false, media: q, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
    getSelection: () => ({ rangeCount: 0, removeAllRanges() {}, addRange() {}, collapse() {}, toString: () => '' }),
    visualViewport: { width: VIEWPORT.width, height: VIEWPORT.height, scale: 1, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0 },
    frames: g,
    frameElement: null,
    opener: null,
    closed: false,
    origin: (() => { try { return new URL(page.url).origin; } catch { return 'null'; } })(),
    isSecureContext: true,
  };
  const lazy: Record<string, () => any> = {};
  for (const Host of [TextEncoder, TextDecoder, DOMException, ReadableStream, WritableStream, TransformStream, TextDecoderStream, TextEncoderStream]) {
    if (!(Host.name in g)) lazy[Host.name] = () => realm.expose(Host as any);
  }
  lazy.DOMTokenList = () => realm.expose(MemoraTokenList);
  let perf: ReturnType<typeof realm.facade> | undefined;
  const performanceFacade = () => (perf ??= realm.facade('Performance', new PagePerformance()));
  lazy.performance = () => performanceFacade().objects[0];
  lazy.Performance = () => performanceFacade().Class;
  defineLazy(win, lazy);
  Object.setPrototypeOf(globals.visualViewport, realm.objectProto);
  for (const [k, v] of Object.entries(globals)) {
    if (!(k in win)) win[k] = v;
  }
  // DOM change counter for the page-realm IntersectionObserver (hidden from enumeration)
  if (!('__orbisDomVersion' in g)) Object.defineProperty(g, '__orbisDomVersion', { value: () => domVersion(), enumerable: false, configurable: true });
}
