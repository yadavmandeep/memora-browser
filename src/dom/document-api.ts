import {
  MemoraAttr, MemoraDocument, MemoraDocumentType, MemoraElement, MemoraNode, MemoraTextNode, REALM, attrKeyNS, attrNode, checkInsert, domTreeVersion, getAttr, hasAttr,
  insertNode, insertNodes, isForeign, isTag, make, moveNode, removeAttr, removeAttrNode, removeNode, replaceAll, replaceNode, setAttr, setAttrNode,
} from './node.js';
import { HTML_NS, XMLNS_NS, XML_NS, SVG_NS, isAttributeName, isDoctypeName, qualify } from './names.js';
import { parseHTML, plainWriter } from './parser.js';

// Members of nodes, elements and documents as the DOM Standard has them: names with namespaces, attribute nodes, moving
// nodes with their checks, DOMImplementation, and the parts of a link's address

type Define = (proto: any, name: string, desc: PropertyDescriptor) => void;
type Method = (proto: any, name: string, value: (this: any, ...args: any[]) => any) => void;

const need = (given: ArrayLike<unknown>, n: number, what: string) => {
  if (given.length < n) throw new TypeError(`Failed to execute ${what}: ${n} argument${n > 1 ? 's' : ''} required, but only ${given.length} present.`);
};
const nullable = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

// ---- DOMImplementation

