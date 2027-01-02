import {
  MemoraCharacterData, MemoraDocument, MemoraElement, MemoraFragment, MemoraNode, REALM, checkInsert, insertNode, make, removeNode, setArrivedHook, setEditedHook,
  setLeavingHook,
} from './node.js';
import { setTextHooks } from './document-api.js';
import { iteratorsLeave, rangesTookOver } from './traversal.js';

// Range, StaticRange and Selection (DOM Standard, "Ranges"; Selection API)

const isText = (n: MemoraNode): n is MemoraCharacterData => n.nodeType === 3 || n.nodeType === 4 || n.nodeType === 7 || n.nodeType === 8;
const isTextNode = (n: MemoraNode): boolean => n.nodeType === 3 || n.nodeType === 4;
const lengthOf = (n: MemoraNode): number => (n.nodeType === 10 || n.nodeType === 2 ? 0 : isText(n) ? n._data.length : n._kids.length);
const indexOf = (n: MemoraNode): number => (n.parentNode ? n.parentNode._kids.indexOf(n) : 0);
const rootOf = (n: MemoraNode): MemoraNode => { let r = n; while (r.parentNode) r = r.parentNode; return r; };
const u32 = (v: unknown): number => Number(v) >>> 0;
const fail = (what: string, name: string): never => { throw new DOMException(what, name); };
const node = (v: unknown, method: string, n = 1): MemoraNode => {
  if (!(v instanceof MemoraNode)) throw new TypeError(`Failed to execute '${method}' on 'Range': parameter ${n} is not of type 'Node'.`);
  return v;
};

// -1, 0 or 1: a position before, at or after another in the same tree
function compare(an: MemoraNode, ao: number, bn: MemoraNode, bo: number): number {
  if (an === bn) return ao === bo ? 0 : ao < bo ? -1 : 1;
  const chain = (n: MemoraNode) => { const c: MemoraNode[] = []; for (let x: MemoraNode | null = n; x; x = x.parentNode) c.push(x); return c.reverse(); };
  const a = chain(an);
  const b = chain(bn);
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (i === a.length) return ao <= indexOf(b[i]) ? -1 : 1;
  if (i === b.length) return bo <= indexOf(a[i]) ? 1 : -1;
  return indexOf(a[i]) < indexOf(b[i]) ? -1 : 1;
}
const following = (n: MemoraNode, inside = true): MemoraNode | null => {
  if (inside && n._kids.length) return n._kids[0];
  for (let x: MemoraNode | null = n; x; x = x.parentNode) if (x.nextSibling) return x.nextSibling;
  return null;
};
const contains = (outer: MemoraNode, inner: MemoraNode | null): boolean => { for (let n = inner; n; n = n.parentNode) if (n === outer) return true; return false; };

