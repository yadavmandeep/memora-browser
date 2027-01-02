import { innerTextOf, setInnerText, setOuterText } from '../dom/inner-text.js';
import { installCommonGlobals } from '../runtime/common-globals.js';
import { adoptTree, attachShadowTo, documentOf, elementReactions, MemoraNode, MemoraElement, MemoraDocument, MemoraAttr, MemoraCDataSection, MemoraDocumentType, MemoraProcessingInstruction, MemoraTextNode, MemoraCommentNode, MemoraFragment, MemoraShadowRoot, MemoraTokenList, MemoraAnimatedString, REALM, makeElement, chosenOptions, choose, focusedElement, dropState, forgetChoice, selectOf, getAttr, hears, setTypeHook, isText, setDirtyHooks, MemoraNamedNodeMap, hasAttr, insertNode, isForeign, make, removeAttr, removeNode, setAttr, writeValue } from '../dom/node.js';
import { NODE_FILTER, NodeIterator, TreeWalker, type NodeFilterLike } from '../dom/traversal.js';
import { HTML_CLASSES, defineLazy, type PageRealm } from '../runtime/realm.js';
import { formOf } from '../dom/form-owner.js';
import { installDomMembers } from '../dom/members.js';
import { integer } from '../dom/reflection.js';
import { parseHTML } from '../dom/parser.js';
import { parseHTMLUnsafe } from '../dom/shadow-markup.js';
import { parseXMLOrError, serializeXML } from '../dom/xml.js';
import { SVG_NS } from '../dom/names.js';
import { SVG_PARENTS, isSvgClass } from '../dom/svg-classes.js';
import { CustomStates, MemoraInternals } from '../dom/element-internals.js';
import { isFace, providers } from '../dom/faces.js';
import { MemoraImplementation, elementsWhere } from '../dom/document-api.js';
import { MemoraRange, MemoraSelection, MemoraStaticRange, selectionOf, setRangeGeometry } from '../dom/range.js';
import { CustomElementRegistry, documentRegistry, registryBehind, registryOf, type Registry } from '../dom/custom-elements.js';
import type { MemoraPage } from '../engine/page.js';
import { documentBox, contentSize, viewportOf } from '../dom/layout.js';
import { baseHref, domVersion } from '../dom/node.js';
import { declaredDisplay, isDisplayNone, sheetOf, visibilityOf } from '../dom/style.js';
import { CSSOM_CLASSES, computedDeclaration, cssFunctions, inlineStyleOf, sheetFor, sheetListOf } from '../dom/cssom.js';
import { flatKids, flatParent } from '../dom/flat-tree.js';
import { computedStyleOf } from '../dom/computed.js';
import { isVisibleFrom, retarget } from '../dom/event-path.js';
import { MEDIA_CONSTANTS, installDetails, isDetailsSummary, setFocusProvider } from '../dom/html-members.js';
import { topModal } from '../dom/modals.js';
import { CAPTURE } from '../dom/pointer-capture.js';
import { PageXPathEvaluator, PageXPathExpression, PageXPathResult } from '../dom/xpath-api.js';
import { setFormDataEvent } from '../dom/form-data.js';
import { MemoraValidityState, inputTypeChanged, markTyped } from '../dom/form-controls.js';
import { activate, clickOn, copyState, hasScripts, initialOf, isDisabledControl, isEngineClick, keepInitial, pageEventOf, setInitial } from '../engine/activation.js';
import { documentNamesOf, namedElements } from '../runtime/named-elements.js';
import { PageCookieStore } from '../runtime/cookie-store.js';
import { serviceWorkersAvailable } from '../runtime/service-worker.js';
import { nameApiClass } from '../runtime/realm.js';
import { PAGE_EVENT_NAMES } from '../runtime/page-events.js';
import { installPageExtras } from './page-extras.js';
import { inDesignMode, installEditing } from '../dom/editing.js';
import { installDocumentExtras } from '../dom/document-extras.js';
import { sameOriginPages, windowOf } from '../engine/frame-windows.js';

for (const [name, Class] of Object.entries(CSSOM_CLASSES)) nameApiClass(Class, name, name !== 'CSSStyleSheet');
nameApiClass(MemoraInternals, 'ElementInternals', true);
nameApiClass(CustomStates, 'CustomStateSet', true);
nameApiClass(PageCookieStore, 'CookieStore', true);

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
// Computed style: display and visibility from the page's CSS (dom/style.ts), the rest from inline styles and defaults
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
  let display = declaredDisplay(el) ?? defaultDisplay(el);
  const visibility = visibilityOf(el);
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
  // undefined: a child of a shadow host that no slot shows
  let cur: MemoraElement | null | undefined = el;
  for (; cur && cur.nodeType === 1; cur = flatParent(cur)) if ((declaredDisplay(cur) ?? defaultDisplay(cur)) === 'none') return false;
  return cur !== undefined;
}

export function isElementRendered(el: MemoraElement): boolean {
  return el.isConnected && isRendered(el);
}

// The page a document is loaded in (form submission from script needs the page's navigation)
const pageOfDocument: WeakMap<MemoraDocument, MemoraPage> = new WeakMap();