export class MemoraImplementation {
  readonly #document: MemoraDocument;
  constructor(document: MemoraDocument) { this.#document = document; }
  hasFeature(): boolean { return true; }
  createDocumentType(name: string, publicId: string, systemId: string): MemoraDocumentType {
    need(arguments, 3, "'createDocumentType' on 'DOMImplementation'");
    name = String(name);
    if (!isDoctypeName(name)) throw new DOMException(`Failed to execute 'createDocumentType' on 'DOMImplementation': The qualified name provided ('${name}') contains an invalid character.`, 'InvalidCharacterError');
    const node = make(this.#document, MemoraDocumentType, name, String(publicId), String(systemId));
    node._creatorDocument = this.#document;
    return node;
  }
  createDocument(namespace: string | null, qualifiedName: string | null, doctype: MemoraDocumentType | null = null): MemoraDocument {
    need(arguments, 2, "'createDocument' on 'DOMImplementation'");
    if (doctype !== null && doctype !== undefined && !(doctype instanceof MemoraDocumentType)) throw new TypeError("Failed to execute 'createDocument' on 'DOMImplementation': parameter 3 is not of type 'DocumentType'.");
    const doc = make(this.#document, MemoraDocument);
    doc._xml = true;
    const ns = nullable(namespace);
    doc._contentType = ns === HTML_NS ? 'application/xhtml+xml' : ns === SVG_NS ? 'image/svg+xml' : 'application/xml';
    const root = qualifiedName === null || qualifiedName === '' ? null : doc.createElementNS(namespace, qualifiedName);
    if (doctype) insertNode(doc, doctype);
    if (root) insertNode(doc, root);
    return doc;
  }
  createHTMLDocument(title?: string): MemoraDocument {
    const doc = parseHTML('<!DOCTYPE html><html><head></head><body></body></html>', this.#document[REALM]);
    if (title !== undefined) {
      const el = doc.createElement('title');
      el.appendChild(doc.createTextNode(String(title)));
      insertNode(doc.head!, el);
    }
    return doc;
  }
}
const implementations = new WeakMap<MemoraDocument, MemoraImplementation>();

// Interfaces createEvent() makes (DOM Standard), as the names of their classes
const EVENT_INTERFACES: Record<string, string> = {
  beforeunloadevent: 'BeforeUnloadEvent', compositionevent: 'CompositionEvent', customevent: 'CustomEvent', devicemotionevent: 'DeviceMotionEvent',
  deviceorientationevent: 'DeviceOrientationEvent', dragevent: 'DragEvent', event: 'Event', events: 'Event', focusevent: 'FocusEvent', hashchangeevent: 'HashChangeEvent',
  htmlevents: 'Event', keyboardevent: 'KeyboardEvent', messageevent: 'MessageEvent', mouseevent: 'MouseEvent', mouseevents: 'MouseEvent', storageevent: 'StorageEvent',
  svgevents: 'Event', textevent: 'TextEvent', uievent: 'UIEvent', uievents: 'UIEvent',
};

// Elements of a subtree, in document order
export function elementsWhere(root: MemoraNode, test: (el: MemoraElement) => boolean): MemoraElement[] {
  const out: MemoraElement[] = [];
  const walk = (n: MemoraNode) => { for (const k of n._kids) if (isTag(k)) { if (test(k)) out.push(k); walk(k); } };
  walk(root);
  return out;
}

const byTagName = (root: MemoraElement, name: string): MemoraElement[] => {
  if (name === '*') return elementsWhere(root, () => true);
  const doc = root instanceof MemoraDocument ? root : root.ownerDocument;
  const lower = name.toLowerCase();
  const html = !doc?._xml;
  return elementsWhere(root, el => (el._prefix ? `${el._prefix}:${el.localName}` : el.localName) === (html && !isForeign(el) ? lower : name));
};
const byClassName = (root: MemoraElement, names: string): MemoraElement[] => {
  const wanted = names.split(/[ \t\n\f\r]+/).filter(Boolean);
  if (!wanted.length) return [];
  const doc = root instanceof MemoraDocument ? root : root.ownerDocument;
  const fold = doc?._quirks ? (s: string) => s.toLowerCase() : (s: string) => s;
  const folded = wanted.map(fold);
  return elementsWhere(root, (el) => {
    const own = getAttr(el, 'class');
    if (!own) return false;
    const have = fold(own).split(/[ \t\n\f\r]+/);
    return folded.every(w => have.includes(w));
  });
};

// One node of the arguments of append(), before(), replaceWith()...
function together(owner: MemoraNode, items: any[]): MemoraNode {
  const doc = owner instanceof MemoraDocument ? owner : owner.ownerDocument;
  const nodes = items.map(n => {
    if (n instanceof MemoraNode) return n;
    const text = make(owner, MemoraTextNode, String(n));
    text._creatorDocument = doc ?? undefined;
    return text;
  });
  if (nodes.length === 1) return nodes[0];
  const fragment = doc ? doc.createDocumentFragment() : new MemoraDocument().createDocumentFragment();
  for (const n of nodes) checkInsert(fragment, n, null, 'append');
  insertNodes(fragment, nodes);
  return fragment;
}

export function installDocumentApi(define: Define, method: Method): void {
  const node = MemoraNode.prototype;
  const el = MemoraElement.prototype as any;
  const doc = MemoraDocument.prototype as any;
  const replace = (proto: any, name: string, value: (this: any, ...args: any[]) => any) => Object.defineProperty(proto, name, { value, writable: true, configurable: true, enumerable: false });

  // ---- Writing into the page while it is read, or a new one
  const writerOf = (d: MemoraDocument, member: string) => {
    if (d._xml) throw new DOMException(`Failed to execute '${member}' on 'Document': Only HTML documents support ${member}().`, 'InvalidStateError');
    return (d._writer ??= plainWriter(d));
  };
  method(doc, 'write', function (this: MemoraDocument, ...text) { writerOf(this, 'write').write(text.map(String).join('')); });
  method(doc, 'writeln', function (this: MemoraDocument, ...text) { writerOf(this, 'writeln').write(`${text.map(String).join('')}\n`); });
  method(doc, 'close', function (this: MemoraDocument) { writerOf(this, 'close').close(); });
  method(doc, 'open', function (this: MemoraDocument, ...args) {
    if (args.length > 2) {
      const { defaultView } = this as any;
      if (!defaultView) throw new DOMException("Failed to execute 'open' on 'Document': The document has no window associated.", 'InvalidAccessError');
      return defaultView.open(...args) ?? null;
    }
    writerOf(this, 'open').open();
    return this;
  });

  // ---- ChildNode / ParentNode
  const outside = (start: MemoraNode | null, moved: any[], dir: 'nextSibling' | 'previousSibling') => {
    let n = start;
    while (n && moved.includes(n)) n = n[dir];
    return n;
  };
  method(node, 'before', function (this: MemoraNode, ...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const prev = outside(this.previousSibling, items, 'previousSibling');
    const added = together(this, items);
    const ref = prev ? prev.nextSibling : parent.firstChild;
    checkInsert(parent, added, ref, 'before');
    insertNode(parent, added, ref);
  });
  method(node, 'after', function (this: MemoraNode, ...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const next = outside(this.nextSibling, items, 'nextSibling');
    const added = together(this, items);
    checkInsert(parent, added, next, 'after');
    insertNode(parent, added, next);
  });
  method(node, 'remove', function (this: MemoraNode) { if (this.parentNode) removeNode(this.parentNode, this); });
  method(node, 'replaceWith', function (this: MemoraNode, ...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const next = outside(this.nextSibling, items, 'nextSibling');
    const added = together(this, items);
    if (this.parentNode === parent) {
      checkInsert(parent, added, null, 'replaceWith', this);
      replaceNode(parent, this, [added]);
    } else { checkInsert(parent, added, next, 'replaceWith'); insertNode(parent, added, next); }
  });
  method(node, 'replaceChild', function (this: MemoraNode, next: MemoraNode, old: MemoraNode) {
    need(arguments, 2, "'replaceChild' on 'Node'");
    if (!(old instanceof MemoraNode)) throw new TypeError("Failed to execute 'replaceChild' on 'Node': parameter 2 is not of type 'Node'.");
    const contains = (n: any) => { for (let up: any = this; up; up = up.parentNode ?? up.host) if (up === n) return true; return false; };
    const type = this.nodeType;
    if (next instanceof MemoraNode && (type === 1 || type === 9 || type === 11) && !contains(next) && old.parentNode !== (this as any)) {
      throw new DOMException("Failed to execute 'replaceChild' on 'Node': The node to be replaced is not a child of this node.", 'NotFoundError');
    }
    checkInsert(this, next, null, 'replaceChild', old);
    if (next !== old) replaceNode(this, old, [next]);
    else if (this.parentNode || old) { const after = old.nextSibling; removeNode(this, old); insertNode(this, old, after); }
    return old;
  });
  replace(el, 'append', function (this: MemoraElement, ...items) {
    const added = together(this, items);
    checkInsert(this, added, null, 'append');
    insertNode(this, added);
  });
  replace(el, 'prepend', function (this: MemoraElement, ...items) {
    const added = together(this, items);
    checkInsert(this, added, this.firstChild, 'prepend');
    insertNode(this, added, this.firstChild);
  });
  method(el, 'moveBefore', function (this: MemoraElement, child: MemoraNode, before: MemoraNode | null) {
    need(arguments, 2, "'moveBefore' on 'Element'");
    if (!(child instanceof MemoraNode)) throw new TypeError("Failed to execute 'moveBefore' on 'Element': parameter 1 is not of type 'Node'.");
    if (before !== null && before !== undefined && !(before instanceof MemoraNode)) throw new TypeError("Failed to execute 'moveBefore' on 'Element': parameter 2 is not of type 'Node'.");
    const refuse = (why: string): never => { throw new DOMException(`Failed to execute 'moveBefore' on 'Element': ${why}`, 'HierarchyRequestError'); };
    const top = (n: any) => { while (n.parentNode ?? n.host) n = n.parentNode ?? n.host; return n; };
    if (top(this) !== top(child)) refuse('State-preserving atomic move cannot be performed on nodes participating in an invalid hierarchy.');
    checkInsert(this, child, before ?? null, 'moveBefore');
    if (child.nodeType !== 1 && ![3, 4, 7, 8].includes(child.nodeType)) refuse('This node cannot be moved.');
    if (this.nodeType === 9 && child.nodeType === 1) refuse('An element cannot be moved into a document.');
    moveNode(this, child, before ?? null);
  });
  method(el, 'replaceChildren', function (this: MemoraElement, ...items) {
    const added = together(this, items);
    checkInsert(this, added, null, 'replaceChildren');
    replaceAll(this, [added]);
  });

  // ---- Comparing
  method(node, 'isEqualNode', function (this: any, other: any): boolean {
    if (other === null || other === undefined) return false;
    if (!(other instanceof MemoraNode)) throw new TypeError("Failed to execute 'isEqualNode' on 'Node': parameter 1 is not of type 'Node'.");
    if (this === other) return true;
    const o: any = other;
    if (o.nodeType !== this.nodeType || o._kids.length !== this._kids.length) return false;
    switch (this.nodeType) {
      case 1: {
        if (this.localName !== o.localName || this.namespaceURI !== o.namespaceURI || this.prefix !== o.prefix || (this._attrs?.size ?? 0) !== (o._attrs?.size ?? 0)) return false;
        for (const [k, v] of this._attrs ?? []) {
          const q = this._attrNs?.get(k);
          const key = attrKeyNS(o, q?.ns ?? null, q?.local ?? k);
          if (key === null || o._attrs.get(key) !== v) return false;
        }
        break;
      }
      case 2: if (this.localName !== o.localName || this.namespaceURI !== o.namespaceURI || this.value !== o.value) return false; break;
      case 7: if (this.target !== o.target || this._data !== o._data) return false; break;
      case 10: if (this.name !== o.name || this.publicId !== o.publicId || this.systemId !== o.systemId) return false; break;
      case 3: case 4: case 8: if (this._data !== o._data) return false; break;
    }
    return this._kids.every((c: any, i: number) => c.isEqualNode(o._kids[i]));
  });
  method(MemoraTextNode.prototype, 'splitText', function (this: MemoraTextNode, at: number) {
    need(arguments, 1, "'splitText' on 'Text'");
    const offset = Number(at) >>> 0;
    if (offset > this.data.length) throw new DOMException(`Failed to execute 'splitText' on 'Text': The offset ${offset} is larger than the Text node's length.`, 'IndexSizeError');
    const rest = make(this, this.constructor === Object ? MemoraTextNode : MemoraTextNode, this.data.slice(offset));
    rest._creatorDocument = this.ownerDocument ?? undefined;
    const parent = this.parentNode;
    if (parent) { insertNode(parent, rest, this.nextSibling); split?.(this, offset, rest); }
    this.replaceData(offset, this.data.length - offset, '');
    return rest;
  });
  method(node, 'normalize', function (this: MemoraNode) {
    for (const c of [...this._kids]) {
      if (c.nodeType !== 3) { (c as any).normalize(); continue; }
      const text = c as MemoraTextNode;
      if (text.parentNode !== (this as any)) continue;
      if (!text._data) { removeNode(this, text); continue; }
      for (let next = text.nextSibling; next?.nodeType === 3; next = text.nextSibling) {
        const length = text._data.length;
        if ((next as MemoraTextNode)._data) text.appendData((next as MemoraTextNode)._data);
        merged?.(text, length, next as MemoraTextNode);
        removeNode(this, next);
      }
    }
  });

  // ---- Attributes
  method(el, 'hasAttributes', function (this: MemoraElement) { return (this._attrs?.size ?? 0) > 0; });
  method(el, 'getAttributeNS', function (this: MemoraElement, ns: string | null, local: string) {
    const key = attrKeyNS(this, nullable(ns), String(local));
    return key === null ? null : this._attrs!.get(key)!;
  });
  method(el, 'setAttributeNS', function (this: MemoraElement, ns: string | null, name: string, value: string) {
    need(arguments, 3, "'setAttributeNS' on 'Element'");
    const q = qualify(ns, name, false);
    const key = attrKeyNS(this, q.ns, q.local);
    setAttr(this, key ?? q.name, String(value), key === null ? q : { ...q, name: key });
  });
  method(el, 'hasAttributeNS', function (this: MemoraElement, ns: string | null, local: string) { return attrKeyNS(this, nullable(ns), String(local)) !== null; });
  method(el, 'removeAttributeNS', function (this: MemoraElement, ns: string | null, local: string) {
    const key = attrKeyNS(this, nullable(ns), String(local));
    if (key !== null) removeAttr(this, key, true);
  });
  method(el, 'getAttributeNode', function (this: MemoraElement, name: string) { return this.attributes.getNamedItem(name); });
  method(el, 'getAttributeNodeNS', function (this: MemoraElement, ns: string | null, local: string) { return this.attributes.getNamedItemNS(ns, local); });
  method(el, 'setAttributeNode', function (this: MemoraElement, attr: any) { return setAttrNode(this, attr); });
  method(el, 'setAttributeNodeNS', function (this: MemoraElement, attr: any) { return setAttrNode(this, attr); });
  method(el, 'removeAttributeNode', function (this: MemoraElement, attr: any) {
    if (!(attr instanceof MemoraAttr)) throw new TypeError("Failed to execute 'removeAttributeNode' on 'Element': parameter 1 is not of type 'Attr'.");
    return removeAttrNode(this, attr._owner === this ? attr.name : null);
  });
  method(el, 'toggleAttribute', function (this: MemoraElement, name: string, force?: boolean) {
    need(arguments, 1, "'toggleAttribute' on 'Element'");
    name = String(name);
    if (!isAttributeName(name)) throw new DOMException(`Failed to execute 'toggleAttribute' on 'Element': '${name}' is not a valid attribute name.`, 'InvalidCharacterError');
    if (hasAttr(this, name)) { if (force) return true; removeAttr(this, name); return false; }
    if (force === undefined || force) { setAttr(this, name, ''); return true; }
    return false;
  });

  // ---- Lookups
  for (const proto of [el]) {
    method(proto, 'getElementsByTagName', function (this: MemoraElement, name: string) { return byTagName(this, String(name)); });
    method(proto, 'getElementsByTagNameNS', function (this: MemoraElement, ns: string | null, local: string) {
      const wanted = nullable(ns);
      const name = String(local);
      return elementsWhere(this, e => (wanted === '*' || e.namespaceURI === wanted) && (name === '*' || e.localName === name));
    });
    method(proto, 'getElementsByClassName', function (this: MemoraElement, names: string) { return byClassName(this, String(names)); });
  }

  // ---- Namespaces
  const uriOf = (start: MemoraElement | null, prefix: string | null): string | null => {
    if (prefix === 'xml') return start ? XML_NS : null;
    if (prefix === 'xmlns') return start ? XMLNS_NS : null;
    for (let e: MemoraElement | null = start; e && e.nodeType === 1; e = e.parentNode) {
      if (e.namespaceURI !== null && e.prefix === prefix) return e.namespaceURI;
      const key = prefix === null ? 'xmlns' : `xmlns:${prefix}`;
      if (e._attrNs?.get(key)?.ns === XMLNS_NS || (prefix !== null && e._attrs?.has(key))) return e._attrs!.get(key) || null;
    }
    return null;
  };
  const elementOf = (n: any): MemoraElement | null => (n.nodeType === 1 ? n : n.nodeType === 9 ? n.documentElement : n.nodeType === 2 ? n.ownerElement : n.nodeType === 10 || n.nodeType === 11 ? null : n.parentElement);
  method(node, 'lookupNamespaceURI', function (this: MemoraNode, prefix: string | null) { return uriOf(elementOf(this), nullable(prefix)); });
  method(node, 'isDefaultNamespace', function (this: MemoraNode, ns: string | null) { return uriOf(elementOf(this), null) === nullable(ns); });
  method(node, 'lookupPrefix', function (this: MemoraNode, ns: string | null) {
    const wanted = nullable(ns);
    if (wanted === null) return null;
    for (let e = elementOf(this); e && e.nodeType === 1; e = e.parentNode) {
      if (e.namespaceURI === wanted && e.prefix !== null) return e.prefix;
      for (const [k, v] of e._attrs ?? []) if (v === wanted && k.startsWith('xmlns:')) return k.slice(6);
    }
    return null;
  });

  // ---- Document
  define(doc, 'implementation', {
    get(this: MemoraDocument) {
      let own = implementations.get(this);
      if (!own) implementations.set(this, (own = make(this, MemoraImplementation, this)));
      return own;
    },
  });
  method(doc, 'createEvent', function (this: MemoraDocument, name: string) {
    need(arguments, 1, "'createEvent' on 'Document'");
    const Class = (this[REALM] as any)?.classOf?.(EVENT_INTERFACES[String(name).toLowerCase()] ?? '');
    if (typeof Class !== 'function') throw new DOMException(`Failed to execute 'createEvent' on 'Document': The provided event type ('${name}') is invalid.`, 'NotSupportedError');
    // It gets its type from initEvent()
    const event = new Class('');
    event.__blank = true;
    return event;
  });
  for (const [name, test] of Object.entries({
    images: (e: MemoraElement) => e.localName === 'img', scripts: (e: MemoraElement) => e.localName === 'script', forms: (e: MemoraElement) => e.localName === 'form',
    embeds: (e: MemoraElement) => e.localName === 'embed', plugins: (e: MemoraElement) => e.localName === 'embed', applets: () => false,
    links: (e: MemoraElement) => (e.localName === 'a' || e.localName === 'area') && hasAttr(e, 'href'), anchors: (e: MemoraElement) => e.localName === 'a' && hasAttr(e, 'name'),
  } as Record<string, (e: MemoraElement) => boolean>)) define(doc, name, { get(this: MemoraDocument) { return elementsWhere(this, e => !isForeign(e) && test(e)); } });
  method(doc, 'getElementsByName', function (this: MemoraDocument, n: string) { return elementsWhere(this, e => !isForeign(e) && getAttr(e, 'name') === String(n)); });
  for (const [name, attr] of [['fgColor', 'text'], ['linkColor', 'link'], ['vlinkColor', 'vlink'], ['alinkColor', 'alink'], ['bgColor', 'bgcolor']]) {
    define(doc, name, {
      get(this: MemoraDocument) { const b = this.body; return (b?.localName === 'body' && getAttr(b, attr)) || ''; },
      set(this: MemoraDocument, v: any) { const b = this.body; if (b?.localName === 'body') setAttr(b, attr, v === null ? '' : String(v)); },
    });
  }
  define(doc, 'dir', {
    get(this: MemoraDocument) { const d = (this.documentElement && getAttr(this.documentElement, 'dir'))?.toLowerCase(); return d === 'ltr' || d === 'rtl' || d === 'auto' ? d : ''; },
    set(this: MemoraDocument, v: any) { if (this.documentElement) setAttr(this.documentElement, 'dir', String(v)); },
  });

  // ---- Addresses of links (HTML Standard, "HTMLHyperlinkElementUtils")
  const isLink = (e: MemoraElement) => (e.localName === 'a' || e.localName === 'area') && !isForeign(e);
  const parsed = (e: MemoraElement): URL | null => {
    const href = getAttr(e, 'href');
    if (href === null) return null;
    try { return new URL(href, (e as any).baseURI); } catch { return null; }
  };
  for (const [name, missing] of [['protocol', ':'], ['username', ''], ['password', ''], ['host', ''], ['hostname', ''], ['port', ''], ['pathname', ''], ['search', ''], ['hash', '']] as const) {
    define(el, name, {
      get(this: MemoraElement) { return isLink(this) ? parsed(this)?.[name] ?? missing : undefined; },
      set(this: any, v: any) {
        if (!isLink(this)) { Object.defineProperty(this, name, { value: v, writable: true, configurable: true, enumerable: true }); return; }
        const url = parsed(this);
        if (!url) return;
        (url as any)[name] = String(v);
        setAttr(this, 'href', url.href);
      },
    });
  }
  define(el, 'origin', { get(this: MemoraElement) { return isLink(this) ? parsed(this)?.origin ?? '' : undefined; } });
}

// Ranges follow text that is split or joined (range.ts)
let split: ((from: MemoraTextNode, offset: number, rest: MemoraTextNode) => void) | null = null;
let merged: ((into: MemoraTextNode, length: number, from: MemoraTextNode) => void) | null = null;
export function setTextHooks(onSplit: typeof split, onMerged: typeof merged): void { split = onSplit; merged = onMerged; }

// ---- Live collections: what a member returned, kept up to date. `target`: a list of the page
// `write`: list[i] = x and list.length = n, for lists that allow it
export function liveList(target: any[], compute: () => any[], named: boolean, current: () => number = domTreeVersion, write?: (key: number | 'length', value: any) => void): any[] {
  let version = -1;
  const fresh = (): any => {
    const now = current();
    if (now !== version) {
      version = now;
      const items = compute();
      target.length = 0;
      for (let i = 0; i < items.length; i++) target.push(items[i]);
    }
    return target;
  };
  const byName = (key: string): MemoraElement | undefined => (named && key ? target.find((e: MemoraElement) => getAttr(e, 'id') === key || (!isForeign(e) && getAttr(e, 'name') === key)) : undefined);
  const names = (): string[] => (named ? [...new Set(target.flatMap((e: MemoraElement) => [getAttr(e, 'id'), isForeign(e) ? null : getAttr(e, 'name')]).filter((n): n is string => !!n))] : []);
  const isIndex = (key: PropertyKey) => typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key);
  return new Proxy(target, {
    get(_t, key) {
      fresh();
      if (typeof key === 'string' && !(key in target)) { const e = byName(key); if (e) return e; }
      return Reflect.get(target, key);
    },
    has(_t, key) { fresh(); return key in target || (typeof key === 'string' && !!byName(key)); },
    set(_t, key, value) {
      fresh();
      if (write && (isIndex(key) || key === 'length')) { write(key === 'length' ? key : Number(key), value); return true; }
      return isIndex(key) || key === 'length' || (typeof key === 'string' && !(key in target) && !!byName(key)) ? false : Reflect.set(target, key, value);
    },
    defineProperty(_t, key, d) { fresh(); return isIndex(key) || (typeof key === 'string' && !Object.hasOwn(target, key) && !!byName(key)) ? false : Reflect.defineProperty(target, key, d); },
    deleteProperty(_t, key) { fresh(); return (isIndex(key) && Number(key) < target.length) || (typeof key === 'string' && !Object.hasOwn(target, key) && !!byName(key)) ? false : Reflect.deleteProperty(target, key); },
    ownKeys() { fresh(); return [...Reflect.ownKeys(target), ...names().filter(n => !Object.hasOwn(target, n))]; },
    getOwnPropertyDescriptor(_t, key) {
      fresh();
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      if (own) return own;
      const e = typeof key === 'string' && !(key in target) ? byName(key) : undefined;
      return e && { value: e, writable: false, enumerable: false, configurable: true };
    },
  });
}