// ---- Ranges that follow changes of the document
// The ranges by the nodes they start or end in: a change looks only at those it can concern
type Ref = WeakRef<MemoraRange>;
let watching = false;
const ends = new WeakMap<MemoraNode, Set<Ref>>();
function follow(range: MemoraRange): void {
  if (!watching) { watching = true; rangesTookOver(); setLeavingHook(leaving); setArrivedHook(arrived); setEditedHook(edited); setTextHooks(split, merged); }
  const ref: Ref = new WeakRef(range);
  const own: Record<'_sn' | '_en', MemoraNode> = { _sn: range._sn, _en: range._en };
  const hold = (n: MemoraNode) => { const set = ends.get(n); if (set) set.add(ref); else ends.set(n, new Set([ref])); };
  hold(own._sn);
  hold(own._en);
  for (const [key, other] of [['_sn', '_en'], ['_en', '_sn']] as const) {
    Object.defineProperty(range, key, {
      get: () => own[key],
      set: (n: MemoraNode) => {
        const old = own[key];
        if (old === n) return;
        own[key] = n;
        if (own[other] !== old) ends.get(old)?.delete(ref);
        hold(n);
      },
      enumerable: false,
    });
  }
}
// Those with an end in the node itself
function each(n: MemoraNode | null, fn: (r: MemoraRange) => void): void {
  const set = n && ends.get(n);
  if (!set?.size) return;
  for (const ref of [...set]) { const r = ref.deref(); if (r) fn(r); else set.delete(ref); }
}
const eachInside = (n: MemoraNode, fn: (r: MemoraRange) => void): void => { each(n, fn); for (const k of n._kids) eachInside(k, fn); };
function leaving(gone: MemoraNode): void {
  iteratorsLeave(gone);
  const parent = gone.parentNode!;
  let index = -1;
  const at = () => (index < 0 ? (index = indexOf(gone)) : index);
  eachInside(gone, (r) => {
    if (contains(gone, r._sn)) { r._so = at(); r._sn = parent; }
    if (contains(gone, r._en)) { r._eo = at(); r._en = parent; }
  });
  each(parent, (r) => {
    if (r._sn === parent && r._so > at()) r._so--;
    if (r._en === parent && r._eo > at()) r._eo--;
  });
}
function arrived(parent: MemoraNode, child: MemoraNode): void {
  let index = -1;
  each(parent, (r) => {
    if (index < 0) index = indexOf(child);
    if (r._sn === parent && r._so > index) r._so++;
    if (r._en === parent && r._eo > index) r._eo++;
  });
}
function edited(n: MemoraNode, at: number, gone: number, added: number): void {
  const moved = (o: number) => (o > at && o <= at + gone ? at : o > at + gone ? o + added - gone : o);
  each(n, (r) => {
    if (r._sn === n) r._so = moved(r._so);
    if (r._en === n) r._eo = moved(r._eo);
  });
}
function split(from: MemoraNode, offset: number, rest: MemoraNode): void {
  each(from, (r) => {
    if (r._sn === from && r._so > offset) { r._sn = rest; r._so -= offset; }
    if (r._en === from && r._eo > offset) { r._en = rest; r._eo -= offset; }
  });
  // The place right after the text is one further now (insertion moved those behind it already)
  const parent = from.parentNode;
  if (parent) { const at = indexOf(from) + 1; each(parent, (r) => { if (r._sn === parent && r._so === at) r._so++; if (r._en === parent && r._eo === at) r._eo++; }); }
}
function merged(into: MemoraNode, length: number, from: MemoraNode): void {
  const parent = from.parentNode;
  const index = indexOf(from);
  const move = (r: MemoraRange) => {
    if (r._sn === from) { r._sn = into; r._so += length; } else if (r._sn === parent && r._so === index) { r._sn = into; r._so = length; }
    if (r._en === from) { r._en = into; r._eo += length; } else if (r._en === parent && r._eo === index) { r._en = into; r._eo = length; }
  };
  each(from, move);
  each(parent, move);
}

abstract class AbstractRange {
  declare _sn: MemoraNode;
  declare _so: number;
  declare _en: MemoraNode;
  declare _eo: number;
  protected init(sn: MemoraNode, so: number, en: MemoraNode, eo: number): void {
    for (const [k, value] of Object.entries({ _sn: sn, _so: so, _en: en, _eo: eo })) Object.defineProperty(this, k, { value, writable: true, enumerable: false, configurable: true });
  }
  get startContainer(): MemoraNode { return this._sn; }
  get startOffset(): number { return this._so; }
  get endContainer(): MemoraNode { return this._en; }
  get endOffset(): number { return this._eo; }
  get collapsed(): boolean { return this._sn === this._en && this._so === this._eo; }
}

