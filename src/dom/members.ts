import { REALM, make, MemoraCommentNode, MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, MemoraTextNode, getAttr, hasAttr, insertNode, insertNodes, removeAttr, removeNode, replaceAll, replaceNode, setAttr, tokenList } from './node.js';
import { parseHTML } from './parser.js';
import { assignedNodes, assignedSlot } from './flat-tree.js';
import { bumpStyleSheetVersion } from './node.js';

// Standard DOM members page scripts and frameworks use, added to Memora's node prototypes. Only members with
// real behaviour belong here: an API Orbis cannot provide stays undefined so that pages detect it is missing.

type Define = (proto: any, name: string, desc: PropertyDescriptor) => void;

const toNode = (owner: MemoraNode) => (n: any): MemoraNode => (n instanceof MemoraNode ? n : make(owner, MemoraTextNode, String(n)));

export function installDomMembers(define: Define): void {
  const node = MemoraNode.prototype;
  const el = MemoraElement.prototype;
  const doc = MemoraDocument.prototype;
  const method = (proto: any, name: string, value: (this: any, ...args: any[]) => any) => define(proto, name, { value, writable: true });

  // ---- ChildNode / ParentNode
  // The first sibling that is not itself one of the inserted nodes keeps the insertion point
  const siblingOutside = (start: MemoraNode | null, moved: MemoraNode[], dir: 'nextSibling' | 'previousSibling') => {
    let n = start;
    while (n && moved.includes(n)) n = n[dir];
    return n;
  };
  method(node, 'before', function (this: MemoraNode, ...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const nodes = items.map(toNode(this));
    const prev = siblingOutside(this.previousSibling, nodes, 'previousSibling');
    const ref = prev ? prev.nextSibling : parent.firstChild;
    const at = siblingOutside(ref, nodes, 'nextSibling');
    insertNodes(parent, nodes, at);
  });
  method(node, 'after', function (this: MemoraNode, ...items) {
    const parent = this.parentNode;
    if (!parent) return;
    const nodes = items.map(toNode(this));
    const at = siblingOutside(this.nextSibling, nodes, 'nextSibling');
    insertNodes(parent, nodes, at);
  });
  method(node, 'remove', function (this: MemoraNode) { removeNode(this.parentNode, this); });
  method(node, 'replaceWith', function (this: MemoraNode, ...items) {
    const parent = this.parentNode;
    if (!parent) return;
    replaceNode(parent, this, items.map(toNode(this)));
  });
  method(node, 'replaceChild', function (this: MemoraNode, next: MemoraNode, old: MemoraNode) {
    if (old?.parentNode !== (this as any)) throw new DOMException("Failed to execute 'replaceChild' on 'Node': The node to be replaced is not a child of this node.", 'NotFoundError');
    if (next !== old) replaceNode(this, old, [next]);
    return old;
  });
  method(el, 'replaceChildren', function (this: MemoraElement, ...items) {
    replaceAll(this, items.map(toNode(this)));
  });
  method(node, 'normalize', function (this: MemoraNode) {
    for (const c of [...this._kids]) {
      if (!(c instanceof MemoraTextNode)) { (c as any).normalize(); continue; }
      const prev = c.previousSibling;
      if (!c.data) removeNode(this, c);
      else if (prev instanceof MemoraTextNode) { prev.textContent = prev.data + c.data; removeNode(this, c); }
    }
  });
  method(node, 'isEqualNode', function (this: MemoraNode, other: MemoraNode | null) {
    if (!other || other.nodeType !== this.nodeType || other.nodeName !== this.nodeName) return false;
    if (this.nodeValue !== other.nodeValue || this._kids.length !== other._kids.length) return false;
    if (this instanceof MemoraElement) {
      const o = other as MemoraElement;
      if (this.attributeMap.size !== o.attributeMap.size) return false;
      for (const [k, v] of this.attributeMap) if (getAttr(o, k) !== v) return false;
    }
    return this._kids.every((c, i) => (c as any).isEqualNode(other._kids[i]));
  });

  // ---- CharacterData
  for (const proto of [MemoraTextNode.prototype, MemoraCommentNode.prototype] as any[]) {
    define(proto, 'length', { get(this: MemoraTextNode) { return this.data.length; } });
    method(proto, 'substringData', function (from: number, count: number) { return this.data.substr(from, count); });
    method(proto, 'appendData', function (s: string) { this.textContent = this.data + s; });
    method(proto, 'insertData', function (at: number, s: string) { this.textContent = this.data.slice(0, at) + s + this.data.slice(at); });
    method(proto, 'deleteData', function (at: number, n: number) { this.textContent = this.data.slice(0, at) + this.data.slice(at + n); });
    method(proto, 'replaceData', function (at: number, n: number, s: string) { this.textContent = this.data.slice(0, at) + s + this.data.slice(at + n); });
  }
  method(MemoraTextNode.prototype, 'splitText', function (this: MemoraTextNode, at: number) {
    const rest = make(this, MemoraTextNode, this.data.slice(at));
    this.textContent = this.data.slice(0, at);
    if (this.parentNode) insertNode(this.parentNode, rest, this.nextSibling);
    return rest;
  });

  // ---- Attributes and lookups
  method(el, 'hasAttributes', function (this: MemoraElement) { return this.attributeMap.size > 0; });
  method(el, 'getAttributeNode', function (this: MemoraElement, n: string) { return this.attributes.getNamedItem(n); });
  method(el, 'setAttributeNS', function (this: MemoraElement, _ns: string | null, n: string, v: string) { setAttr(this, n, v); });
  method(el, 'removeAttributeNS', function (this: MemoraElement, _ns: string | null, n: string) { removeAttr(this, n); });
  method(el, 'hasAttributeNS', function (this: MemoraElement, _ns: string | null, n: string) { return hasAttr(this, n); });
  method(el, 'webkitMatchesSelector', function (this: MemoraElement, s: string) { return this.matches(s); });
  method(el, 'getElementsByTagName', function (this: MemoraElement, n: string) { return this.querySelectorAll(n); });
  method(el, 'getElementsByClassName', function (this: MemoraElement, n: string) {
    const wanted = String(n).split(/\s+/).filter(Boolean);
    return wanted.length ? this.querySelectorAll('[class]').filter(e => wanted.every(c => e.classList.contains(c))) : [];
  });

  // ---- Slots
  define(node, 'assignedSlot', { get(this: MemoraNode) { return assignedSlot(this) ?? null; } });
  method(el, 'assignedNodes', function (this: MemoraElement, options?: { flatten?: boolean }) {
    const nodes = assignedNodes(this);
    return nodes.length || !options?.flatten ? nodes : [...this._kids];
  });
  method(el, 'assignedElements', function (this: any, options?: { flatten?: boolean }) { return this.assignedNodes(options).filter((n: MemoraNode) => n.nodeType === 1); });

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
  nullable('role', 'role');
  for (const n of ['Label', 'Expanded', 'Hidden', 'Selected', 'Checked', 'Disabled', 'Current', 'Live', 'Pressed']) nullable(`aria${n}`, `aria-${n.toLowerCase()}`);
  flag('defer', 'defer', ['script']);
  // A script made by createElement is async unless the page says `async = false` (then such scripts run in order)
  define(el, 'async', {
    get(this: MemoraElement) { return this.localName === 'script' ? hasAttr(this, 'async') || (!!this[REALM]?.unstarted.has(this) && !(this as any)._inOrder) : undefined; },
    set(this: MemoraElement, v: any) { if (v) setAttr(this, 'async', ''); else { removeAttr(this, 'async'); Object.defineProperty(this, '_inOrder', { value: true, configurable: true }); } },
  });
  flag('noModule', 'nomodule', ['script']);
  flag('inert');
  flag('open', 'open', ['details', 'dialog']);
  define(el, 'method', {
    get(this: MemoraElement) {
      if (this.localName !== 'form') return undefined;
      const m = (getAttr(this, 'method') || '').toLowerCase();
      return m === 'post' || m === 'dialog' ? m : 'get';
    },
    set(this: MemoraElement, v: any) { setAttr(this, 'method', String(v)); },
  });
  define(el, 'defaultValue', {
    get(this: MemoraElement) { return this.localName === 'textarea' ? this.textContent : getAttr(this, 'value') ?? ''; },
    set(this: MemoraElement, v: any) { if (this.localName === 'textarea') this.textContent = String(v); else setAttr(this, 'value', String(v)); },
  });
  define(el, 'defaultChecked', {
    get(this: MemoraElement) { return hasAttr(this, 'checked'); },
    set(this: MemoraElement, v: any) { if (v) setAttr(this, 'checked', ''); else removeAttr(this, 'checked'); },
  });
  define(el, 'relList', { get(this: MemoraElement) { return tokenList(this, 'rel'); } });
  define(el, 'part', { get(this: MemoraElement) { return tokenList(this, 'part'); } });
  define(el, 'contentEditable', {
    get(this: MemoraElement) { return getAttr(this, 'contenteditable') ?? 'inherit'; },
    set(this: MemoraElement, v: any) { setAttr(this, 'contenteditable', String(v)); },
  });

  // ---- Constructed stylesheets of a document or shadow root
  for (const proto of [doc, MemoraShadowRoot.prototype]) {
    define(proto, 'adoptedStyleSheets', {
      get(this: any) {
        // Arrays are changed in place too (push)
        return (this._adopted ??= new Proxy([] as any[], { set(list, key, value) { (list as any)[key] = value; bumpStyleSheetVersion(); return true; } }));
      },
      set(this: any, sheets: Iterable<any>) { const list = this.adoptedStyleSheets; list.length = 0; list.push(...sheets); },
    });
  }

  // ---- Document
  define(doc, 'documentURI', { get(this: MemoraDocument) { return this.URL; } });
  for (const [name, value] of [['contentType', 'text/html'], ['compatMode', 'CSS1Compat']]) define(doc, name, { get() { return value; } });
  for (const name of ['characterSet', 'charset', 'inputEncoding']) define(doc, name, { get(this: MemoraDocument) { return this._charset ?? 'UTF-8'; } });
  define(doc, 'domain', { get(this: MemoraDocument) { try { return new URL(this.URL).hostname; } catch { return ''; } } });
  define(doc, 'referrer', { value: '', writable: true });
  for (const [name, selector] of [['images', 'img'], ['scripts', 'script'], ['links', 'a[href], area[href]']]) {
    define(doc, name, { get(this: MemoraDocument) { return this.querySelectorAll(selector); } });
  }
  method(doc, 'getElementsByName', function (this: MemoraDocument, n: string) { return this.querySelectorAll('[name]').filter(e => getAttr(e, 'name') === String(n)); });
  method(doc, 'createEvent', function (this: any) {
    // Legacy API: the event gets its type from initEvent()
    const ev = new this.defaultView.Event('');
    ev.initEvent = (type: string, bubbles = false, cancelable = false) => Object.assign(ev, { type: String(type), bubbles: !!bubbles, cancelable: !!cancelable });
    ev.initCustomEvent = (type: string, bubbles: boolean, cancelable: boolean, detail: any) => Object.assign(ev.initEvent(type, bubbles, cancelable), { detail });
    return ev;
  });
  define(doc, 'implementation', {
    get(this: MemoraDocument) {
      return {
        hasFeature: () => true,
        createHTMLDocument: (title?: string) => {
          const d = parseHTML('<!DOCTYPE html><html><head></head><body></body></html>', this[REALM]);
          if (title !== undefined) d.title = String(title);
          return d;
        },
      };
    },
  });
}