// HTMLCollection-like array with named access (collection.name / namedItem / item)
// `realm`: the list is that of a form, where a name several controls share gives a RadioNodeList
function namedCollection(items: MemoraElement[], realm?: PageRealm): MemoraElement[] {
  const out: any = [...items];
  const shared = (n: string) => { const hits = realm ? items.filter(e => getAttr(e, 'id') === n || getAttr(e, 'name') === n) : []; return hits.length > 1 ? Object.setPrototypeOf(realm!.list(hits), realm!.radioProto) : null; };
  const byName = (n: string) => items.find((e) => getAttr(e, 'id') === n) ?? items.find((e) => getAttr(e, 'name') === n) ?? null;
  Object.defineProperty(out, 'item', { value: (i: number) => items[i] ?? null });
  Object.defineProperty(out, 'namedItem', { value: (n: string) => (n = String(n), shared(n) ?? byName(n)) });
  for (const e of items) {
    for (const key of [getAttr(e, 'name'), getAttr(e, 'id')]) {
      if (key && !/^\d+$/.test(key) && !(key in out)) Object.defineProperty(out, key, realm ? { get: () => shared(key) ?? e, enumerable: false } : { value: e, enumerable: false });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Additive prototype members (only defined when Memora's DOM does not provide them already)
// ---------------------------------------------------------------------------------------------
let prototypesPatched = false;

// A copy for `doc`; null: the node is a document
// `fallback`: the registry of custom elements for those without one
function cloneNode(node: any, deep: boolean, doc: MemoraDocument | null, fallback?: Registry | null): any {
  let copy: any;
  switch (node.nodeType) {
    case 2: copy = make(node, MemoraAttr, null, node.name, node._q); copy.value = node.value; break;
    case 3: copy = make(node, MemoraTextNode, node._data); break;
    case 4: copy = make(node, MemoraCDataSection, node._data); break;
    case 7: copy = make(node, MemoraProcessingInstruction, node.target, node._data); break;
    case 8: copy = make(node, MemoraCommentNode, node._data); break;
    case 10: copy = make(node, MemoraDocumentType, node.name, node.publicId, node.systemId); break;
    case 11:
      if (node instanceof MemoraShadowRoot) throw new DOMException("Failed to execute 'cloneNode' on 'Node': ShadowRoot nodes are not clonable.", 'NotSupportedError');
      copy = make(node, MemoraFragment);
      break;
    case 9:
      copy = make(node, MemoraDocument);
      for (const k of ['_xml', '_contentType', '_quirks', '_charset', 'locationAccessor']) if (node[k] !== undefined) copy[k] = node[k];
      doc = copy;
      break;
    default: {
      copy = makeElement(node, node.namespaceURI, node.localName, node._prefix ?? null);
      if (node._exact) copy._exact = true;
      if (node._is) copy._is = node._is;
      if (node._attrs) copy._attrs = new Map(node._attrs);
      if (node._attrNs) copy._attrNs = new Map(node._attrNs);
      if (/^(input|textarea|option)$/.test(node.localName)) copyState(node, copy);
      // The copy of a script that has not run yet runs when it is inserted
      const unstarted = node[REALM]?.unstarted;
      if (unstarted?.has(node)) unstarted.add(copy);
      if (node._attrs?.size) node[REALM]?.name(copy);
    }
  }
  if (node.nodeType !== 9) copy._creatorDocument = doc ?? undefined;
  if (node.nodeType === 1) {
    if (node._registry) copy._registry = node._registry;
    else if (fallback !== undefined && registryOf(node) === null) copy._registry = fallback === (doc && documentRegistry(doc)) && !fallback?.isScoped ? undefined : fallback;
    else if (node._registry === null) copy._registry = null;
    elementReactions()?.cloned(copy);
    const root = node._shadow;
    if (root?.clonable) {
      const own = attachShadowTo(copy, { mode: root.mode, clonable: true, serializable: root.serializable, delegatesFocus: root.delegatesFocus, slotAssignment: root.slotAssignment });
      own._registry = root._registry === null && fallback ? copy._registry ?? (fallback.isScoped ? fallback : undefined) : root._registry;
      if (root._declared) own._declared = true;
      for (const c of root._kids) insertNode(own, cloneNode(c, true, doc, fallback));
    }
  }
  if (deep) {
    for (const c of node._kids) insertNode(copy, cloneNode(c, true, doc, fallback));
    if (node._content) for (const c of node._content._kids) insertNode(copy.content, cloneNode(c, true, copy.content._creatorDocument ?? doc));
  }
  return copy;
}

function define(proto: any, name: string, desc: PropertyDescriptor): void {
  if (Object.prototype.hasOwnProperty.call(proto, name) || name in proto) return;
  // Pages put their own functions in place of the methods
  Object.defineProperty(proto, name, { configurable: true, enumerable: false, ...('value' in desc ? { writable: true } : {}), ...desc });
}

const FOCUSABLE = new Set(['iframe', 'object']);

const FORM_CONTROLS = new Set(['input', 'textarea', 'select', 'button']);

// Whether an element is of a kind that takes the focus
export function isFocusable(el: MemoraElement): boolean {
  // Its shadow tree gets the focus instead, see delegateOf
  if (el._shadow?.delegatesFocus) return false;
  if (isFace(el) && isDisabledControl(el)) return false;
  if (FORM_CONTROLS.has(el.localName)) {
    if (hasAttr(el, 'disabled') || (el.localName === 'input' && getAttr(el, 'type')?.toLowerCase() === 'hidden')) return false;
    // A disabled fieldset disables its controls, except for those in its <legend>
    for (let child = el, p = el.parentNode; p && p.nodeType === 1; child = p, p = p.parentNode) {
      if (p.localName === 'fieldset' && hasAttr(p, 'disabled') && child !== p.children.find(c => c.localName === 'legend')) return false;
    }
    return true;
  }
  if (/^\s*[+-]?\d/.test(getAttr(el, 'tabindex') ?? '') || /^(true|plaintext-only|)$/i.test(getAttr(el, 'contenteditable') ?? 'false')) return true;
  if (el.localName === 'a') return hasAttr(el, 'href');
  if (el.localName === 'audio' || el.localName === 'video') return hasAttr(el, 'controls');
  if (el.localName === 'summary') return isDetailsSummary(el);
  return FOCUSABLE.has(el.localName);
}

// Whether focus() on it does something: shown, and not made inert by an attribute or an open modal dialog
function canFocus(el: MemoraElement): boolean {
  if (!isFocusable(el) || !isElementRendered(el) || visibilityOf(el) !== 'visible') return false;
  const modal = topModal(el.ownerDocument);
  let inside = !modal;
  for (let cur: MemoraElement | null | undefined = el; cur && cur.nodeType === 1; cur = flatParent(cur)) {
    if (hasAttr(cur, 'inert')) return false;
    if (cur === modal) inside = true;
  }
  return inside;
}

// What gets the focus for a host whose shadow tree delegates it: the first with `autofocus`, else the first that can
function delegateOf(host: MemoraElement, can: (el: MemoraElement) => boolean): MemoraElement | null {
  const inside = host._shadow!.querySelectorAll('*');
  for (const list of [inside.filter(e => hasAttr(e, 'autofocus')), inside]) {
    for (const el of list) {
      const target = can(el) ? el : el._shadow?.delegatesFocus ? delegateOf(el, can) : null;
      if (target) return target;
    }
  }
  return null;
}
const hasFocusInside = (host: MemoraElement): boolean => { const now = host.ownerDocument && focusedElement(host.ownerDocument); return !!now && now !== host && retarget(now, host._shadow!) !== retarget(now, host); };
// The element a press of the mouse on `el` focuses
export function clickedFocus(el: MemoraElement): MemoraElement | null {
  for (let cur: MemoraElement | null | undefined = el; cur && cur.nodeType === 1; cur = flatParent(cur)) {
    if (isFocusable(cur)) return cur;
    if (cur._shadow?.delegatesFocus) {
      const target = hasFocusInside(cur) ? focusedElement(cur.ownerDocument!) : delegateOf(cur, isFocusable);
      if (target) return target;
    }
  }
  return null;
}

// Moves the focus without asking whether the element can have it: what the engine types into has it
export function focusNow(el: MemoraElement): void { FOCUS.call(el); }
let FOCUS: (this: MemoraElement) => void = () => {};

function textValue(el: MemoraElement): string {
  if (el.localName === 'textarea' && !hasAttr(el, 'value')) return el.textContent;
  return el.value;
}

export function setTextValue(el: MemoraElement, value: string): void {
  markTyped(el);
  if (el.localName === 'textarea') {
    keepInitial(el, 'value');
    el.textContent = value;
    setAttr(el, 'value', value);
    return;
  }
  writeValue(el, value);
}

export function installPrototypeCompat(): void {
  if (prototypesPatched) return;
  prototypesPatched = true;
  const nodeProto = MemoraNode.prototype as any;
  const elProto = MemoraElement.prototype as any;
  const docProto = MemoraDocument.prototype as any;
  installDomMembers(define);
  installEditing(define, { text: textValue, write: setTextValue });
  installDocumentExtras(define);
  for (const [name, value] of Object.entries(CAPTURE)) define(elProto, name, { value, enumerable: true });

  // Order of nodes that share no tree
  const orders = new WeakMap<MemoraNode, number>();
  let nextOrder = 1;
  const orderOf = (n: MemoraNode) => { let o = orders.get(n); if (!o) orders.set(n, (o = nextOrder++)); return o; };
  define(nodeProto, 'compareDocumentPosition', {
    value(this: MemoraNode, other: MemoraNode): number {
      if (this === other) return 0;
      if (!(other instanceof MemoraNode)) throw new TypeError("Failed to execute 'compareDocumentPosition' on 'Node': parameter 1 is not of type 'Node'.");
      const chain = (n: MemoraNode | null) => { const c: MemoraNode[] = []; for (let x = n; x; x = x.parentNode) c.unshift(x); return c; };
      // An attribute is where its element is
      const mine: MemoraAttr | null = this.nodeType === 2 ? this as any : null, theirs: MemoraAttr | null = other.nodeType === 2 ? other as any : null;
      const from: MemoraNode | null = mine ? mine.ownerElement : this, to: MemoraNode | null = theirs ? theirs.ownerElement : other;
      const a = chain(from);
      const b = chain(to);
      if (!from || !to || a[0] !== b[0]) return 1 | 32 | (orderOf(this) < orderOf(other) ? 4 : 2); // DISCONNECTED | IMPLEMENTATION_SPECIFIC, in an order that stays
      if (from === to && mine && theirs) {
        const names = [...(from as MemoraElement)._attrs!.keys()];
        return 32 | (names.indexOf(theirs.name) < names.indexOf(mine.name) ? 2 : 4);
      }
      if (from === to) return mine ? 8 | 2 : 16 | 4;
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      if (i === a.length) return mine ? 4 : 16 | 4; // other is contained by this, follows
      if (i === b.length) return theirs ? 2 : 8 | 2; // other contains this, precedes
      const parent = a[i - 1];
      return parent._kids.indexOf(b[i]) > parent._kids.indexOf(a[i]) ? 4 : 2;
    },
  });
  define(nodeProto, 'isSameNode', { value(this: MemoraNode, o: MemoraNode) { return this === o; } });
  define(nodeProto, 'cloneNode', {
    value(this: MemoraNode, deep?: boolean): MemoraNode {
      return cloneNode(this, !!deep, this instanceof MemoraDocument ? null : this.ownerDocument);
    },
  });

  // ---- focus tracking
  const originalFocus = elProto.focus;
  if (!elProto.__memoraFocusTracked) {
    Object.defineProperty(elProto, '__memoraFocusTracked', { value: true });
    FOCUS = function (this: MemoraElement) {
      const doc = this.ownerDocument as any;
      if (doc) {
        if (doc.__memoraActive === this) return;
        const prev: MemoraElement | undefined = doc.__memoraActive;
        // For :focus-visible: focus from a mouse, or from a script while the focus was from a mouse, does not show
        doc.__memoraQuietFocus = !!doc.__memoraPointing || (!!prev && !!doc.__memoraQuietFocus);
        doc.__memoraActive = this;
        // Browser order: blur, focusout (old element), focus, focusin (new element)
        if (prev && prev !== this && prev.isConnected) {
          prev._emit({ type: 'blur', target: prev, bubbles: false, relatedTarget: this });
          prev._emit({ type: 'focusout', target: prev, bubbles: true, relatedTarget: this });
        }
      }
      originalFocus.call(this);
      this._emit({ type: 'focusin', target: this, bubbles: true });
    };
    elProto.focus = function (this: MemoraElement) {
      if (canFocus(this)) FOCUS.call(this);
      else if (this._shadow?.delegatesFocus && !hasFocusInside(this)) {
        const target = delegateOf(this, canFocus);
        if (target) FOCUS.call(target);
      }
    };
    installDetails();
    setFocusProvider({ can: canFocus, now: focusNow, clicked: clickedFocus });
    const originalDispatch = elProto.dispatchEvent;
    elProto.dispatchEvent = function (this: MemoraElement, event: any) {
      if (event && typeof event === 'object' && event.target == null) {
        try { event.target = this; } catch { /* read-only target */ }
      }
      if (event?.type === 'click' && 'button' in event && !isEngineClick(event) && hasScripts(this)) {
        const page = pageOfDocument.get(this.ownerDocument as MemoraDocument);
        if (page) return activate(page, this, event, () => originalDispatch.call(this, event));
      }
      return originalDispatch.call(this, event);
    };
    const plainClick = elProto.click;
    elProto.click = function (this: MemoraElement) {
      const page = hasScripts(this) ? pageOfDocument.get(this.ownerDocument as MemoraDocument) : undefined;
      return page ? clickOn(page, this, false) : plainClick.call(this);
    };
    setTypeHook(inputTypeChanged);
    setFormDataEvent((form, entries) => {
      const g = (form.ownerDocument as any)?.defaultView;
      if (!hasScripts(form) || !g || !hears(form, { type: 'formdata', bubbles: true })) return entries;
      const data = new g.FormData();
      for (const [name, value] of entries) if (typeof value === 'string') data.append(name, value); else data.append(name, value, value.name);
      const event = new g.FormDataEvent('formdata', { formData: data, bubbles: true });
      event.isTrusted = true;
      event.target = form;
      form._emit(event);
      return [...data.entries()];
    });
    setDirtyHooks(keepInitial, setInitial, initialOf);
  }
  define(elProto, 'blur', {
    value(this: MemoraElement) {
      const doc = this.ownerDocument as any;
      if (doc && this._shadow?.delegatesFocus && hasFocusInside(this)) { (focusedElement(doc) as any).blur(); return; }
      if (doc && doc.__memoraActive === this) {
        doc.__memoraActive = undefined;
        this._emit({ type: 'blur', target: this, bubbles: false });
        this._emit({ type: 'focusout', target: this, bubbles: true });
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
  define(elProto, 'checked', {
    get(this: MemoraElement) { return hasAttr(this, 'checked'); },
    set(this: MemoraElement, v: any) {
      keepInitial(this, 'checked');
      const page = v && (getAttr(this, 'type') || '').toLowerCase() === 'radio' ? pageOfDocument.get(this.ownerDocument as MemoraDocument) : undefined;
      if (page) page.setChecked(this, true);
      else if (v) setAttr(this, 'checked', ''); else removeAttr(this, 'checked');
    },
  });
  boolAttr('disabled');
  define(elProto, 'selected', {
    get(this: MemoraElement) { const select = selectOf(this); return select ? chosenOptions(select).includes(this) : hasAttr(this, 'selected'); },
    set(this: MemoraElement, v: any) {
      const select = selectOf(this);
      if (v && select && !hasAttr(select, 'multiple')) { choose(select, [this]); return; }
      keepInitial(this, 'selected');
      if (select) forgetChoice(select);
      if (v) setAttr(this, 'selected', ''); else removeAttr(this, 'selected');
    },
  });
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
    get(this: MemoraElement) { return integer(getAttr(this, 'tabindex')) ?? (isFocusable(this) ? 0 : -1); },
    set(this: MemoraElement, v: any) { setAttr(this, 'tabindex', String(v | 0)); },
  });
  define(elProto, 'isContentEditable', {
    get(this: MemoraElement) {
      for (let cur: MemoraElement | null = this; cur && cur.nodeType === 1; cur = cur.parentNode) {
        const v = getAttr(cur, 'contenteditable');
        if (v !== null) return v.toLowerCase() !== 'false';
      }
      return inDesignMode(this.ownerDocument);
    },
  });
  define(elProto, 'form', {
    get(this: MemoraElement) {
      return this.localName === 'label' ? (this as any).control?.form ?? null : formOf(this);
    },
  });
  const isListed = (el: MemoraElement) => /^(button|fieldset|input|object|output|select|textarea)$/.test(el.localName) || isFace(el);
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
      const form = this;
      const controls = this.localName === 'fieldset'
        ? elementsWhere(this, isListed)
        : elementsWhere(this.getRootNode(), isListed)
          .filter(c => formOf(c) === form && !(c.localName === 'input' && getAttr(c, 'type')?.toLowerCase() === 'image'));
      return namedCollection(controls, this[REALM] as PageRealm | undefined);
    },
  });
  define(docProto, 'customElementRegistry', { get(this: MemoraDocument) { return registryOf(this)?.view ?? null; } });
  define(elProto, 'customElementRegistry', { get(this: MemoraElement) { return registryOf(this)?.view ?? null; } });
  // Same-origin frames are scriptable from the parent, as in browsers; cross-origin ones are not
  // A frame has its window as soon as it is in the document
  const frameOf = (el: MemoraElement): { child: MemoraPage; parent: MemoraPage } | null => {
    if (el.localName !== 'iframe' && el.localName !== 'frame') return null;
    const parent = el.isConnected && el.ownerDocument ? pageOfDocument.get(el.ownerDocument) : undefined;
    if (!parent) return null;
    if (!parent.loadedFrame(el)) parent.loadFrames().catch(() => {});
    const child = parent.loadedFrame(el);
    return child && { child, parent };
  };
  define(elProto, 'contentDocument', {
    get(this: MemoraElement) {
      const frame = frameOf(this);
      if (!frame || !sameOriginPages(frame.child, frame.parent)) return null;
      // Page code is going to use it: its nodes need the classes of its window
      frame.parent.sandbox.link(frame.child.sandbox);
      return frame.child.document;
    },
  });
  define(elProto, 'contentWindow', {
    get(this: MemoraElement) {
      const frame = frameOf(this);
      return frame && windowOf(frame.child, frame.parent);
    },
  });
  const labelable = (el: any) => !!el && !isForeign(el) && (isFace(el) || /^(button|meter|output|progress|select|textarea)$/.test(el.localName) || (el.localName === 'input' && (getAttr(el, 'type') ?? '').toLowerCase() !== 'hidden'));
  const controlOf = (label: MemoraElement): MemoraElement | null => {
    const id = getAttr(label, 'for');
    if (id === null) return elementsWhere(label, labelable)[0] ?? null;
    const named = id && (label.isConnected || label.getRootNode() !== label) ? (label.getRootNode() as MemoraElement).querySelector(`[id="${id.replace(/["\\]/g, '\\$&')}"]`) : null;
    return labelable(named) ? named : null;
  };
  providers.labelsOf = el => (el.getRootNode() as MemoraElement).querySelectorAll('label').filter(l => controlOf(l) === el);
  define(elProto, 'labels', {
    get(this: MemoraElement) { return labelable(this) ? (this.getRootNode() as MemoraElement).querySelectorAll('label').filter(l => controlOf(l) === this) : null; },
  });
  define(elProto, 'control', { get(this: MemoraElement) { return this.localName === 'label' ? controlOf(this) : undefined; } });
  define(elProto, 'selectedOptions', {
    get(this: MemoraElement) {
      if (this.localName !== 'select') return undefined;
      return chosenOptions(this);
    },
  });
  define(elProto, 'href', {
    get(this: MemoraElement) {
      const h = getAttr(this, 'href');
      if (h === null) return '';
      // <base> itself is relative to the document's own address
      try { return new URL(h, (this.localName === 'base' ? (this.ownerDocument as any)?.__memoraUrl : (this as any).baseURI) || undefined).toString(); } catch { return h; }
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
    get(this: MemoraElement) { return inlineStyleOf(this); },
    set(this: MemoraElement, v: any) { inlineStyleOf(this).cssText = String(v); },
  });
  // Node.baseURI: the document URL, or its first <base href> resolved against it (documents and elements)
  define(elProto, 'baseURI', {
    get(this: MemoraElement) {
      const doc = this instanceof MemoraDocument ? this : this.ownerDocument;
      if (!doc) return 'about:blank';
      const loc = doc.URL;
      const base = baseHref(doc);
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
  define(elProto, 'checkVisibility', {
    value(this: MemoraElement, o?: any) {
      if (!isElementRendered(this)) return false;
      if ((o?.visibilityProperty || o?.checkVisibilityCSS) && visibilityOf(this) !== 'visible') return false;
      if (o?.opacityProperty || o?.checkOpacity) for (let e: MemoraElement | null | undefined = this; e; e = flatParent(e)) if (computedStyleOf(e)?.get('opacity') === '0') return false;
      return true;
    },
  });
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
    el._emit({ type: 'scroll', target: el, bubbles: false });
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
  // The nearest positioned ancestor (else a table cell or <body>) that is not hidden in a shadow tree
  const offsetParent = (el: MemoraElement): MemoraElement | null => {
    const doc = el.ownerDocument;
    if (!doc || isRoot(el) || el === doc.body || !isElementRendered(el)) return null;
    const { position } = computedStyle(el);
    if (position === 'fixed') return null;
    for (let cur = flatParent(el); cur && cur.nodeType === 1; cur = flatParent(cur)) {
      if (cur === doc.body) return cur;
      if (!isVisibleFrom(cur, el)) continue;
      if ((position === 'static' && /^(td|th|table)$/.test(cur.localName)) || computedStyle(cur).position !== 'static') return cur;
    }
    return null;
  };
  // Of <body> the offsets are those of the document
  const offset = (el: MemoraElement, axis: 'x' | 'y'): number => {
    if (!isElementRendered(el)) return 0;
    const parent = offsetParent(el);
    return Math.round(documentBox(el)[axis] - (parent && parent !== el.ownerDocument!.body ? documentBox(parent)[axis] : 0));
  };
  define(elProto, 'offsetTop', { get(this: MemoraElement) { return offset(this, 'y'); } });
  define(elProto, 'offsetLeft', { get(this: MemoraElement) { return offset(this, 'x'); } });
  define(elProto, 'offsetParent', { get(this: MemoraElement) { return offsetParent(this); } });
  define(elProto, 'clientTop', { get() { return 0; } });
  define(elProto, 'clientLeft', { get() { return 0; } });
  define(elProto, 'innerText', {
    get(this: MemoraElement) { return innerTextOf(this, isElementRendered(this)); },
    set(this: MemoraElement, v: string) { setInnerText(this, v); },
  });
  define(elProto, 'outerText', {
    get(this: MemoraElement) { return innerTextOf(this, isElementRendered(this)); },
    set(this: MemoraElement, v: string) { setOuterText(this, v); },
  });
  define(elProto, 'sheet', {
    get(this: MemoraElement) { return sheetOf(this, sheetFor); },
  });
  define(elProto, 'dataset', {
    get(this: MemoraElement) {
      const el = this;
      const key = (p: string) => 'data-' + camelToKebab(p);
      return new Proxy({}, {
        get: (_t, p) => typeof p === 'string' ? getAttr(el, key(p)) ?? undefined : undefined,
        set: (_t, p, v) => { if (typeof p === 'string') setAttr(el, key(p), String(v)); return true; },
        has: (_t, p) => typeof p === 'string' && hasAttr(el, key(p)),
        deleteProperty: (_t, p) => { if (typeof p === 'string') removeAttr(el, key(p)); return true; },
        ownKeys: () => [...el.attributeMap.keys()].filter(n => /^data-/.test(n)).map(n => n.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())),
        getOwnPropertyDescriptor: (_t, p) => (typeof p === 'string' && hasAttr(el, key(p)) ? { value: getAttr(el, key(p)), writable: true, enumerable: true, configurable: true } : undefined),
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
      let a = focusedElement(this);
      for (let root = a?.getRootNode(); root instanceof MemoraShadowRoot; root = a.getRootNode()) a = root.host;
      return a;
    },
  });
  define(MemoraShadowRoot.prototype, 'activeElement', {
    get(this: MemoraShadowRoot) {
      const doc = this.host.ownerDocument;
      for (let a = doc && focusedElement(doc); a;) {
        const root = a.getRootNode();
        if (root === this) return a;
        a = root instanceof MemoraShadowRoot ? root.host : null;
      }
      return null;
    },
  });
  define(docProto, 'hasFocus', { value() { return true; } });
  define(docProto, 'forms', { get(this: MemoraDocument) { return namedCollection(this.querySelectorAll('form')); } });
  define(docProto, 'scrollingElement', { get(this: MemoraDocument) { return this.documentElement; } });
  define(docProto, 'styleSheets', { get(this: MemoraDocument) { return sheetListOf(this); } });
  define(MemoraShadowRoot.prototype, 'styleSheets', { get(this: MemoraShadowRoot) { return sheetListOf(this); } });
  define(docProto, 'visibilityState', { get() { return 'visible'; } });
  // Boxes a client asked for come first: it aims at those. For page code the estimated layout decides
  const pointed = (root: MemoraDocument | MemoraShadowRoot, x: number, y: number): MemoraElement[] => {
    x = Number(x); y = Number(y);
    const doc = root instanceof MemoraShadowRoot ? root.host.ownerDocument : root;
    if (!doc || !root.isConnected || !(x >= 0) || !(y >= 0) || x > VIEWPORT.width || y > VIEWPORT.height) return [];
    let hit = layoutFor(doc).elementAt(x, y);
    // A <slot> has no box of its own; what it shows when nothing is assigned to it is directly in it
    const boxless = (el: MemoraElement) => el.localName === 'slot' && !el._kids.some(k => isText(k) && k.data.trim() && flatParent(k) === el);
    const look = (parent: MemoraNode): void => {
      for (const el of flatKids(parent) as MemoraElement[]) {
        if (el.nodeType !== 1) continue;
        const r = el.getBoundingClientRect();
        if (x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height && isElementRendered(el) && !boxless(el)) hit = el;
        look(el);
      }
    };
    if (!hit) look(doc.body ?? doc);
    // As seen from the tree that asks
    const out = new Set<MemoraElement>();
    for (let cur: MemoraElement | null | undefined = hit ?? doc.body ?? doc.documentElement; cur && cur.nodeType === 1; cur = flatParent(cur)) if (cur === hit || !boxless(cur)) out.add(retarget(cur, root));
    return [...out];
  };
  for (const proto of [docProto, MemoraShadowRoot.prototype]) {
    define(proto, 'elementsFromPoint', { value(this: any, x: number, y: number) { const found = pointed(this, x, y); return (this[REALM] as any)?.array(found) ?? found; } });
    define(proto, 'elementFromPoint', { value(this: any, x: number, y: number) { return pointed(this, x, y)[0] ?? null; } });
  }
  const imported = (method: string, node: any) => {
    if (!(node instanceof MemoraNode)) throw new TypeError(`Failed to execute '${method}' on 'Document': parameter 1 is not of type 'Node'.`);
    if (node.nodeType === 9 || (method === 'adoptNode' ? false : node instanceof MemoraShadowRoot)) throw new DOMException(`Failed to execute '${method}' on 'Document': The node provided is a ${node.nodeType === 9 ? 'document' : 'shadow root'}, which may not be imported.`, 'NotSupportedError');
    if (node instanceof MemoraShadowRoot) throw new DOMException("Failed to execute 'adoptNode' on 'Document': The node provided is a shadow root, which may not be adopted.", 'HierarchyRequestError');
  };
  define(docProto, 'importNode', { value(this: MemoraDocument, node: any, deep?: boolean) { 
    imported('importNode', node);
    const options: any = deep !== null && typeof deep === 'object' ? deep : null;
    const view = options?.customElementRegistry;
    const registry = view === undefined ? documentRegistry(this) : view && registryBehind(view);
    if (registry === null && view !== undefined || registry === undefined) throw new TypeError("Failed to execute 'importNode' on 'Document': Failed to read the 'customElementRegistry' property from 'ImportNodeOptions': Failed to convert value to 'CustomElementRegistry'.");
    if (view && !registry!.isScoped && registry !== documentRegistry(this)) throw new DOMException("Failed to execute 'importNode' on 'Document': The registry belongs to another window.", 'NotSupportedError');
    return cloneNode(node, options ? !options.selfOnly : !!deep, this, registry);
  } });
  define(docProto, 'adoptNode', { value(this: MemoraDocument, node: MemoraNode) {
    imported('adoptNode', node);
    if (node.nodeType === 2) { const attr: any = node; if (attr._owner) removeAttr(attr._owner, attr.name, true); }
    if (node.parentNode) removeNode(node.parentNode, node);
    if (documentOf(node) !== this) adoptTree(node, this);
    return node;
  } });
  define(docProto, 'createTreeWalker', {
    value(root: MemoraNode, whatToShow: number = NODE_FILTER.SHOW_ALL, filter?: NodeFilterLike) { return make(root, TreeWalker, root, whatToShow >>> 0, filter); },
  });
  define(docProto, 'createNodeIterator', {
    value(root: MemoraNode, whatToShow: number = NODE_FILTER.SHOW_ALL, filter?: NodeFilterLike) { return make(root, NodeIterator, root, whatToShow >>> 0, filter); },
  });
  define(docProto, 'createRange', { value(this: MemoraDocument) { return make(this, MemoraRange, this); } });
  define(docProto, 'getSelection', { value(this: MemoraDocument) { return this === (this as any).defaultView?.document ? selectionOf(this) : null; } });
  setRangeGeometry((range) => {
    const at = range.commonAncestorContainer;
    const el = at.nodeType === 1 ? (range.startContainer === at && range.endContainer === at && range.endOffset - range.startOffset === 1 && at._kids[range.startOffset]?.nodeType === 1 ? at._kids[range.startOffset] : at) as MemoraElement : at.parentElement;
    return el && isElementRendered(el) && (range.toString().trim() || !isText(at)) ? el.getBoundingClientRect() : null;
  });
}

// ---------------------------------------------------------------------------------------------
// Per-sandbox globals
// ---------------------------------------------------------------------------------------------
const XML_TYPES = new Set(['text/xml', 'application/xml', 'application/xhtml+xml', 'image/svg+xml']);
const installedGlobals: WeakSet<object> = new WeakSet();

// The classes installSandboxCompat() describes, known from the first page on
let classNames: Set<string> | undefined;

export function installSandboxCompat(page: MemoraPage): void {
  installPrototypeCompat();
  const g: any = page.sandbox.globalThis;
  const doc: any = page.document;
  pageOfDocument.set(page.document, page);
  // Document-level properties that point back at this page's realm
  if (doc.defaultView !== g) {
    Object.defineProperty(doc, 'location', { get: () => g.location, set: v => { g.location = v; }, configurable: true, enumerable: false });
    for (const [k, v] of Object.entries({ defaultView: g, __memoraUrl: page.url })) {
      Object.defineProperty(doc, k, { value: v, configurable: true, writable: true, enumerable: false });
    }
  }
  const { realm } = page.sandbox;
  if (installedGlobals.has(g)) return;
  installedGlobals.add(g);

  const isObj = (o: any) => o !== null && typeof o === 'object';
  realm.installNames(namedElements({
    get document() { return page.document; },
    extend: names => {
      const top = Object.getPrototypeOf(g);
      Object.setPrototypeOf(names, Object.getPrototypeOf(top));
      Object.setPrototypeOf(top, names);
    },
    windowOf: frame => (frame as any).contentWindow,
    collection: elements => realm.list(namedCollection(elements)),
  }));
  const tagTest = (...tags: string[]) => (o: any) => isObj(o) && o.nodeType === 1 && tags.includes(o.localName);
  // A global class of this page, built when first used: a page touches few of them. `proto`: its prototype object;
  // `make`: what `new` returns (default: illegal, as in browsers)
  const win = page.sandbox.globals;
  const builders = new Map<string, () => any>();
  const lazyClasses: Record<string, () => any> = {};
  const own = new Set<string>();
  realm.classOf = name => (own.has(name) ? classNamed(name) : g[name]);
  const klass = (name: string, test: (o: any) => boolean, statics: Record<string, any> = {}, protoOf: () => object = () => Object.create(realm.objectProto), make?: (...args: any[]) => any) => {
    let C: any;
    const build = () => {
      if (C) return C;
      C = { [name]: function (...args: any[]) {
        try {
          // super() of a customized built-in element
          if (new.target && !make && registry && /^HTML\w+Element$/.test(name)) return registry.construct(new.target, name, C);
          if (!new.target || !make) throw new TypeError(`Failed to construct '${name}': Illegal constructor`);
          return make(...args);
        } catch (err) { throw realm.fault(err); }
      } }[name];
      const proto = protoOf();
      Object.defineProperty(C, 'prototype', { value: proto, writable: false });
      // Prototypes of the realm know their class already (see PageRealm.classOf)
      if (!Object.hasOwn(proto, 'constructor')) Object.defineProperty(proto, 'constructor', { value: C, writable: true, configurable: true, enumerable: false });
      // Page classes extending one of these (custom elements) keep the ordinary prototype check
      Object.defineProperty(C, Symbol.hasInstance, { value(this: any, o: any) { return this === C ? test(o) : Function.prototype[Symbol.hasInstance].call(this, o); } });
      for (const [key, value] of Object.entries(statics)) Object.defineProperty(C, key, { value, enumerable: true, configurable: typeof value === 'function', writable: typeof value === 'function' });
      inheritStatics(C, proto);
      return C;
    };
    builders.set(name, build);
  };
  let registry: Registry | undefined;
  // Describing all of them takes time most pages have no use for: it waits for the first one that is asked for
  const classNamed = (name: string) => { if (!builders.size) describeClasses(); return builders.get(name)!(); };
  // class HTMLDivElement extends HTMLElement extends Element...
  const inheritStatics = (C: any, proto: object) => {
    const up = Object.getPrototypeOf(proto);
    const Parent = up && up !== realm.objectProto ? up.constructor : null;
    if (typeof Parent === 'function' && Parent !== C) Object.setPrototypeOf(C, Parent);
  };
  const shownProtos = ([['Navigator', win.navigator], ['Screen', win.screen]] as const).map(([name, o]) => [name, Object.getPrototypeOf(o)] as const);
  if (!('HTMLElement' in g)) {
    realm.elements = {
      document: page.document, report: err => page.sandbox.reportError('Uncaught', err), run: fn => page.sandbox.guard(fn),
      newPromise: executor => page.sandbox.newPromise(executor), classOf: name => realm.classNameOf(name),
    };
    const view = new CustomElementRegistry(realm.elements);
    const defined = registry = registryBehind(view);
    lazyClasses.HTMLElement = () => {
      const HTMLElement: any = function HTMLElement() {
        if (!new.target) throw realm.fault(new TypeError("Failed to construct 'HTMLElement': Please use the 'new' operator, this DOM object constructor cannot be called as a function."));
        try { return defined.construct(new.target, 'HTMLElement', HTMLElement); } catch (err) { throw realm.fault(err); }
      };
      // Page element classes inherit the DOM members of Memora's elements
      HTMLElement.prototype = realm.htmlProto('HTMLElement');
      Object.defineProperty(HTMLElement.prototype, 'constructor', { value: HTMLElement, writable: true, configurable: true });
      Object.defineProperty(HTMLElement, Symbol.hasInstance, {
        value(this: any, o: any) { return this === HTMLElement ? isObj(o) && o.nodeType === 1 && !isForeign(o) : Function.prototype[Symbol.hasInstance].call(this, o); },
      });
      inheritStatics(HTMLElement, HTMLElement.prototype);
      return HTMLElement;
    };
    if (!('customElements' in g)) lazyClasses.customElements = () => realm.adopt(view);
    lazyClasses.CustomElementRegistry = () => realm.expose(CustomElementRegistry);
  }
  // new Range() starts at the document of the page
  realm.document = page.document;
  const describeClasses = () => {
    const nodeConsts = {
      ELEMENT_NODE: 1, ATTRIBUTE_NODE: 2, TEXT_NODE: 3, CDATA_SECTION_NODE: 4, PROCESSING_INSTRUCTION_NODE: 7,
      COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_TYPE_NODE: 10, DOCUMENT_FRAGMENT_NODE: 11,
      DOCUMENT_POSITION_DISCONNECTED: 1, DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4,
      DOCUMENT_POSITION_CONTAINS: 8, DOCUMENT_POSITION_CONTAINED_BY: 16, DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC: 32,
    };
    klass('Attr', o => o instanceof MemoraAttr, {}, () => realm.dom('attr'));
    klass('Node', o => o instanceof MemoraNode, nodeConsts, () => realm.dom('node'));
    klass('Element', o => isObj(o) && o.nodeType === 1, {}, () => realm.dom('element'));
    klass('NodeFilter', () => false, NODE_FILTER);
    const isSvg = (o: any) => isObj(o) && o.nodeType === 1 && o.namespaceURI === SVG_NS;
    klass('SVGElement', isSvg, {}, () => realm.htmlProto('SVGElement'));
    for (const name in SVG_PARENTS) klass(name, o => isSvg(o) && isSvgClass(o.localName, name), {}, () => realm.htmlProto(name));
    klass('HTMLUnknownElement', o => isObj(o) && o.nodeType === 1 && Object.getPrototypeOf(o) === realm.htmlProto('HTMLUnknownElement'), {}, () => realm.htmlProto('HTMLUnknownElement'));
    klass('CharacterData', o => o instanceof MemoraNode && [3, 4, 7, 8].includes(o.nodeType), {}, () => realm.dom('data'));
    klass('CDATASection', o => isObj(o) && o.nodeType === 4, {}, () => realm.dom('cdata'));
    klass('ProcessingInstruction', o => isObj(o) && o.nodeType === 7, {}, () => realm.dom('instruction'));
    klass('DocumentType', o => isObj(o) && o.nodeType === 10, {}, () => realm.dom('doctype'));
    klass('XMLDocument', o => o instanceof MemoraDocument && !!o._xml);
    klass('Text', o => o instanceof MemoraTextNode, {}, () => realm.dom('text'), (data = '') => page.document.createTextNode(String(data)));
    klass('Comment', o => isObj(o) && o.nodeType === 8, {}, () => realm.dom('comment'), (data = '') => doc.createComment(String(data)));
    klass('HTMLDocument', o => o instanceof MemoraDocument && !o._xml, {}, () => realm.dom('document'));
    klass('Document', o => o instanceof MemoraDocument, { parseHTMLUnsafe: (html: any) => parseHTMLUnsafe(html, realm) }, () => realm.dom('document'), () => {
      const d = realm.build(MemoraDocument, []);
      d._xml = true;
      d._contentType = 'application/xml';
      return d;
    });
    klass('DocumentFragment', o => isObj(o) && o.nodeType === 11, {}, () => realm.dom('fragment'), () => doc.createDocumentFragment());
    klass('ShadowRoot', o => o instanceof MemoraShadowRoot, {}, () => realm.dom('shadow'));
    const isList = (o: any) => Array.isArray(o) && (Object.getPrototypeOf(o) === realm.listProto || Object.getPrototypeOf(o) === realm.radioProto);
    klass('HTMLCollection', o => Array.isArray(o) && (Object.getPrototypeOf(o) === realm.collectionProto || Object.getPrototypeOf(o) === realm.optionsProto), realm.listStatics, () => realm.collectionProto);
    klass('HTMLOptionsCollection', o => Array.isArray(o) && Object.getPrototypeOf(o) === realm.optionsProto, realm.listStatics, () => realm.optionsProto);
    klass('RadioNodeList', o => Array.isArray(o) && Object.getPrototypeOf(o) === realm.radioProto, realm.listStatics, () => realm.radioProto);
    klass('NodeList', isList, realm.listStatics, () => realm.listProto);
    klass('Window', o => o === g);
    for (const [name, proto] of shownProtos) klass(name, o => isObj(o) && proto.isPrototypeOf(o), {}, () => proto);
    for (const [name, tags] of HTML_CLASSES) klass(name, tagTest(...tags), {}, () => realm.htmlProto(name));
    klass('HTMLMediaElement', tagTest('audio', 'video'), MEDIA_CONSTANTS, () => realm.htmlProto('HTMLMediaElement'));
  };

  // XMLSerializer (Playwright's page.content() serializes document.doctype with it)
  if (!('XMLSerializer' in g)) {
    g.XMLSerializer = class XMLSerializer {
      serializeToString(node: any): string {
        if (!node || typeof node !== 'object') throw new TypeError("Failed to execute 'serializeToString' on 'XMLSerializer': parameter 1 is not of type 'Node'.");
        if (!(node instanceof MemoraNode)) throw new TypeError("Failed to execute 'serializeToString' on 'XMLSerializer': parameter 1 is not of type 'Node'.");
        return serializeXML(node);
      }
    };
  }
  if (!classNames) { describeClasses(); classNames = new Set(builders.keys()); }
  for (const name of classNames) if (!(name in win)) { own.add(name); lazyClasses[name] = () => classNamed(name); }
  // CSSOM classes: tools patch their prototypes (Playwright's trace snapshotter)
  for (const [name, Class] of Object.entries(CSSOM_CLASSES)) lazyClasses[name] = () => realm.expose(Class as any);
  lazyClasses.CSS = () => {
    // A namespace: its functions work without it
    const own: any = Object.defineProperty(Object.create(realm.objectProto), Symbol.toStringTag, { value: 'CSS', configurable: true });
    for (const [name, fn] of Object.entries(cssFunctions(page.document))) {
      own[name] = { [name]: (...args: any[]) => { try { return (fn as any)(...args); } catch (err) { throw realm.fault(err); } } }[name];
      Object.defineProperty(own[name], 'length', { value: 1, configurable: true });
    }
    return own;
  };
  lazyClasses.Range = () => realm.expose(MemoraRange as any);
  defineLazy(win, lazyClasses, true, true);
  defineLazy(win, { constructor: () => win.Window }, false, true);
  // Node.prototype accessors as in browsers: code that grabs the native getters
  // (Object.getOwnPropertyDescriptor(Node.prototype, 'firstChild').get.call(node)) works on Memora nodes
  const nodeProto = realm.dom('node');
  for (const prop of ['firstChild', 'lastChild', 'nextSibling', 'previousSibling', 'parentNode', 'childNodes', 'nodeName', 'nodeType', 'textContent', 'ownerDocument']) {
    if (!Object.getOwnPropertyDescriptor(nodeProto, prop)) {
      Object.defineProperty(nodeProto, prop, { get(this: any) { return this[prop]; }, configurable: true, enumerable: true });
    }
  }

  // Events are created inside the page realm so page code sees ordinary objects
  installCommonGlobals(page.sandbox);
  const secure = serviceWorkersAvailable(realm.host.origin);
  let events: Record<string, any> | undefined;
  const eventClasses: Record<string, () => any> = {};
  for (const name of PAGE_EVENT_NAMES) if (!(name in win) && (secure || name !== 'CookieChangeEvent')) eventClasses[name] = () => (events ??= page.sandbox.boot.pageEvents(realm.eventClass!()))[name];
  defineLazy(win, eventClasses, true, true);

  // Element factories and parsing
  const create = (tag: string) => page.document.createElement(tag);
  g.DOMParser ??= class DOMParser {
    parseFromString(markup: string, type: string) {
      if (arguments.length < 2) throw new TypeError(`Failed to execute 'parseFromString' on 'DOMParser': 2 arguments required, but only ${arguments.length} present.`);
      type = String(type);
      if (type !== 'text/html' && !XML_TYPES.has(type)) throw new TypeError(`Failed to execute 'parseFromString' on 'DOMParser': The provided value '${type}' is not a valid enum value of type SupportedType.`);
      const parsed = type === 'text/html' ? parseHTML(String(markup), realm, false) : parseXMLOrError(String(markup), type, realm);
      parsed.locationAccessor = () => page.url;
      return parsed;
    }
  };
  g.Image ??= function Image(width?: number, height?: number) {
    const img = create('img');
    if (width !== undefined) setAttr(img, 'width', String(width));
    if (height !== undefined) setAttr(img, 'height', String(height));
    return img;
  };
  g.Option ??= function Option(label = '', value?: string, marked?: boolean, selected?: boolean) {
    const option = create('option');
    if (String(label)) option.textContent = String(label);
    if (value !== undefined) setAttr(option, 'value', String(value));
    if (marked) setAttr(option, 'selected', '');
    // Chosen or not is a matter of its own, without becoming a change made by a script
    if (selected && !marked) { keepInitial(option, 'selected', false); setAttr(option, 'selected', ''); }
    else if (!selected && marked) dropState(option, 'selected');
    return option;
  };

  g.Audio ??= function Audio(src?: string) {
    const audio = create('audio');
    setAttr(audio, 'preload', 'auto');
    if (src !== undefined) setAttr(audio, 'src', String(src));
    return audio;
  };

  // form.email and document.search: controls of a form and some elements of a document by their names
  realm.installOwnNames((name, inForm) => {
    const proto: any = inForm ? realm.htmlProto('HTMLFormElement') : realm.dom('document');
    if (name in proto) return;
    Object.defineProperty(proto, name, {
      configurable: true, enumerable: false,
      get(this: any) {
        const named = (el: MemoraElement) => getAttr(el, 'id') === name || getAttr(el, 'name') === name;
        const hits: MemoraElement[] = inForm ? (this.localName === 'form' ? [...this.elements].filter(named) : []) : this.querySelectorAll('form, img, iframe, embed, object').filter((el: MemoraElement) => documentNamesOf(el).includes(name));
        if (hits.length < 2) return hits[0]?.localName === 'iframe' ? (hits[0] as any).contentWindow : hits[0];
        // The buttons of a radio group: their value is that of the checked one
        const list = realm.list(namedCollection(hits));
        return inForm ? Object.setPrototypeOf(list, realm.radioProto) : list;
      },
      set(this: any, value) { Object.defineProperty(this, name, { value, writable: true, configurable: true, enumerable: true }); },
    });
  });
  realm.eventOf = plain => pageEventOf(g, plain);
  // Nodes and the event targets of the engine are instances of the page's EventTarget
  if (!(Symbol.toStringTag in g)) Object.defineProperty(g, Symbol.toStringTag, { value: 'Window', configurable: true });
  Object.defineProperty(g.EventTarget, Symbol.hasInstance, {
    configurable: true,
    value(this: any, o: any) { return Function.prototype[Symbol.hasInstance].call(this, o) || (this === g.EventTarget && isObj(o) && (o === g || MemoraNode.isNode(o) || typeof o.addEventListener === 'function')); },
  });
  const sandbox = page.sandbox;
  // What a page draws in a frame is work it still has to do, like its short timers
  // They have ids of their own: clearTimeout() does not stop a frame
  const frames = new Map<number, number>(), idles = new Map<number, number>();
  const ids = { frame: 0, idle: 0 };
  const waiting = (list: Map<number, number>, kind: keyof typeof ids, ms: number, fn: () => void) => {
    const id = ++ids[kind];
    list.set(id, sandbox.later(() => { list.delete(id); fn(); }, ms));
    return id;
  };
  const drop = (list: Map<number, number>, id: number) => { const timer = list.get(Number(id)); if (timer !== undefined) { list.delete(Number(id)); sandbox.cancel(timer); } };
  const callable = (cb: any, name: string) => { if (typeof cb !== 'function') throw realm.fault(new TypeError(`Failed to execute '${name}' on 'Window': parameter 1 is not of type 'Function'.`)); };
  const globals: Record<string, any> = {
    getComputedStyle(el: any, pseudo?: any) {
      if (!(el instanceof MemoraElement) || el.nodeType !== 1) throw realm.fault(new TypeError("Failed to execute 'getComputedStyle' on 'Window': parameter 1 is not of type 'Element'."));
      return computedDeclaration(page.document, el, pseudo);
    },
    requestAnimationFrame: (cb: (t: number) => void) => {
      callable(cb, 'requestAnimationFrame');
      return waiting(frames, 'frame', 16, () => cb(sandbox.performance.now()));
    },
    cancelAnimationFrame: (id: number) => drop(frames, id),
    requestIdleCallback: (cb: (d: any) => void) => {
      callable(cb, 'requestIdleCallback');
      return waiting(idles, 'idle', 1, () => cb({ didTimeout: false, timeRemaining: () => 50 }));
    },
    cancelIdleCallback: (id: number) => drop(idles, id),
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
    getSelection: () => selectionOf(page.document),
    visualViewport: { width: VIEWPORT.width, height: VIEWPORT.height, scale: 1, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0 },
    frames: g,
    frameElement: null,
    opener: null,
    closed: false,
    origin: (() => { try { return new URL(page.url).origin; } catch { return 'null'; } })(),
  };
  defineLazy(win, {
    Selection: () => realm.expose(MemoraSelection), StaticRange: () => realm.expose(MemoraStaticRange), NamedNodeMap: () => realm.expose(MemoraNamedNodeMap),
    DOMImplementation: () => realm.expose(MemoraImplementation), TreeWalker: () => realm.expose(TreeWalker), NodeIterator: () => realm.expose(NodeIterator),
    ValidityState: () => realm.expose(MemoraValidityState), DOMTokenList: () => realm.expose(MemoraTokenList), SVGAnimatedString: () => realm.expose(MemoraAnimatedString), XPathResult: () => realm.expose(PageXPathResult),
    XPathExpression: () => realm.expose(PageXPathExpression), XPathEvaluator: () => realm.expose(PageXPathEvaluator),
  }, true, true);
  defineLazy(win, { ElementInternals: () => realm.expose(MemoraInternals), CustomStateSet: () => realm.expose(CustomStates) }, true, true);
  // Secure pages only, as in browsers
  if (secure) {
    defineLazy(win, { cookieStore: () => realm.build(PageCookieStore, [page.document]), CookieStore: () => realm.expose(PageCookieStore) }, true, true);
  }
  Object.setPrototypeOf(globals.visualViewport, realm.objectProto);
  for (const [k, v] of Object.entries(globals)) {
    if (!(k in win)) win[k] = v;
  }
  installPageExtras(page);
}