export class MemoraStaticRange extends AbstractRange {
  constructor(init: any) {
    super();
    if (init === null || typeof init !== 'object') throw new TypeError("Failed to construct 'StaticRange': 1 argument required, but only 0 present.");
    for (const k of ['startContainer', 'endContainer']) {
      if (!(init[k] instanceof MemoraNode)) throw new TypeError(`Failed to construct 'StaticRange': Failed to read the '${k}' property from 'StaticRangeInit': Failed to convert value to 'Node'.`);
      if (init[k].nodeType === 10 || init[k].nodeType === 2) fail(`Failed to construct 'StaticRange': The ${k} is of an unsupported type.`, 'InvalidNodeTypeError');
    }
    for (const k of ['startOffset', 'endOffset']) if (init[k] === undefined) throw new TypeError(`Failed to construct 'StaticRange': Required member '${k}' is undefined.`);
    this.init(init.startContainer, u32(init.startOffset), init.endContainer, u32(init.endOffset));
  }
}

// Geometry of a range, set by the layer that knows the layout
let boxOf: (range: MemoraRange) => { x: number; y: number; width: number; height: number } | null = () => null;
export function setRangeGeometry(fn: typeof boxOf): void { boxOf = fn; }

const CONSTANTS = { START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 };
export class MemoraRange extends AbstractRange {
  static readonly START_TO_START = 0;
  static readonly START_TO_END = 1;
  static readonly END_TO_END = 2;
  static readonly END_TO_START = 3;
  constructor(doc: MemoraDocument) {
    super();
    this.init(doc, 0, doc, 0);
    follow(this);
  }

  get commonAncestorContainer(): MemoraNode {
    let n = this._sn;
    while (!contains(n, this._en)) n = n.parentNode!;
    return n;
  }

  private check(n: MemoraNode, offset: number, method: string): void {
    if (n.nodeType === 10) fail(`Failed to execute '${method}' on 'Range': The node provided is of type '${n.nodeName}'.`, 'InvalidNodeTypeError');
    if (offset > lengthOf(n)) fail(`Failed to execute '${method}' on 'Range': The offset ${offset} is larger than the node's length (${lengthOf(n)}).`, 'IndexSizeError');
  }
  private start(n: MemoraNode, offset: number): void {
    if (rootOf(n) !== rootOf(this._en) || compare(n, offset, this._en, this._eo) > 0) { this._en = n; this._eo = offset; }
    this._sn = n;
    this._so = offset;
  }
  private end(n: MemoraNode, offset: number): void {
    if (rootOf(n) !== rootOf(this._sn) || compare(n, offset, this._sn, this._so) < 0) { this._sn = n; this._so = offset; }
    this._en = n;
    this._eo = offset;
  }
  setStart(n: MemoraNode, offset: number): void { node(n, 'setStart'); this.check(n, u32(offset), 'setStart'); this.start(n, u32(offset)); }
  setEnd(n: MemoraNode, offset: number): void { node(n, 'setEnd'); this.check(n, u32(offset), 'setEnd'); this.end(n, u32(offset)); }
  private around(n: MemoraNode, method: string): MemoraNode {
    return node(n, method).parentNode ?? fail(`Failed to execute '${method}' on 'Range': the given Node has no parent.`, 'InvalidNodeTypeError');
  }
  setStartBefore(n: MemoraNode): void { const p = this.around(n, 'setStartBefore'); this.start(p, indexOf(n)); }
  setStartAfter(n: MemoraNode): void { const p = this.around(n, 'setStartAfter'); this.start(p, indexOf(n) + 1); }
  setEndBefore(n: MemoraNode): void { const p = this.around(n, 'setEndBefore'); this.end(p, indexOf(n)); }
  setEndAfter(n: MemoraNode): void { const p = this.around(n, 'setEndAfter'); this.end(p, indexOf(n) + 1); }
  collapse(toStart = false): void { if (toStart) { this._en = this._sn; this._eo = this._so; } else { this._sn = this._en; this._so = this._eo; } }
  selectNode(n: MemoraNode): void {
    const p = this.around(n, 'selectNode');
    this._sn = this._en = p;
    this._so = indexOf(n);
    this._eo = this._so + 1;
  }
  selectNodeContents(n: MemoraNode): void {
    this.check(node(n, 'selectNodeContents'), 0, 'selectNodeContents');
    this._sn = this._en = n;
    this._so = 0;
    this._eo = lengthOf(n);
  }
  compareBoundaryPoints(how: number, other: MemoraRange): number {
    how = Number(how) & 0xffff;
    if (how > 3) fail("Failed to execute 'compareBoundaryPoints' on 'Range': The comparison method provided must be one of 'START_TO_START', 'START_TO_END', 'END_TO_END', or 'END_TO_START'.", 'NotSupportedError');
    if (!(other instanceof MemoraRange)) throw new TypeError("Failed to execute 'compareBoundaryPoints' on 'Range': parameter 2 is not of type 'Range'.");
    if (rootOf(this._sn) !== rootOf(other._sn)) fail("Failed to execute 'compareBoundaryPoints' on 'Range': The source range is in a different document than this range.", 'WrongDocumentError');
    const [an, ao] = how === 0 || how === 3 ? [this._sn, this._so] : [this._en, this._eo];
    const [bn, bo] = how === 0 || how === 1 ? [other._sn, other._so] : [other._en, other._eo];
    return compare(an, ao, bn, bo);
  }
  comparePoint(n: MemoraNode, offset: number): number {
    if (rootOf(node(n, 'comparePoint')) !== rootOf(this._sn)) fail("Failed to execute 'comparePoint' on 'Range': The node provided and the Range are not in the same tree.", 'WrongDocumentError');
    this.check(n, u32(offset), 'comparePoint');
    return compare(n, u32(offset), this._sn, this._so) < 0 ? -1 : compare(n, u32(offset), this._en, this._eo) > 0 ? 1 : 0;
  }
  isPointInRange(n: MemoraNode, offset: number): boolean {
    if (rootOf(node(n, 'isPointInRange')) !== rootOf(this._sn)) return false;
    this.check(n, u32(offset), 'isPointInRange');
    return compare(n, u32(offset), this._sn, this._so) >= 0 && compare(n, u32(offset), this._en, this._eo) <= 0;
  }
  intersectsNode(n: MemoraNode): boolean {
    if (rootOf(node(n, 'intersectsNode')) !== rootOf(this._sn)) return false;
    const p = n.parentNode;
    if (!p) return true;
    const at = indexOf(n);
    return compare(p, at, this._en, this._eo) < 0 && compare(p, at + 1, this._sn, this._so) > 0;
  }
  cloneRange(): MemoraRange {
    const copy = make(this as any, MemoraRange, this.document());
    copy._sn = this._sn; copy._so = this._so; copy._en = this._en; copy._eo = this._eo;
    return copy;
  }
  detach(): void { /* does nothing, as in the standard */ }
  toString(): string {
    const { _sn, _so, _en, _eo } = this;
    if (_sn === _en && isTextNode(_sn)) return (_sn as MemoraCharacterData)._data.slice(_so, _eo);
    let out = isTextNode(_sn) ? (_sn as MemoraCharacterData)._data.slice(_so) : '';
    for (const n of this.nodes()) if (isTextNode(n) && n !== _sn && n !== _en) out += (n as MemoraCharacterData)._data;
    return isTextNode(_en) ? out + (_en as MemoraCharacterData)._data.slice(0, _eo) : out;
  }

  private document(): MemoraDocument { return this._sn instanceof MemoraDocument ? this._sn : this._sn.ownerDocument!; }
  // Nodes wholly inside, in document order
  private *nodes(): IterableIterator<MemoraNode> {
    const { _sn, _so, _en, _eo } = this;
    const first = isText(_sn) ? following(_sn) : _sn._kids[_so] ?? following(_sn, false);
    const stop = isText(_en) ? _en : _en._kids[_eo] ?? following(_en, false);
    const done = stop && stop === _en ? _en : stop;
    if (first && done && compare(first, 0, done, 0) > 0) return;
    for (let n = first; n && n !== done; n = following(n)) yield n;
  }
  private contained(parent: MemoraNode): MemoraNode[] {
    return parent._kids.filter((k, i) => compare(parent, i, this._sn, this._so) >= 0 && compare(parent, i + 1, this._en, this._eo) <= 0);
  }

  private take(mode: 'extract' | 'clone'): MemoraFragment {
    const doc = this.document();
    const out = doc.createDocumentFragment();
    if (this.collapsed) return out;
    const { _sn, _so, _en, _eo } = this;
    const partial = (n: MemoraCharacterData, from: number, to: number) => {
      const copy: any = (n as any).cloneNode(false);
      copy._data = n._data.slice(from, to);
      if (mode === 'extract') n.replaceData(from, to - from, '');
      return copy;
    };
    if (_sn === _en && isText(_sn)) { insertNode(out, partial(_sn, _so, _eo)); return out; }
    const common = this.commonAncestorContainer;
    const childOf = (n: MemoraNode) => { let c = n; while (c.parentNode !== (common as any)) c = c.parentNode!; return c; };
    const firstPart = contains(_sn, _en) ? null : childOf(_sn);
    const lastPart = contains(_en, _sn) ? null : childOf(_en);
    const inside = this.contained(common);
    if (inside.some(n => n.nodeType === 10)) fail(`Failed to execute '${mode === 'extract' ? 'extractContents' : 'cloneContents'}' on 'Range': The Range contains a doctype.`, 'HierarchyRequestError');
    let [newNode, newOffset]: [MemoraNode, number] = [_sn, _so];
    if (!contains(_sn, _en)) {
      let reference = _sn;
      while (reference.parentNode && !contains(reference.parentNode, _en)) reference = reference.parentNode;
      newNode = reference.parentNode!;
      newOffset = indexOf(reference) + 1;
    }
    const part = (whole: MemoraNode, sn: MemoraNode, so: number, en: MemoraNode, eo: number) => {
      const copy = (whole as any).cloneNode(false);
      insertNode(out, copy);
      const sub = make(this as any, MemoraRange, doc);
      sub._sn = sn; sub._so = so; sub._en = en; sub._eo = eo;
      insertNode(copy, sub.take(mode));
    };
    if (firstPart && isText(firstPart)) insertNode(out, partial(_sn as MemoraCharacterData, _so, lengthOf(_sn)));
    else if (firstPart) part(firstPart, _sn, _so, firstPart, lengthOf(firstPart));
    for (const n of inside) insertNode(out, mode === 'extract' ? n : (n as any).cloneNode(true));
    if (lastPart && isText(lastPart)) insertNode(out, partial(_en as MemoraCharacterData, 0, _eo));
    else if (lastPart) part(lastPart, lastPart, 0, _en, _eo);
    if (mode === 'extract') { this._sn = this._en = newNode; this._so = this._eo = newOffset; }
    return out;
  }
  extractContents(): MemoraFragment { return this.take('extract'); }
  cloneContents(): MemoraFragment { return this.take('clone'); }
  deleteContents(): void {
    if (this.collapsed) return;
    const { _sn, _so, _en, _eo } = this;
    if (_sn === _en && isText(_sn)) { _sn.replaceData(_so, _eo - _so, ''); return; }
    const all = [...this.nodes()].filter(n => n !== _en && !contains(n, _en));
    const gone = all.filter(n => !all.includes(n.parentNode as any));
    let [newNode, newOffset]: [MemoraNode, number] = [_sn, _so];
    if (!contains(_sn, _en)) {
      let reference = _sn;
      while (reference.parentNode && !contains(reference.parentNode, _en)) reference = reference.parentNode;
      newNode = reference.parentNode!;
      newOffset = indexOf(reference) + 1;
    }
    if (isText(_sn)) _sn.replaceData(_so, lengthOf(_sn) - _so, '');
    for (const n of gone) if (n.parentNode) removeNode(n.parentNode, n);
    if (isText(_en)) _en.replaceData(0, _eo, '');
    this._sn = this._en = newNode;
    this._so = this._eo = newOffset;
  }
  insertNode(n: MemoraNode): void {
    node(n, 'insertNode');
    const { _sn, _so } = this;
    if (_sn.nodeType === 7 || _sn.nodeType === 8 || (isTextNode(_sn) && !_sn.parentNode) || _sn === n) fail("Failed to execute 'insertNode' on 'Range': This node type does not support this method.", 'HierarchyRequestError');
    let reference: MemoraNode | null = isTextNode(_sn) ? _sn : _sn._kids[_so] ?? null;
    const parent: MemoraNode = reference ? reference.parentNode! : _sn;
    checkInsert(parent, n, reference, 'insertNode');
    if (isTextNode(_sn)) reference = (_sn as any).splitText(_so);
    if (n === reference) reference = n.nextSibling;
    if (n.parentNode) removeNode(n.parentNode, n);
    const at = (reference ? indexOf(reference) : lengthOf(parent)) + (n.nodeType === 11 ? n._kids.length : 1);
    insertNode(parent, n, reference);
    if (this.collapsed) { this._en = parent; this._eo = at; }
  }
  surroundContents(parent: MemoraNode): void {
    node(parent, 'surroundContents');
    const partly = (from: MemoraNode, other: MemoraNode) => { for (let n: MemoraNode | null = from; n; n = n.parentNode) if (!isTextNode(n) && !contains(n, other)) return true; return false; };
    if (partly(this._sn, this._en) || partly(this._en, this._sn)) fail("Failed to execute 'surroundContents' on 'Range': The Range has partially selected a non-Text node.", 'InvalidStateError');
    if (parent.nodeType === 9 || parent.nodeType === 10 || parent.nodeType === 11) fail(`Failed to execute 'surroundContents' on 'Range': The node provided is of type '${parent.nodeName}'.`, 'InvalidNodeTypeError');
    const content = this.extractContents();
    while (parent._kids.length) removeNode(parent, parent._kids[0]);
    this.insertNode(parent);
    parent.appendChild(content);
    this.selectNode(parent);
  }
  createContextualFragment(html: string): MemoraFragment {
    if (!arguments.length) throw new TypeError("Failed to execute 'createContextualFragment' on 'Range': 1 argument required, but only 0 present.");
    const doc = this.document();
    const near = this._sn.nodeType === 1 ? (this._sn as MemoraElement) : isText(this._sn) ? this._sn.parentElement : null;
    const context = near && !(near.localName === 'html' && !doc._xml) ? near : doc.createElement('body');
    const holder = (context as any).cloneNode(false) as MemoraElement;
    const out = doc.createDocumentFragment();
    holder.innerHTML = String(html);
    const from = (holder.localName === 'template' ? holder.content : holder) as MemoraNode;
    insertNode(out, from.nodeType === 11 ? from : fragmentOf(doc, from));
    // Unlike those of innerHTML, its scripts run once inserted
    const realm = (doc as any)[REALM];
    if (realm) for (const s of out.querySelectorAll('script, link')) realm.unstarted.add(s);
    return out;
  }
  getBoundingClientRect(): any {
    const b = this.collapsed ? null : boxOf(this);
    const { x, y, width, height } = b ?? { x: 0, y: 0, width: 0, height: 0 };
    return { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height };
  }
  getClientRects(): any[] { const r = this.getBoundingClientRect(); return r.width || r.height ? [r] : []; }
}
for (const [k, value] of Object.entries(CONSTANTS)) Object.defineProperty(MemoraRange.prototype, k, { value, enumerable: true });

function fragmentOf(doc: MemoraDocument, from: MemoraNode): MemoraFragment {
  const f = doc.createDocumentFragment();
  for (const k of [...from._kids]) insertNode(f, k);
  return f;
}

// ---- Selection. One per document

export class MemoraSelection {
  readonly #document: MemoraDocument;
  #range: MemoraRange | null = null;
  #backwards = false;
  constructor(document: MemoraDocument) { this.#document = document; }
  // A range that left the document is not selected any more
  #now(): MemoraRange | null { const r = this.#range; return r && rootOf(r._sn) === this.#document ? r : (this.#range = null); }
  #set(range: MemoraRange | null, backwards = false): void {
    this.#range = range;
    this.#backwards = backwards;
    changed(this.#document);
  }
  get anchorNode(): MemoraNode | null { const r = this.#now(); return r && (this.#backwards ? r._en : r._sn); }
  get anchorOffset(): number { const r = this.#now(); return r ? (this.#backwards ? r._eo : r._so) : 0; }
  get focusNode(): MemoraNode | null { const r = this.#now(); return r && (this.#backwards ? r._sn : r._en); }
  get focusOffset(): number { const r = this.#now(); return r ? (this.#backwards ? r._so : r._eo) : 0; }
  get isCollapsed(): boolean { return this.#now()?.collapsed ?? true; }
  get rangeCount(): number { return this.#now() ? 1 : 0; }
  get type(): string { const r = this.#now(); return !r ? 'None' : r.collapsed ? 'Caret' : 'Range'; }
  get direction(): string { const r = this.#now(); return !r || r.collapsed ? 'none' : this.#backwards ? 'backward' : 'forward'; }
  getRangeAt(index: number): MemoraRange {
    const r = this.#now();
    return r && u32(index) === 0 ? r : fail(`Failed to execute 'getRangeAt' on 'Selection': ${u32(index)} is not a valid index.`, 'IndexSizeError');
  }
  addRange(range: MemoraRange): void {
    if (!(range instanceof MemoraRange)) throw new TypeError("Failed to execute 'addRange' on 'Selection': parameter 1 is not of type 'Range'.");
    if (rootOf(range._sn) !== this.#document || this.#now()) return;
    this.#set(range);
  }
  removeRange(range: MemoraRange): void {
    if (!(range instanceof MemoraRange)) throw new TypeError("Failed to execute 'removeRange' on 'Selection': parameter 1 is not of type 'Range'.");
    if (range !== this.#now()) fail("Failed to execute 'removeRange' on 'Selection': The given Range isn't in this Selection.", 'NotFoundError');
    this.#set(null);
  }
  removeAllRanges(): void { if (this.#range) this.#set(null); }
  empty(): void { this.removeAllRanges(); }
  collapse(n: MemoraNode | null, offset = 0): void {
    if (n === null || n === undefined) { this.removeAllRanges(); return; }
    if (!(n instanceof MemoraNode)) throw new TypeError("Failed to execute 'collapse' on 'Selection': parameter 1 is not of type 'Node'.");
    if (n.nodeType === 10) fail("Failed to execute 'collapse' on 'Selection': the node provided is a DocumentType.", 'InvalidNodeTypeError');
    if (u32(offset) > lengthOf(n)) fail(`Failed to execute 'collapse' on 'Selection': The offset ${u32(offset)} is larger than the node's length (${lengthOf(n)}).`, 'IndexSizeError');
    if (rootOf(n) !== this.#document) return;
    const range = this.#fresh();
    range.setStart(n, offset);
    range.collapse(true);
    this.#set(range);
  }
  setPosition(n: MemoraNode | null, offset = 0): void { this.collapse(n, offset); }
  #fresh(): MemoraRange { return make(this.#document, MemoraRange, this.#document); }
  #edge(start: boolean, method: string): void {
    const r = this.#now() ?? fail(`Failed to execute '${method}' on 'Selection': there is no selection.`, 'InvalidStateError');
    this.collapse(start ? r._sn : r._en, start ? r._so : r._eo);
  }
  collapseToStart(): void { this.#edge(true, 'collapseToStart'); }
  collapseToEnd(): void { this.#edge(false, 'collapseToEnd'); }
  extend(n: MemoraNode, offset = 0): void {
    if (!(n instanceof MemoraNode)) throw new TypeError("Failed to execute 'extend' on 'Selection': parameter 1 is not of type 'Node'.");
    if (rootOf(n) !== this.#document) return;
    if (!this.#now()) fail("Failed to execute 'extend' on 'Selection': This Selection object doesn't have any Ranges.", 'InvalidStateError');
    this.setBaseAndExtent(this.anchorNode!, this.anchorOffset, n, offset);
  }
  setBaseAndExtent(anchor: MemoraNode, anchorOffset: number, focus: MemoraNode, focusOffset: number): void {
    for (const [n, o] of [[anchor, anchorOffset], [focus, focusOffset]] as const) {
      if (!(n instanceof MemoraNode)) throw new TypeError("Failed to execute 'setBaseAndExtent' on 'Selection': parameter is not of type 'Node'.");
      if (n.nodeType === 10) fail("Failed to execute 'setBaseAndExtent' on 'Selection': the node provided is a DocumentType.", 'InvalidNodeTypeError');
      if (u32(o) > lengthOf(n)) fail(`Failed to execute 'setBaseAndExtent' on 'Selection': The offset ${u32(o)} is larger than the node's length (${lengthOf(n)}).`, 'IndexSizeError');
    }
    if (rootOf(anchor) !== this.#document || rootOf(focus) !== this.#document) return;
    const backwards = compare(anchor, u32(anchorOffset), focus, u32(focusOffset)) > 0;
    const range = this.#fresh();
    if (backwards) { range.setStart(focus, focusOffset); range.setEnd(anchor, anchorOffset); } else { range.setStart(anchor, anchorOffset); range.setEnd(focus, focusOffset); }
    this.#set(range, backwards);
  }
  selectAllChildren(n: MemoraNode): void {
    if (!(n instanceof MemoraNode)) throw new TypeError("Failed to execute 'selectAllChildren' on 'Selection': parameter 1 is not of type 'Node'.");
    if (n.nodeType === 10) fail("Failed to execute 'selectAllChildren' on 'Selection': the node provided is a DocumentType.", 'InvalidNodeTypeError');
    this.setBaseAndExtent(n, 0, n, isText(n) ? 0 : n._kids.length);
  }
  modify(): void { /* by words and lines: needs a layout of the text */ }
  containsNode(n: MemoraNode, partly = false): boolean {
    if (!(n instanceof MemoraNode)) throw new TypeError("Failed to execute 'containsNode' on 'Selection': parameter 1 is not of type 'Node'.");
    const r = this.#now();
    if (!r || rootOf(n) !== this.#document) return false;
    const start = compare(n, 0, r._sn, r._so);
    const end = compare(n, lengthOf(n), r._en, r._eo);
    return partly ? r.intersectsNode(n) : start >= 0 && end <= 0;
  }
  deleteFromDocument(): void { this.#now()?.deleteContents(); }
  toString(): string { return this.#now()?.toString() ?? ''; }
}

const selections = new WeakMap<MemoraDocument, MemoraSelection>();
export function selectionOf(doc: MemoraDocument): MemoraSelection {
  let own = selections.get(doc);
  if (!own) selections.set(doc, (own = make(doc, MemoraSelection, doc)));
  return own;
}
// "selectionchange", once for the changes of one task
const waiting = new WeakSet<MemoraDocument>();
function changed(doc: MemoraDocument): void {
  const realm = (doc as any)[REALM];
  if (!realm?.attached || waiting.has(doc)) return;
  waiting.add(doc);
  realm.host.task(() => { waiting.delete(doc); doc._emit({ type: 'selectionchange', target: doc, bubbles: false }); });
}
