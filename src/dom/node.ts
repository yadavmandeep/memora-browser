import type { StoredCookie } from '../network/cookie-jar.js';
import { NodeType, BoundingRect } from '../types/index.js';
import { eventPath, pathFor } from './event-path.js';
import { slotHooks } from './flat-tree.js';
import { attributeWritten, noticeAttribute, runHandler, type Handler } from './event-handlers.js';
import { sanitize } from './input-values.js';
import { radioGroupOf } from './form-owner.js';
import { HTML_NS, SVG_NS, XMLNS_NS, isAttributeName, isElementName, isXmlName, isCustomName, qualify, type QualifiedName } from './names.js';

export type EventCallback = (event: any) => void;

let fragmentParser: ((html: string, container: MemoraElement, context?: MemoraElement) => void) | null = null;
// Markup of XML documents (xml.ts)
let xmlWriter: { node(node: MemoraNode): string; children(el: MemoraElement): string } | null = null;
export function setXmlWriter(writer: typeof xmlWriter): void { xmlWriter = writer; }
// var: modules that import each other may set it before this line runs
var selectorEngine: {
  selectOne: (selector: string, root: MemoraNode) => MemoraElement | null;
  selectAll: (selector: string, root: MemoraNode) => MemoraElement[];
  // Tests one element without scanning the document
  matches?: (elem: MemoraElement, selector: string) => boolean;
} | null;

export function setFragmentParser(fn: (html: string, container: MemoraElement, context?: MemoraElement) => void): void {
  fragmentParser = fn;
}

export function setSelectorEngine(engine: {
  selectOne: (selector: string, root: MemoraNode) => MemoraElement | null;
  selectAll: (selector: string, root: MemoraNode) => MemoraElement[];
  // Tests one element without scanning the document
  matches?: (elem: MemoraElement, selector: string) => boolean;
}): void {
  selectorEngine = engine;
}

// Bumped on every tree or attribute change of any document: geometry caches (layout.ts) compare it
let mutationVersion = 0;
let geometryProvider: ((el: MemoraElement) => BoundingRect) | null = null;
export function setGeometryProvider(fn: (el: MemoraElement) => BoundingRect): void { geometryProvider = fn; }
export function domVersion(): number { return mutationVersion; }
// The same without the writes that change no answer of a selector. Pages write many attributes while they measure
let quietWrites = 0;
export function matchVersion(): number { return mutationVersion - quietWrites; }
// Without new nodes, texts and attributes only other pseudo-classes ask for: they change no answer of a selector that looks at an element and what it is in
let additions = 0;
export function steadyVersion(): number { return mutationVersion - quietWrites - additions; }
// Attributes no pseudo-class depends on: writing one changes what selectors match only if a selector names it
const PLAIN_ATTRIBUTE = /^(?:data-(?!memora).+|aria-.+|class|style|src|srcset|sizes|alt|title|target|rel|role|width|height|loading)$/;
// What the selectors of stylesheets ask for (filled by style.ts): class names in lower case, ids with their `#`, and the tests `[name…]` by
// the name of the attribute. `all`: some could not be told
export const asked = { classes: new Set<string>(), tests: new Map<string, Map<string, (el: MemoraElement) => boolean>>(), all: false };
const answers = (el: MemoraElement, key: string): string => { let out = ''; for (const test of asked.tests.get(key.slice(key.indexOf(':') + 1).toLowerCase())?.values() ?? []) out += test(el) ? 1 : 0; return out; };
const classNames = (value: string | null): Set<string> => new Set((value ?? '').toLowerCase().split(/[ \t\n\r\f]+/));
function sameNames(key: string, old: string | null, value: string | null): boolean {
  if (key === 'id') return !asked.classes.has(`#${(old ?? '').toLowerCase()}`) && !asked.classes.has(`#${(value ?? '').toLowerCase()}`);
  if (key !== 'class') return true;
  const before = classNames(old), after = classNames(value);
  for (const c of before) if (!after.has(c) && asked.classes.has(c)) return false;
  for (const c of after) if (!before.has(c) && asked.classes.has(c)) return false;
  return true;
}
// Counts a write of an attribute; `write` does it
function writeAttr(el: MemoraElement, key: string, old: string | null, value: string | null, write: () => void): void {
  const before = asked.all ? '' : answers(el, key);
  write();
  mutationVersion++;
  const same = !asked.all && answers(el, key) === before && sameNames(key, old, value);
  if (same && PLAIN_ATTRIBUTE.test(key)) quietWrites++;
  // :link is the only pseudo-class steady selectors have that asks for an attribute
  else if ((same && key !== 'href' && key !== 'xlink:href') || !el.isConnected) additions++;
}
// Bumped when nodes or the attributes that decide membership of a live collection change
let treeVersion = 0;
export function domTreeVersion(): number { return treeVersion; }
// Whether any document so far is in quirks mode (most processes never see one)
let quirks = false;
export function quirksSeen(el: MemoraElement): boolean { const realm = el[REALM]; return realm ? realm.quirks === true : quirks; }
export function setQuirks(doc: MemoraDocument): void { doc._quirks = quirks = true; const realm = doc[REALM]; if (realm) realm.quirks = true; }
export function bumpDomVersion(): void { mutationVersion++; }

// Elements of a document by id, class and name, in tree order. Pages ask the same few questions again and again; from the
// fourth one about an unchanged tree they are answered from here
class TreeIndex {
  public asked = 0;
  private filled = false;
  private readonly ids = new Map<string, MemoraElement[]>();
  private readonly classes = new Map<string, MemoraElement[]>();
  private readonly names = new Map<string, MemoraElement[]>();
  constructor(public readonly version: number) {}

  public fill(root: MemoraNode): this {
    if (this.filled) return this;
    this.filled = true;
    const add = (map: Map<string, MemoraElement[]>, key: string, el: MemoraElement) => { const list = map.get(key); if (!list) map.set(key, [el]); else if (list[list.length - 1] !== el) list.push(el); };
    const visit = (node: MemoraNode) => {
      for (const el of node._kids as MemoraElement[]) {
        if (el.nodeType !== 1) continue;
        const id = getAttr(el, 'id'), own = getAttr(el, 'class');
        if (id) add(this.ids, id, el);
        if (own) for (const c of own.split(/[ \t\n\r\f]+/)) if (c) add(this.classes, c, el);
        add(this.names, el.localName, el);
        visit(el);
      }
    };
    visit(root);
    return this;
  }
  public list(kind: '#' | '.' | '', key: string): readonly MemoraElement[] { return (kind === '#' ? this.ids : kind ? this.classes : this.names).get(key) ?? []; }
}
const indexes = new WeakMap<MemoraNode, TreeIndex>();
// null: not worth it (yet)
export function treeIndex(root: MemoraNode): TreeIndex | null {
  if (root.nodeType !== 9) return null;
  let index = indexes.get(root);
  if (index?.version !== treeVersion) indexes.set(root, (index = new TreeIndex(treeVersion)));
  return ++index.asked > 3 ? index.fill(root) : null;
}

// <base href>: asked for with every address of a page, and most pages have none
let basesMade = false;
export function baseHref(doc: MemoraNode): string | null {
  if (!basesMade) return null;
  const find = (node: MemoraNode): string | null => {
    for (const el of node._kids as MemoraElement[]) {
      if (el.nodeType !== 1) continue;
      const own = el.localName === 'base' && (el._ns === undefined || el._ns === HTML_NS) ? getAttr(el, 'href') : null;
      const found = own ?? find(el);
      if (found !== null) return found;
    }
    return null;
  };
  return find(doc);
}

// Custom element callbacks (custom-elements.ts); null until a page defines an element
export interface ElementReactions {
  // The element createElement() gives for a defined name; null: nothing is defined for it
  create(doc: MemoraDocument, ns: string | null, local: string, prefix: string | null, is: string | null, registry: any): MemoraElement | null;
  // A copy: it upgrades once the call that made it is over
  cloned(el: MemoraElement): void;
  inserted(node: MemoraNode): void;
  removed(node: MemoraNode, parent: MemoraNode): void;
  // By moveBefore(): it never left the document
  moved(node: MemoraNode, parent: MemoraNode): void;
  adopted(el: MemoraElement, from: MemoraDocument | null, to: MemoraDocument): void;
  attribute(el: MemoraElement, name: string, old: string | null, value: string | null, ns: string | null): void;
  // Around a DOM member called by page code: callbacks wait until it is done
  enter(): void;
  leave(): void;
}
let reactions: ElementReactions | null = null;
export function setElementReactions(r: ElementReactions): void { reactions = r; }
export const elementReactions = (): ElementReactions | null => reactions;
export function reacting<T>(fn: () => T): T {
  const r = reactions;
  if (!r) return fn();
  r.enter();
  try { return fn(); } finally { r.leave(); }
}
// The registries elements belong to (custom-elements.ts); undefined: that of their document
let registries: { of(node: MemoraNode): any; created(el: MemoraElement, doc: MemoraDocument, registry: any): void } | null = null;
export function setRegistryHooks(hooks: typeof registries): void { registries = hooks; }

// Which slot shows what (flat-tree.ts); null until an element gets a shadow root
export interface SlotHooks {
  inserted(parent: MemoraNode, child: MemoraNode): void;
  removed(parent: MemoraNode, child: MemoraNode): void;
  renamed(el: MemoraElement, attr: string, old: string | null, value: string | null): void;
}
let slots: SlotHooks | null = null;

// MutationObserver bookkeeping (mutation-observer.ts); null while no page observes anything
export interface MutationHooks {
  children(parent: MemoraNode, added: MemoraNode[], removed: MemoraNode[], prev: MemoraNode | null, next: MemoraNode | null): void;
  attribute(el: MemoraElement, name: string, old: string | null, ns: string | null): void;
  text(node: MemoraNode, old: string): void;
}
let mutations: MutationHooks | null = null;
export function setMutationHooks(hooks: MutationHooks | null): void { mutations = hooks; }

// Bumped when a <style> or stylesheet <link> changes, or enters or leaves a tree (style.ts)
let sheetVersion = 0;
export function styleSheetVersion(): number { return sheetVersion; }
// Rules of sheets are kept with their answers (style.ts), so those of the others stay
export function bumpStyleSheetVersion(): void { sheetVersion++; mutationVersion++; additions++; }
// Whether an element of this process ever had a shadow root
export const shadowsSeen = (): boolean => slots !== null;
// Whether there ever was an <iframe> or <frame>
let framed = false;
export const framesSeen = (): boolean => framed;
const isSheetElement = (node: MemoraNode): boolean => node.nodeType === 1 && ((node as MemoraElement).localName === 'style' || (node as MemoraElement).localName === 'link');
// Marks the way from a tree's root to its stylesheets, so that they are found without visiting every node
function sheetMoved(node: MemoraNode, parent: MemoraNode): void {
  sheetVersion++;
  node._hasSheet = true;
  for (let up: MemoraNode | null = parent; up && !up._hasSheet; up = up.parentNode) up._hasSheet = true;
}

// ---- Page realms (runtime/realm.ts)
// Every page has its own prototypes for DOM nodes and Web API objects, so a page patching one changes neither other
// pages nor the engine. They carry REALM, which leads from an object to its page. Documents parsed outside a page have
// no realm; their nodes use MemoraElement.prototype and so on.
export const REALM = Symbol('orbis.realm');
export interface ObjectRealm {
  // One of its documents is in quirks mode
  quirks?: boolean;
  // Creates an engine object with this page's prototype. (Changing prototypes afterwards is slow in V8: it stops
  // sharing hidden classes after a few hundred changes, and then every property access misses its cache)
  build<T>(Class: new (...args: any[]) => T, args: any[]): T;
  // Node list as the page sees it
  list<T>(items: T[]): T[];
  // Any other object handed to page code
  adopt<T>(value: T): T;
  // Moves a subtree without a realm here (nodes the embedding application created itself)
  place(root: MemoraNode): void;
  // An element got an id or a name: page code can use it as a variable
  name(el: MemoraElement): void;
  // An event of the engine as an instance of the page's class
  eventOf?: (plain: any) => any;
  // <script> and <link> elements made by script that have not been started yet
  readonly unstarted: Set<MemoraElement>;
  // Elements of another page came in
  allIndexes?(): void;
  // Starts those of them that are connected by now
  startConnected(): void;
  // Reports an error thrown by page code
  report(err: unknown): void;
  // Runs engine-driven page code (event listeners) under the page's time limit
  run<T>(fn: () => T): T | undefined;
}
// `new Class(...args)` in the realm of `owner`
export function make<T, A extends any[]>(owner: { readonly [REALM]?: ObjectRealm }, Class: new (...args: A) => T, ...args: A): T {
  const realm = owner[REALM];
  return realm ? realm.build(Class, args) : new Class(...args);
}

// ---- Tree and attribute primitives. DOM members use these, never `this.setAttribute()` or `this.appendChild()`: those
// may be page patches, which a browser's own members do not call either (a hook could recurse without end)
export function insertNode<T extends MemoraNode>(parent: MemoraNode, child: T, ref: MemoraNode | null = null): T {
  // Inserting a fragment inserts its children and leaves it empty
  if (child.nodeType === 11) {
    insertNodes(parent, child._kids, ref);
    return child;
  }
  const before = ref && ref.parentNode === (parent as any) ? ref : null;
  if ((child as MemoraNode) === before) return child;
  if (child.parentNode) removeNode(child.parentNode, child);
  mutations?.children(parent, [child], [], before ? before.previousSibling : parent.lastChild, before);
  link(parent, child, before);
  started(parent);
  return child;
}

// Inserts several nodes as one mutation
export function insertNodes(parent: MemoraNode, nodes: MemoraNode[], ref: MemoraNode | null = null): void {
  const all = nodes.flatMap(n => (n.nodeType === 11 ? n._kids : [n]));
  if (!all.length) return;
  for (const n of all) if (n.parentNode) removeNode(n.parentNode, n);
  const before = ref && ref.parentNode === (parent as any) ? ref : null;
  mutations?.children(parent, all, [], before ? before.previousSibling : parent.lastChild, before);
  for (const n of all) link(parent, n, before);
  started(parent);
}

// The document a node belongs to, without looking further than needed
export const documentOf = (node: MemoraNode): MemoraDocument | null => (node.nodeType === 9 ? node as MemoraDocument : node._creatorDocument ?? node.ownerDocument);
// Gives a subtree, with its shadow trees, to another document
export function adoptTree(node: MemoraNode, to: MemoraDocument): void {
  const from = node._creatorDocument ?? null;
  node._creatorDocument = to;
  if (node[REALM] !== to[REALM]) to[REALM]?.allIndexes?.();
  const el = node as MemoraElement;
  if (reactions && node.nodeType === 1) reactions.adopted(el, from, to);
  if (el._shadow) { if (from) el._shadow._creatorDocument ??= from; adoptTree(el._shadow, to); }
  if (el._content) adoptTree(el._content, inertDocument(to));
  for (const kid of node._kids) { if (from) kid._creatorDocument ??= from; adoptTree(kid, to); }
}
// A node that leaves its parent stays with the document
const settle = (parent: MemoraNode, child: MemoraNode): void => { child._creatorDocument ??= documentOf(parent) ?? undefined; };

function link(parent: MemoraNode, child: MemoraNode, before: MemoraNode | null): void {
  if (child._creatorDocument) { const doc = documentOf(parent); if (doc && doc !== child._creatorDocument) adoptTree(child, doc); }
  child.parentNode = parent as any;
  treeVersion++;
  // looked up after the removal: moving a node within its parent shifts the positions
  if (before) parent._kids.splice(parent._kids.indexOf(before), 0, child);
  else parent._kids.push(child);
  if (!child[REALM]) parent[REALM]?.place(child);
  if (arrived) arrived(parent, child);
  mutationVersion++;
  additions++;
  if (child._hasSheet || isSheetElement(child) || isSheetElement(parent)) sheetMoved(child, parent);
  slots?.inserted(parent, child);
  reactions?.inserted(child);
  disclosures?.arrived?.(child);
}

// `frame`: one that is to show something else
function started(parent: MemoraNode, frame = false): void {
  const realm = parent[REALM];
  if (frame) realm?.unstarted.add(parent as MemoraElement);
  if (realm?.unstarted.size) realm.startConnected();
}

// Ranges and node iterators (range.ts, traversal.ts): told before a node leaves its parent; null while there are none
let leaving: ((node: MemoraNode) => void) | null = null;
// ... and after one arrived
let arrived: ((parent: MemoraNode, child: MemoraNode) => void) | null = null;
export function setArrivedHook(fn: typeof arrived): void { arrived = fn; }
export function setLeavingHook(fn: typeof leaving): void { leaving = fn; }

// Popovers (popover.ts): one leaves its document, or its attribute was written; null until a page opens one
let popovers: ((node: MemoraNode, gone: boolean) => void) | null = null;
export function setPopoverHook(fn: typeof popovers): void { popovers = fn; }

// <details> (html-members.ts): its "open" or "name" was written, `was` what it held before, or it arrived in a tree
let disclosures: { written(el: MemoraElement, attr: string, was: string | null): void; arrived: ((node: MemoraNode) => void) | null } | null = null;
export function setDetailsHook(hook: typeof disclosures): void { disclosures = hook; }

// moveBefore(): to another place of the same tree, without leaving it. Frames, focus and dialogs stay as they are
export function moveNode(parent: MemoraNode, child: MemoraNode, before: MemoraNode | null): void {
  const from = child.parentNode as MemoraNode;
  const ref = before === child ? child.nextSibling : before;
  mutations?.children(from, [], [child], child.previousSibling, child.nextSibling);
  if (leaving) leaving(child);
  from._kids.splice(from._kids.indexOf(child), 1);
  mutations?.children(parent, [child], [], ref ? ref.previousSibling : parent.lastChild, ref);
  child.parentNode = parent as any;
  if (ref) parent._kids.splice(parent._kids.indexOf(ref), 0, child); else parent._kids.push(child);
  if (arrived) arrived(parent, child);
  treeVersion++;
  mutationVersion++;
  if (child._hasSheet || isSheetElement(from)) sheetVersion++;
  if (child._hasSheet || isSheetElement(child) || isSheetElement(parent)) sheetMoved(child, parent);
  slots?.removed(from, child);
  slots?.inserted(parent, child);
  reactions?.moved(child, from);
}

// Nothing in one is ever shown
const isFragment = (node: MemoraNode): boolean => node.nodeType === 11 && !(node as MemoraShadowRoot).host;
export function removeNode<T extends MemoraNode>(parent: MemoraNode | null, child: T): T {
  const idx = parent ? parent._kids.indexOf(child) : -1;
  if (idx !== -1) {
    mutations?.children(parent!, [], [child], parent!._kids[idx - 1] ?? null, parent!._kids[idx + 1] ?? null);
    if (leaving) leaving(child);
    popovers?.(child, true);
    settle(parent!, child);
    parent!._kids.splice(idx, 1);
    child.parentNode = null;
    treeVersion++;
    mutationVersion++;
    if (isFragment(parent!)) additions++;
    if (child._hasSheet || isSheetElement(parent!)) sheetVersion++;
    slots?.removed(parent!, child);
    reactions?.removed(child, parent!);
  }
  return child;
}

// Replaces every child as one mutation (innerHTML, textContent, replaceChildren)
export function replaceAll(parent: MemoraNode, nodes: MemoraNode[]): void {
  const all = nodes.flatMap(n => (n.nodeType === 11 ? n._kids : [n]));
  for (const n of all) if (n.parentNode && n.parentNode !== (parent as any)) removeNode(n.parentNode, n);
  const old = parent._kids;
  if (!old.length && !all.length) return;
  mutations?.children(parent, all, [...old], null, null);
  if (leaving) for (const child of old) leaving(child);
  if (popovers) for (const child of old) popovers(child, true);
  treeVersion++;
  for (const child of old) { settle(parent, child); child.parentNode = null; }
  parent._kids = [];
  mutationVersion++;
  if (isFragment(parent)) additions++;
  if (parent._hasSheet || isSheetElement(parent)) sheetVersion++;
  if (slots) for (const child of old) slots.removed(parent, child);
  if (reactions) for (const child of old) reactions.removed(child, parent);
  for (const n of all) link(parent, n, null);
  if (all.length) started(parent);
}

// Replaces one child by others as one mutation (replaceWith, replaceChild)
export function replaceNode(parent: MemoraNode, old: MemoraNode, nodes: MemoraNode[]): void {
  const all = nodes.flatMap(n => (n.nodeType === 11 ? n._kids : [n]));
  for (const n of all) if (n !== old && n.parentNode) removeNode(n.parentNode, n);
  const next = old.nextSibling;
  mutations?.children(parent, all, [old], old.previousSibling, next);
  if (leaving) leaving(old);
  popovers?.(old, true);
  treeVersion++;
  settle(parent, old);
  parent._kids.splice(parent._kids.indexOf(old), 1);
  old.parentNode = null;
  mutationVersion++;
  if (old._hasSheet || isSheetElement(parent)) sheetVersion++;
  slots?.removed(parent, old);
  if (!all.includes(old)) reactions?.removed(old, parent);
  for (const n of all) link(parent, n, next);
  if (all.length) started(parent);
}

// Attributes are kept by their qualified name. Only in HTML are they looked up without regard to case
const keyOf = (el: MemoraElement, name: string): string => (el._exact ? name : name.toLowerCase());
export function getAttr(el: MemoraElement, name: string): string | null {
  return el._attrs?.get(el._exact ? name : name.toLowerCase()) ?? null;
}

export function hasAttr(el: MemoraElement, name: string): boolean {
  return el._attrs?.has(el._exact ? name : name.toLowerCase()) ?? false;
}

const COLLECTED = /^(id|name|class|href|src|type|for)$/;
// `q`: given with a namespace. `fresh`: the parser has just made the element, so no answer about it was ever kept
export function setAttr(el: MemoraElement, name: string, value: string, q?: QualifiedName, fresh = false): void {
  const key = q ? q.name : keyOf(el, name);
  const old = reactions || mutations || slots ? el._attrs?.get(key) ?? null : null;
  const ns = q ? q.ns : el._attrNs?.get(key)?.ns ?? null;
  const typeWas = key === 'type' && typeChanged && el.localName === 'input' && el._attrs?.has('value') ? [getAttr(el, 'type') ?? '', el.value] : null;
  const details = disclosures && !ns && (key === 'open' || key === 'name') && el.localName === 'details' ? { was: el._attrs?.get(key) ?? null } : null;
  mutations?.attribute(el, key, old, ns);
  if (q?.ns && !el._attrs?.has(key)) (el._attrNs ??= new Map()).set(key, q);
  if (fresh) { (el._attrs ??= new Map()).set(key, String(value)); mutationVersion++; additions++; }
  else writeAttr(el, key, el._attrs?.get(key) ?? null, String(value), () => (el._attrs ??= new Map()).set(key, String(value)));
  if (COLLECTED.test(key)) treeVersion++;
  if (el._hasSheet && isSheetElement(el)) sheetVersion++;
  if (slots && (key === 'slot' || key === 'name') && !ns) slots.renamed(el, key, old, String(value));
  reactions?.attribute(el, key, old, String(value), ns);
  if (key === 'popover') popovers?.(el, false);
  if (details) disclosures!.written(el, key, details.was);
  if (typeWas) typeChanged!(el, typeWas[0], String(value), typeWas[1]);
  if (isHandlerName(key) && !ns) attributeWritten(el, key, String(value));
  if (key === 'src' || key === 'href' || key === 'srcdoc') started(el, key !== 'href' && (el.localName === 'iframe' || el.localName === 'frame'));
  if (key === 'id' || key === 'name') el[REALM]?.name(el);
}

export function removeAttr(el: MemoraElement, name: string, exact = false): void {
  const key = exact ? name : keyOf(el, name);
  if (!el._attrs?.has(key)) return;
  const old = el._attrs.get(key)!;
  const ns = el._attrNs?.get(key)?.ns ?? null;
  mutations?.attribute(el, key, old, ns);
  const node = el._attrNodes?.get(key);
  if (node) { node.detach(old); el._attrNodes!.delete(key); }
  writeAttr(el, key, old, null, () => el._attrs!.delete(key));
  el._attrNs?.delete(key);
  if (COLLECTED.test(key)) treeVersion++;
  if (el._hasSheet && isSheetElement(el)) sheetVersion++;
  if (slots && (key === 'slot' || key === 'name') && !ns) slots.renamed(el, key, old, null);
  reactions?.attribute(el, key, old, null, ns);
  if (isHandlerName(key) && !ns) attributeWritten(el, key, null);
  if (key === 'popover') popovers?.(el, false);
  if (key === 'open' && !ns && el.localName === 'details') disclosures?.written(el, key, old);
}
// "on..."
const isHandlerName = (name: string): boolean => name.charCodeAt(0) === 111 && name.charCodeAt(1) === 110;

// The qualified name an attribute with this namespace and local name has on the element
export function attrKeyNS(el: MemoraElement, ns: string | null, local: string): string | null {
  const wanted = ns || null;
  if (!el._attrs) return null;
  if (el._attrNs) for (const [key, q] of el._attrNs) if (q.local === local && q.ns === wanted) return key;
  return wanted === null && el._attrs.has(local) && !el._attrNs?.has(local) ? local : null;
}

// For nodes of a tree: cheaper than instanceof, in code that visits every node
export function isElement(node: MemoraNode | null | undefined): node is MemoraElement {
  if (!node) return false;
  const t = node.nodeType;
  return t === 1 || t === 9 || t === 11;
}
// Elements only: documents and fragments share the MemoraElement class but are not tags
export function isTag(node: MemoraNode): node is MemoraElement {
  return node.nodeType === 1;
}
export function isText(node: MemoraNode | null | undefined): node is MemoraTextNode {
  return !!node && node.nodeType === 3;
}
export function textOf(node: MemoraNode): string {
  if (!isElement(node)) return (node as MemoraTextNode)._data ?? '';
  let text = '';
  const kids = node._kids;
  for (let i = 0; i < kids.length; i++) {
    const kid = kids[i];
    const t = kid.nodeType;
    if (t === 3 || t === 4) text += (kid as MemoraTextNode)._data;
    else if (t === 1) text += textOf(kid);
  }
  return text;
}

// instanceof on the Memora classes asks what the object is, not which prototypes it has: nodes of a page have the
// page's own
const isNode = (o: any): o is MemoraNode => typeof o === 'object' && o !== null && MemoraNode.isNode(o);

// Markup with shadow trees as <template shadowrootmode>, for copies of a page (innerHTML itself leaves them out)
let serializeShadows = false;
export function withShadowRoots<T>(fn: () => T): T {
  serializeShadows = true;
  try { return fn(); } finally { serializeShadows = false; }
}
// The tag a shadow tree is written as
export function shadowTag(root: MemoraShadowRoot): string {
  const more = (root.delegatesFocus ? ' shadowrootdelegatesfocus=""' : '') + (root.serializable ? ' shadowrootserializable=""' : '') + (root.slotAssignment === 'manual' ? ' shadowrootslotassignment="manual"' : '')
    + (root.clonable ? ' shadowrootclonable=""' : '') + (registries && registries.of(root) !== registries.of(root.host) ? ' shadowrootcustomelementregistry=""' : '');
  return `<template shadowrootmode="${root.mode}"${more}>`;
}
// Which shadow trees getHTML() writes out; undefined: none
let wantedShadows: ((root: MemoraShadowRoot) => boolean) | undefined;
export function markupWith(node: MemoraElement, which: (root: MemoraShadowRoot) => boolean): string {
  const before = wantedShadows;
  wantedShadows = which;
  try { return node._content && !isForeign(node) ? markupOf(node._content) : shadowOf(node) + markupOf(node); } finally { wantedShadows = before; }
}
const shadowOf = (node: MemoraElement): string => (node._shadow && wantedShadows?.(node._shadow) ? `${shadowTag(node._shadow)}${markupOf(node._shadow)}</template>` : '');

const notNode = (method: string, n: number) => new TypeError(`Failed to execute '${method}' on 'Node': parameter ${n} is not of type 'Node'.`);

// Whether `child` may become a child of `parent` (DOM Standard, "ensure pre-insertion validity"). `replaced`: a child that leaves for it
export function checkInsert(parent: MemoraNode, child: any, ref: MemoraNode | null, method: string, replaced: MemoraNode | null = null): void {
  if (!isNode(child)) throw notNode(method, 1);
  const refuse = (why: string, name = 'HierarchyRequestError') => { throw new DOMException(`Failed to execute '${method}' on 'Node': ${why}`, name); };
  const node = child as MemoraNode;
  const type = parent.nodeType;
  if (type !== 1 && type !== 9 && type !== 11) refuse('This node type does not support this method.');
  // Only a node with children, or the host of a tree this is in, can contain the parent
  if (node === parent || node._kids.length || (node as MemoraElement)._shadow || (node as MemoraElement)._content) {
    for (let up: any = parent; up; up = up.parentNode ?? up.host ?? up._templateOf) if (up === node) refuse('The new child element contains the parent.');
  }
  if (ref && ref.parentNode !== (parent as any)) refuse('The node before which the new node is to be inserted is not a child of this node.', 'NotFoundError');
  const kind = node.nodeType;
  if (kind === 9 || kind === 2) refuse(`Nodes of type '${node.nodeName}' may not be inserted inside nodes of type '${parent.nodeName}'.`);
  if (type !== 9) { if (kind === 10) refuse(`Nodes of type '${node.nodeName}' may not be inserted inside nodes of type '${parent.nodeName}'.`); return; }
  // A document has at most one element, after at most one doctype, and no text
  const incoming = kind === 11 ? node._kids : [node];
  if (incoming.some(n => n.nodeType === 3 || n.nodeType === 4)) refuse(`Nodes of type '#text' may not be inserted inside nodes of type '#document'.`);
  const others = parent._kids.filter(n => n !== replaced && (kind === 11 || replaced || n !== node));
  const at = ref ? parent._kids.indexOf(ref) : replaced ? parent._kids.indexOf(replaced) : parent._kids.length;
  const elements = incoming.filter(n => n.nodeType === 1).length;
  if (elements > 1 || (elements && others.some(n => n.nodeType === 1))) refuse('Only one element on document allowed.');
  if (elements && parent._kids.some((n, i) => n.nodeType === 10 && i >= at && n !== replaced)) refuse('Cannot insert an element before a doctype.');
  if (kind === 10) {
    if (others.some(n => n.nodeType === 10)) refuse('Only one doctype on document allowed.');
    if (parent._kids.some((n, i) => n.nodeType === 1 && i < at)) refuse('Cannot insert a doctype after the document element.');
  }
}

// Elements that load something once they are in the document
const STARTED = new Set(['script', 'link', 'iframe', 'frame']);

export abstract class MemoraNode {
  readonly #node = true;
  static isNode(o: object): boolean { return #node in o; }
  static [Symbol.hasInstance](o: any): boolean { return isNode(o); }
  declare readonly [REALM]?: ObjectRealm;
  public abstract nodeType: NodeType;
  public parentNode: MemoraElement | null = null;
  // Children, for engine code: a plain array, which V8 handles much faster than a page's NodeList
  public _kids: MemoraNode[] = [];
  // Set on stylesheet elements and their ancestors
  declare _hasSheet?: boolean;
  // MutationObserver registrations of this node
  declare _observers?: any[];

  // The same children for pages. The first read turns the array into the page's live NodeList, which then stays
  public get childNodes(): MemoraNode[] {
    const realm = this[REALM];
    return realm ? (this._kids = realm.list(this._kids)) : this._kids;
  }

  public abstract get textContent(): string;
  public abstract set textContent(val: string);

  public appendChild<T extends MemoraNode>(child: T): T {
    checkInsert(this, child, null, 'appendChild');
    return insertNode(this, child);
  }

  public removeChild<T extends MemoraNode>(child: T): T {
    if (!isNode(child)) throw notNode('removeChild', 1);
    if ((child as MemoraNode).parentNode !== (this as any)) throw new DOMException("Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node.", 'NotFoundError');
    return removeNode(this, child);
  }

  public insertBefore<T extends MemoraNode>(newChild: T, refChild: MemoraNode | null): T {
    if (arguments.length < 2) throw new TypeError(`Failed to execute 'insertBefore' on 'Node': 2 arguments required, but only ${arguments.length} present.`);
    if (refChild !== null && refChild !== undefined && !isNode(refChild)) throw notNode('insertBefore', 2);
    checkInsert(this, newChild, refChild ?? null, 'insertBefore');
    // Before itself: where it is
    return insertNode(this, newChild, refChild === (newChild as MemoraNode) ? newChild.nextSibling : refChild ?? null);
  }

  // ---- Standard DOM traversal surface (what real-world scripts and Playwright expect)
  static readonly ELEMENT_NODE = 1;
  static readonly TEXT_NODE = 3;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;
  // Instance-visible constants live on the prototype (defined below the class), not as
  // per-node fields: a page has thousands of nodes
  declare readonly ELEMENT_NODE: 1;
  declare readonly TEXT_NODE: 3;
  declare readonly COMMENT_NODE: 8;
  declare readonly DOCUMENT_NODE: 9;
  declare readonly DOCUMENT_FRAGMENT_NODE: 11;

  public abstract get nodeName(): string;

  public get nodeValue(): string | null {
    return null;
  }

  public set nodeValue(_val: string | null) { /* only text, comments, processing instructions and attributes have one */ }

  public get parentElement(): MemoraElement | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  // Document that created this node (document.createElement / createTextNode): ownerDocument stays
  // set while the node is detached, as in browsers
  public _creatorDocument?: MemoraDocument;

  public get ownerDocument(): MemoraDocument | null {
    if (this instanceof MemoraDocument) return null;
    const cur = this.composedRoot();
    return cur instanceof MemoraDocument ? cur : (cur._creatorDocument ?? this._creatorDocument ?? null);
  }

  public get isConnected(): boolean {
    return this.composedRoot() instanceof MemoraDocument;
  }

  // Topmost ancestor, going from a shadow root on to its host
  private composedRoot(): MemoraNode {
    let cur: MemoraNode = this;
    for (;;) {
      const up: MemoraNode | null = cur.parentNode ?? (cur instanceof MemoraShadowRoot ? cur.host : null);
      if (!up) return cur;
      cur = up;
    }
  }

  public getRootNode(options?: { composed?: boolean }): MemoraNode {
    if (options?.composed) return this.composedRoot();
    let cur: MemoraNode = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }

  public get firstChild(): MemoraNode | null {
    return this._kids[0] ?? null;
  }

  public get lastChild(): MemoraNode | null {
    return this._kids[this._kids.length - 1] ?? null;
  }

  public get nextSibling(): MemoraNode | null {
    const sibs = this.parentNode?._kids;
    return sibs ? sibs[sibs.indexOf(this) + 1] ?? null : null;
  }

  public get previousSibling(): MemoraNode | null {
    const sibs = this.parentNode?._kids;
    return sibs ? sibs[sibs.indexOf(this) - 1] ?? null : null;
  }

  public get nextElementSibling(): MemoraElement | null {
    let n = this.nextSibling;
    while (n && n.nodeType !== 1) n = n.nextSibling;
    return n as MemoraElement | null;
  }

  public get previousElementSibling(): MemoraElement | null {
    let n = this.previousSibling;
    while (n && n.nodeType !== 1) n = n.previousSibling;
    return n as MemoraElement | null;
  }

  public hasChildNodes(): boolean {
    return this._kids.length > 0;
  }

  public contains(other: MemoraNode | null): boolean {
    let cur: MemoraNode | null = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

for (const [name, value] of Object.entries({ ELEMENT_NODE: 1, ATTRIBUTE_NODE: 2, TEXT_NODE: 3, CDATA_SECTION_NODE: 4, ENTITY_REFERENCE_NODE: 5, ENTITY_NODE: 6,
  PROCESSING_INSTRUCTION_NODE: 7, COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_TYPE_NODE: 10, DOCUMENT_FRAGMENT_NODE: 11, NOTATION_NODE: 12,
  DOCUMENT_POSITION_DISCONNECTED: 1, DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4,
  DOCUMENT_POSITION_CONTAINS: 8, DOCUMENT_POSITION_CONTAINED_BY: 16, DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC: 32 })) {
  Object.defineProperty(MemoraNode.prototype, name, { value, enumerable: true, configurable: true, writable: false });
}

// Text of a text or comment node changed. `at`, `gone`: where, and how many characters were replaced (for ranges)
export function setData(node: MemoraCharacterData, value: string, at = 0, gone = node._data.length): void {
  mutations?.text(node, node._data);
  if (edited) edited(node, at, gone, value.length - node._data.length + gone);
  node._data = value;
  mutationVersion++;
  additions++;
  if (node.parentNode && isSheetElement(node.parentNode)) sheetVersion++;
}
let edited: ((node: MemoraNode, at: number, gone: number, added: number) => void) | null = null;
export function setEditedHook(fn: typeof edited): void { edited = fn; }

const u32 = (v: unknown): number => Number(v) >>> 0;
export abstract class MemoraCharacterData extends MemoraNode {
  public _data: string;
  constructor(data: string) {
    super();
    this._data = String(data);
  }
  public get data(): string { return this._data; }
  public set data(val: string) { setData(this, val === null ? '' : String(val)); }
  public get length(): number { return this._data.length; }
  public get textContent(): string { return this._data; }
  public set textContent(val: string) { setData(this, val === null || val === undefined ? '' : String(val)); }
  public get nodeValue(): string | null { return this._data; }
  public set nodeValue(val: string | null) { setData(this, val === null || val === undefined ? '' : String(val)); }

  public substringData(offset: number, count: number): string {
    this.check('substringData', arguments, 2, offset);
    return this._data.substr(u32(offset), u32(count));
  }
  public appendData(data: string): void {
    this.check('appendData', arguments, 1, 0);
    setData(this, this._data + String(data), this._data.length, 0);
  }
  public insertData(offset: number, data: string): void {
    this.check('insertData', arguments, 2, offset);
    this.splice(u32(offset), 0, String(data));
  }
  public deleteData(offset: number, count: number): void {
    this.check('deleteData', arguments, 2, offset);
    this.splice(u32(offset), u32(count), '');
  }
  public replaceData(offset: number, count: number, data: string): void {
    this.check('replaceData', arguments, 3, offset);
    this.splice(u32(offset), u32(count), String(data));
  }
  private splice(at: number, count: number, text: string): void {
    const gone = Math.min(count, this._data.length - at);
    setData(this, this._data.slice(0, at) + text + this._data.slice(at + gone), at, gone);
  }
  private check(method: string, given: IArguments, wanted: number, offset: number): void {
    if (given.length < wanted) throw new TypeError(`Failed to execute '${method}' on 'CharacterData': ${wanted} argument${wanted > 1 ? 's' : ''} required, but only ${given.length} present.`);
    if (u32(offset) > this._data.length) throw new DOMException(`Failed to execute '${method}' on 'CharacterData': The offset ${u32(offset)} is greater than the node's length (${this._data.length}).`, 'IndexSizeError');
  }
}

export class MemoraTextNode extends MemoraCharacterData {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && (o.nodeType === 3 || o.nodeType === 4); }
  public nodeType: NodeType = 3;
  public get nodeName(): string { return '#text'; }

  // With the text nodes right before and after it
  public get wholeText(): string {
    const siblings = this.parentNode?._kids;
    if (!siblings) return this._data;
    let from = siblings.indexOf(this);
    let to = from + 1;
    while (from > 0 && isText(siblings[from - 1])) from--;
    while (to < siblings.length && isText(siblings[to])) to++;
    return siblings.slice(from, to).map(n => (n as MemoraTextNode)._data).join('');
  }
}

// <![CDATA[...]]> of XML documents
export class MemoraCDataSection extends MemoraTextNode {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 4; }
  public nodeType: NodeType = 4;
  public get nodeName(): string { return '#cdata-section'; }
}

export class MemoraCommentNode extends MemoraCharacterData {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 8; }
  public nodeType: NodeType = 8;
  public get nodeName(): string { return '#comment'; }
}

export class MemoraProcessingInstruction extends MemoraCharacterData {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 7; }
  public nodeType: NodeType = 7;
  constructor(public readonly target: string, data: string) { super(data); }
  public get nodeName(): string { return this.target; }

  // Attributes written in its data (<?name a="1"?>). Data of any other form has none
  private get pairs(): Map<string, string> { return pseudoAttributes(this._data); }
  private write(pairs: Map<string, string>): void {
    setData(this, [...pairs].map(([k, v]) => `${k}="${v.replace(/[&"<>]/g, c => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]!)}"`).join(' '));
  }
  public hasAttributes(): boolean { return this.pairs.size > 0; }
  public getAttributeNames(): string[] { return [...this.pairs.keys()]; }
  public getAttribute(name: string): string | null { return this.pairs.get(String(name)) ?? null; }
  public hasAttribute(name: string): boolean { return this.pairs.has(String(name)); }
  public setAttribute(name: string, value: string): void {
    const key = this.nameOf(name, 'setAttribute'), text = String(value);
    if (!XML_TEXT.test(text)) throw new DOMException("Failed to execute 'setAttribute' on 'ProcessingInstruction': The value has characters that are not allowed.", 'InvalidCharacterError');
    this.write(this.pairs.set(key, text));
  }
  public removeAttribute(name: string): void { const { pairs } = this; if (pairs.delete(String(name))) this.write(pairs); }
  public toggleAttribute(name: string, force?: boolean): boolean {
    const key = this.nameOf(name, 'toggleAttribute'), { pairs } = this;
    const has = pairs.has(key), wanted = force === undefined ? !has : !!force;
    if (wanted === has) return has;
    if (wanted) pairs.set(key, ''); else pairs.delete(key);
    this.write(pairs);
    return wanted;
  }
  private nameOf(name: string, method: string): string {
    if (!isXmlName(String(name))) throw new DOMException(`Failed to execute '${method}' on 'ProcessingInstruction': '${name}' is not a valid attribute name.`, 'InvalidCharacterError');
    return String(name);
  }
}
const XML_TEXT = /^[\t\n\r\u{20}-\u{d7ff}\u{e000}-\u{fffd}\u{10000}-\u{10ffff}]*$/u;
const XML_NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function pseudoAttributes(data: string): Map<string, string> {
  const out = new Map<string, string>(), none = new Map<string, string>();
  const pair = /[ \t\r\n]*([^ \t\r\n="'<>&]+)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')(?=[ \t\r\n]|$)/y;
  let at = 0;
  for (let m; (m = pair.exec(data)); at = pair.lastIndex) {
    const [, name] = m;
    let bad = !isXmlName(name) || out.has(name);
    const value = (m[2] ?? m[3]).replace(/&(?:#(\d+);|#x([\da-fA-F]+);|(\w+);)?/g, (_, dec, hex, named) => {
      const code = dec ? parseInt(dec, 10) : hex ? parseInt(hex, 16) : NaN;
      const text = named ? XML_NAMED[named] : code <= 0x10ffff ? String.fromCodePoint(code) : undefined;
      if (text === undefined || !XML_TEXT.test(text)) { bad = true; return ''; }
      return text;
    });
    if (bad || !XML_TEXT.test(value)) return none;
    out.set(name, value);
  }
  return /^[ \t\r\n]*$/.test(data.slice(at)) ? out : none;
}

export class MemoraDocumentType extends MemoraNode {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 10; }
  public nodeType: NodeType = 10;
  constructor(public readonly name: string, public readonly publicId = '', public readonly systemId = '') { super(); }
  public get nodeName(): string { return this.name; }
  public get textContent(): string { return null as any; }
  public set textContent(_v: string) { /* has none */ }
}

// Parses markup into detached nodes, complete before any of them enters a document
// Custom elements in it (custom-elements.ts). `context`: the node the markup is for
let parsedHook: ((nodes: MemoraNode[], context: MemoraNode | null, html: string) => void) | null = null;
export function setParsedHook(fn: typeof parsedHook): void { parsedHook = fn; }
export function parseNodes(html: string, owner: MemoraNode, context: MemoraElement | null = owner as MemoraElement, around: MemoraNode = owner): MemoraNode[] {
  if (!fragmentParser) return [];
  const holder = make(owner, MemoraFragment);
  holder._creatorDocument = owner instanceof MemoraDocument ? owner : owner.ownerDocument ?? undefined;
  fragmentParser(html, holder, context && context.nodeType === 1 ? context : undefined);
  const nodes = holder._kids;
  parsedHook?.(nodes, around, html);
  for (const node of nodes) { node.parentNode = null; node._creatorDocument = holder._creatorDocument; }
  return nodes;
}

interface ListenerOptions { capture?: boolean; once?: boolean; passive?: boolean; signal?: AbortSignal }
interface Listener { fn: EventCallback | { handleEvent(event: any): void }; capture: boolean; once: boolean; passive?: boolean; removed?: boolean; handler?: Handler }

// document.open() starts with a page nobody listens to
export function forgetListeners(node: MemoraElement): void {
  for (const list of node._listeners?.values() ?? []) for (const l of list) l.removed = true;
  node._listeners = undefined;
  node._handlers = undefined;
}

// Runs this node's listeners for an event; the on<type> handler goes with the bubbling ones
function markupOf(node: MemoraElement): string {
  // Raw-text elements serialize their text as-is (HTML serialization algorithm): CSS like
  // `a > b` or JS like `x && y` must not come back entity-escaped
  const raw = !isForeign(node) && RAW_TEXT_ELEMENTS.has(node.localName);
  let out = '';
  for (const child of node._kids) {
    switch (child.nodeType) {
      case 1: out += wantedShadows ? htmlOf(child as MemoraElement) : (child as MemoraElement).outerHTML; break;
      case 3: out += raw ? (child as MemoraTextNode)._data : escapeHtml((child as MemoraTextNode)._data); break;
      case 4: out += (child as MemoraTextNode)._data; break;
      case 7: out += `<?${child.nodeName} ${(child as MemoraProcessingInstruction)._data}>`; break;
      case 8: out += `<!--${(child as MemoraCommentNode)._data}-->`; break;
    }
  }
  return out;
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr', 'basefont', 'bgsound', 'frame', 'keygen', 'param']);
// Markup for page code: controls as the HTML said, not with what was entered since. The engine's own markup has the latter
let asWritten = false;
export function writtenMarkup(fn: () => string): string {
  const before = asWritten;
  asWritten = true;
  try { return fn(); } finally { asWritten = before; }
}
function writtenAttrs(el: MemoraElement): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of el._attrs!) { const first = HELD.test(k) ? heldBefore?.(el, k) : v; if (first !== null) out.push([k, first ?? v]); }
  for (const k of ['value', 'checked', 'selected']) if (!el._attrs!.has(k)) { const first = heldBefore?.(el, k); if (first !== null && first !== undefined) out.push([k, first]); }
  return out;
}
function htmlOf(el: MemoraElement): string {
  const foreign = isForeign(el);
  const name = el._prefix && foreign ? `${el._prefix}:${el.localName}` : el.localName;
  let out = `<${name}`;
  // What document.createElement(name, { is }) was given
  if (el._is && !el._attrs?.has('is')) out += ` is="${escapeAttr(el._is)}"`;
  if (el._attrs) for (const [k, v] of asWritten && /^(input|option)$/.test(el.localName) ? writtenAttrs(el) : el._attrs) out += ` ${k}="${escapeAttr(v)}"`;
  return !foreign && VOID_ELEMENTS.has(name) ? `${out}>` : `${out}>${wantedShadows ? markupWith(el, wantedShadows) : el.innerHTML}</${name}>`;
}

// Attribute and property of an event's handler. The prefixed events are the only ones with capitals
const handlerName = (type: string): string => (type.startsWith('webkit') ? `on${type.toLowerCase()}` : `on${type}`);
// window.event is the `event` of this object of the page's window (v8-sandbox.ts). Listeners in shadow trees do not get it
// Listeners that could hold up scrolling cannot, on what scrolls the whole page, unless they ask to
const SCROLLS = /^(touchstart|touchmove|wheel|mousewheel)$/;
const scrollsPage = (node: MemoraNode): boolean => { const doc = node.nodeType === 9 ? null : node.ownerDocument; return !doc ? node.nodeType === 9 : node === doc.documentElement || node === doc.body; };
const windowOf = (node: MemoraNode): any => ((node.nodeType === 9 ? node : node.ownerDocument) as any)?.__window;
function inShadowTree(node: MemoraNode): boolean {
  if (!(node[REALM] as any)?.hasShadow) return false;
  let top: MemoraNode = node;
  while (top.parentNode) top = top.parentNode;
  return top.nodeType === 11 && !!(top as any).host;
}

function invoke(node: MemoraElement, event: any, capture: boolean): void {
  const failed = (err: unknown) => {
    const realm = node[REALM];
    if (realm) realm.report(err); else console.error(`[MemoraDOM] Error in ${event.type} listener:`, err);
  };
  if (!capture && node._attrs) noticeAttribute(node, event.type, handlerName(event.type));
  const list = node._listeners?.get(event.type);
  if (!list) return;
  for (const l of list.slice()) {
    if (l.capture !== capture || l.removed || event.__immediateStopped) continue;
    if (l.once) node.removeEventListener(event.type, l.fn, l.capture);
    if (l.passive) event.__passive = true;
    try {
      if (l.handler) runHandler(node, event, l.handler);
      else if (typeof l.fn === 'function') l.fn.call(node, event);
      else if (typeof l.fn.handleEvent === 'function') l.fn.handleEvent(event);
      else throw new TypeError('EventListener.handleEvent is not a function');
    } catch (err) { failed(err); }
    if (l.passive) event.__passive = false;
  }
}

// What a person's input does to a control. Frameworks (React) shadow `value` on the element to see writes by page
// code, and take a value written through that property for their own: engine input must not go through it
export function writeValue(el: MemoraElement, value: string): void { VALUE.set!.call(el, value); }
export const readValue = (el: MemoraElement): string => VALUE.get!.call(el);

// Whether an event can reach a listener. Entering the page costs a timer thread, and most of the engine's events reach nobody
export function hears(target: MemoraElement, event: { type: string; bubbles?: boolean; target?: any }): boolean {
  const property = handlerName(event.type);
  const path = eventPath(target, event) ?? [];
  if (!path.length) return false;
  for (const { node } of path) {
    if (node._listeners?.get(event.type)?.length) return true;
    if ((node === target || event.bubbles !== false) && node._attrs?.has(property)) return true;
  }
  const top: any = path[path.length - 1].node;
  return top.nodeType === 9 && event.type !== 'load' && !!top.__window && (event.bubbles !== false ? top.__windowHears?.(event.type) !== false : top.__window.captures?.(event.type));
}

// SVG, MathML and other elements that are not HTML
export const isForeign = (el: MemoraElement): boolean => el._ns !== undefined && el._ns !== HTML_NS;

export function templateContent(el: MemoraElement): MemoraFragment {
  if (!el._content) {
    el._content = make(el, MemoraFragment);
    const doc = el.ownerDocument;
    if (doc) el._content._creatorDocument = inertDocument(doc);
    Object.defineProperty(el._content, '_templateOf', { value: el });
  }
  return el._content;
}

export class MemoraElement extends MemoraNode {
  // Documents and fragments are elements too in this class tree
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && isElement(o); }
  public nodeType: NodeType = 1;
  // Lowercase element name (HTML parser normalises case). Internal code compares against this.
  public localName: string;
  // Attribute names are taken as they are written: the element is not HTML, or its document is XML
  declare _exact?: boolean;
  // Attributes with a namespace, by qualified name
  declare _attrNs?: Map<string, QualifiedName>;
  // Attr objects page code has seen
  declare _attrNodes?: Map<string, MemoraAttr>;
  // Attribute map, allocated on first write/access (many elements have no attributes)
  public _attrs?: Map<string, string>;

  // Internal attribute store (name -> value, insertion order). Engine code uses this.
  public get attributeMap(): Map<string, string> {
    return (this._attrs ??= new Map());
  }

  // DOM `element.attributes`: a NamedNodeMap view (length, [i], item(), getNamedItem(), iterates Attr
  // objects) as page scripts and tools such as Playwright's trace snapshotter expect it.
  public _attrView?: any;
  public get attributes(): any {
    if (this.nodeType !== 1) return undefined;
    return (this._attrView ??= make(this, MemoraNamedNodeMap, this));
  }

  // Created on first addEventListener (most elements never get a listener)
  public _listeners?: Map<string, Listener[]>;
  // Of on<type> properties and attributes, by event type
  declare _handlers?: Map<string, Handler>;
  private _layoutBox?: BoundingRect;

  // Synthetic layout box estimate for agentic interaction (allocated on first use)
  public get layoutBox(): BoundingRect {
    return (this._layoutBox ??= { x: 0, y: 0, width: 100, height: 30 });
  }

  public set layoutBox(box: BoundingRect) {
    this._layoutBox = box;
  }

  constructor(tagName: string) {
    super();
    const name = this.localName = tagName.toLowerCase();
    if (name === 'iframe' || name === 'frame') framed = true;
    if (this.localName === 'base') basesMade = true;
  }

  public get nodeName(): string {
    return this.localName.startsWith('#') ? this.localName : this.tagName;
  }

  // Uppercase for HTML elements of HTML documents
  public get tagName(): string {
    const { prefix, localName } = this;
    const name = prefix ? `${prefix}:${localName}` : localName;
    return isForeign(this) || (this._exact && this.ownerDocument?._xml) ? name : name.toUpperCase();
  }

  // Given to createElementNS() or found by the parser; undefined for HTML
  public declare _ns?: string;
  public declare _prefix?: string;
  public get prefix(): string | null { return this._prefix ?? null; }
  public get namespaceURI(): string | null {
    if (this._ns !== undefined) return this._ns || null;
    return this.localName.startsWith('#') ? null : HTML_NS;
  }
  public _shadow?: MemoraShadowRoot;
  // Custom elements: their state, the name of a customized built-in, a registry that is not that of the document
  declare _ce?: any;
  declare _is?: string;
  declare _registry?: any;
  // null for closed roots, as in browsers
  public get shadowRoot(): MemoraShadowRoot | null {
    return this._shadow?.mode === 'open' ? this._shadow : null;
  }

  // Shadow trees are kept apart from the page's own tree: its selectors and text do not include them. What a person
  // sees does (flat-tree.ts)
  public attachShadow(init: ShadowInit): MemoraShadowRoot { return attachShadowTo(this, init); }

  // <template>.content: its markup, outside the page's tree
  public _content?: MemoraFragment;
  public get content(): any {
    if (this.localName === 'template') return templateContent(this);
    return this.localName === 'meta' ? getAttr(this, 'content') ?? '' : undefined;
  }
  public set content(value: any) {
    if (this.localName === 'meta') setAttr(this, 'content', String(value));
  }

  public get children(): MemoraElement[] {
    return this._kids.filter((c): c is MemoraElement => c.nodeType === 1);
  }

  public get childElementCount(): number {
    let n = 0;
    for (const c of this._kids) if (c.nodeType === 1) n++;
    return n;
  }

  public get firstElementChild(): MemoraElement | null {
    return this._kids.find(isTag) ?? null;
  }

  public get lastElementChild(): MemoraElement | null {
    for (let i = this._kids.length - 1; i >= 0; i--) if (isTag(this._kids[i])) return this._kids[i] as MemoraElement;
    return null;
  }

  public getAttributeNames(): string[] {
    return this._attrs ? Array.from(this._attrs.keys()) : [];
  }

  public matches(selector: string): boolean {
    if (selectorEngine?.matches) return selectorEngine.matches(this, selector);
    const root = this.getRootNode();
    return root instanceof MemoraElement && root.querySelectorAll(selector).includes(this);
  }

  public closest(selector: string): MemoraElement | null {
    let cur: MemoraElement | null = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  public get id(): string {
    return getAttr(this, 'id') || '';
  }

  public set id(val: string) {
    setAttr(this, 'id', val);
  }

  public get className(): string {
    return getAttr(this, 'class') || '';
  }

  public set className(val: string) {
    setAttr(this, 'class', val);
  }

  public _classList?: MemoraTokenList;
  public get classList(): MemoraTokenList {
    return (this._classList ??= tokenList(this, 'class'));
  }
  // As in browsers: assigning a string sets the attribute
  public set classList(val: any) {
    setAttr(this, 'class', String(val));
  }

  public getAttribute(name: string): string | null {
    return getAttr(this, typeof name === 'string' ? name : String(name));
  }

  public setAttribute(name: string, value: string): void {
    if (arguments.length < 2) throw new TypeError(`Failed to execute 'setAttribute' on 'Element': 2 arguments required, but only ${arguments.length} present.`);
    name = String(name);
    if (!isAttributeName(name)) throw new DOMException(`Failed to execute 'setAttribute' on 'Element': '${name}' is not a valid attribute name.`, 'InvalidCharacterError');
    value = String(value);
    const held = HELD.test(name) && !this._exact ? name.toLowerCase() : '';
    if (held && writeHeld(this, held, value)) return;
    setAttr(this, name, value);
    if (held === 'checked' || held === 'selected') onlyOne(this);
  }

  public hasAttribute(name: string): boolean {
    return hasAttr(this, String(name));
  }

  public removeAttribute(name: string): void {
    name = String(name);
    if (HELD.test(name) && !this._exact && writeHeld(this, name.toLowerCase(), null)) return;
    removeAttr(this, name);
  }

  public get textContent(): string {
    return textOf(this);
  }

  public set textContent(val: string) {
    replaceAll(this, val !== null && val !== undefined && val !== '' ? [make(this, MemoraTextNode, String(val))] : []);
  }

  // ParentNode.append / prepend: nodes or strings (strings become text nodes)
  public append(...nodes: Array<MemoraNode | string>): void {
    insertNodes(this, nodes.map(n => (n instanceof MemoraNode ? n : make(this, MemoraTextNode, String(n)))));
  }

  public prepend(...nodes: Array<MemoraNode | string>): void {
    const list = nodes.map(n => (n instanceof MemoraNode ? n : make(this, MemoraTextNode, String(n))));
    insertNodes(this, list, this._kids.find(k => !list.includes(k)) ?? null);
  }

  public get innerHTML(): string {
    if (this._exact && this.ownerDocument?._xml) return xmlWriter!.children(this);
    if (this._content) return this._content.innerHTML;
    if (serializeShadows && this._shadow) return `${shadowTag(this._shadow)}${this._shadow.innerHTML}</template>${markupOf(this)}`;
    return markupOf(this);
  }

  public set innerHTML(html: string) {
    const nodes = parseNodes(html === null ? '' : String(html), this, (this as any).host ?? this, this._content ?? this);
    replaceAll(this.localName === 'template' && !isForeign(this) ? this.content : this, nodes);
  }

  public insertAdjacentHTML(position: string, html: string): void {
    this.insertAdjacentNodes('insertAdjacentHTML', position, parent => {
      if (parent.nodeType === 9 || !parent) throw new DOMException("Failed to execute 'insertAdjacentHTML' on 'Element': The element has no parent.", 'NoModificationAllowedError');
      return parseNodes(String(html), this, parent.localName === 'html' ? null : parent, parent);
    });
  }

  public insertAdjacentElement(position: string, element: MemoraElement): MemoraElement | null {
    if (!isNode(element) || element.nodeType !== 1) throw new TypeError("Failed to execute 'insertAdjacentElement' on 'Element': parameter 2 is not of type 'Element'.");
    return this.insertAdjacentNodes('insertAdjacentElement', position, () => [element]) ? element : null;
  }

  public insertAdjacentText(position: string, text: string): void {
    this.insertAdjacentNodes('insertAdjacentText', position, () => [make(this, MemoraTextNode, String(text))]);
  }

  private insertAdjacentNodes(method: string, position: string, make: (parent: MemoraElement) => MemoraNode[]): boolean {
    const where = String(position).toLowerCase();
    const inside = where === 'afterbegin' || where === 'beforeend';
    if (!inside && where !== 'beforebegin' && where !== 'afterend') {
      throw new DOMException(`Failed to execute '${method}' on 'Element': The value provided ('${position}') is not one of 'beforeBegin', 'afterBegin', 'beforeEnd', or 'afterEnd'.`, 'SyntaxError');
    }
    const parent = inside ? this : this.parentNode;
    if (!parent) {
      if (method === 'insertAdjacentHTML') throw new DOMException("Failed to execute 'insertAdjacentHTML' on 'Element': The element has no parent.", 'NoModificationAllowedError');
      return false;
    }
    const nodes = make(parent);
    const before = where === 'beforebegin' ? this : where === 'afterbegin' ? this.firstChild : where === 'afterend' ? this.nextSibling : null;
    for (const n of nodes) checkInsert(parent, n, before, method);
    insertNodes(parent, nodes, before);
    return true;
  }

  public get outerHTML(): string { return this._exact && this.ownerDocument?._xml ? xmlWriter!.node(this) : htmlOf(this); }

  // The element is replaced by what the markup says
  public set outerHTML(html: string) {
    const parent = this.parentNode;
    if (!parent) return;
    if (parent.nodeType === 9) throw new DOMException("Failed to set the 'outerHTML' property on 'Element': This element's parent is of type '#document', which is not an element node.", 'NoModificationAllowedError');
    replaceNode(parent, this, parseNodes(html === null ? '' : String(html), this, parent, parent));
  }

  // <input type=file>: the selected files (WHATWG File objects), set by setInputFiles / DataTransfer
  public _files?: File[];

  public get isFileInput(): boolean {
    return this.localName === 'input' && (getAttr(this, 'type') || '').toLowerCase() === 'file';
  }

  // FileList-like: indexable, length, item(i), iterable. null for anything but a file input.
  public get files(): (File[] & { item(i: number): File | null }) | null {
    if (!this.isFileInput) return null;
    const list = [...(this._files ?? [])] as File[] & { item(i: number): File | null };
    Object.defineProperty(list, 'item', { value: (i: number) => list[i] ?? null, enumerable: false });
    return list;
  }

  public set files(list: ArrayLike<File> | null) {
    if (!this.isFileInput) return;
    this._files = list ? Array.from(list) : [];
  }

  public get value(): string {
    if (this.isFileInput) {
      // Browsers expose only a fake path to the first file
      const first = this._files?.[0];
      return first ? `C:\\fakepath\\${first.name}` : '';
    }
    if (this.localName === 'select') {
      const opt = this.selectedOption();
      return opt ? opt.value : '';
    }
    if (this.localName === 'option') {
      const v = getAttr(this, 'value');
      return v !== null ? v : this.textContent.replace(/\s+/g, ' ').trim();
    }
    // HTML "default/on" value mode: a checkbox or radio without a value attribute has the value "on"
    if (this.localName === 'input' && /^(checkbox|radio)$/i.test(getAttr(this, 'type') || '')) {
      const v = getAttr(this, 'value');
      return v !== null ? v : 'on';
    }
    const own = getAttr(this, 'value');
    if (this.localName === 'input') return sanitize(typeOfInput(this), own ?? '', name => (name === 'value' ? initialValue(this) : getAttr(this, name)));
    return own ?? (this.localName === 'textarea' ? this.textContent.replace(/\r\n?/g, '\n') : '');
  }

  public set value(val: string) {
    if (this.isFileInput) {
      // Only clearing is allowed on a file input (as in browsers)
      if (String(val) === '') this._files = [];
      return;
    }
    if (this.localName === 'select') {
      const target = String(val);
      const match = optionsOf(this).find(o => o.value === target);
      choose(this, match ? [match] : []);
      return;
    }
    // Buttons, hidden fields, boxes and options: the value is the attribute and nothing else
    if (this.localName === 'textarea' || (this.localName === 'input' && !/^(hidden|submit|image|reset|button|checkbox|radio)$/.test(typeOfInput(this)))) dirty?.(this, 'value', true);
    setAttr(this, 'value', val);
  }

  // <select>: the selected <option> (the first one when none is marked, as browsers do for single selects)
  private selectedOption(): MemoraElement | null {
    return chosenOptions(this)[0] ?? null;
  }

  // HTMLOptionElement.text (whitespace collapsed) / HTMLAnchorElement.text etc. (textContent)
  public get text(): string {
    return this.localName === 'option' ? optionText(this).replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '') : this.textContent;
  }

  public set text(val: string) {
    this.textContent = String(val);
  }

  // HTMLOptionElement.label: the label attribute, else the option's text
  public get label(): string {
    const l = getAttr(this, 'label');
    return l !== null ? l : this.localName === 'option' ? this.text : '';
  }

  // HTMLOptionElement.index: position among its <select>'s options
  public get index(): number {
    if (this.localName !== 'option') return -1;
    const select = selectOf(this);
    return select ? optionsOf(select).indexOf(this) : 0;
  }

  public get options(): MemoraElement[] {
    return this.localName === 'select' ? optionsOf(this) : this.localName === 'datalist' ? this.querySelectorAll('option') : [];
  }

  public get selectedIndex(): number {
    if (this.localName !== 'select') return -1;
    const opt = this.selectedOption();
    return opt ? optionsOf(this).indexOf(opt) : -1;
  }

  public set selectedIndex(i: number) {
    if (this.localName !== 'select') return;
    choose(this, optionsOf(this).slice(i, i < 0 ? 0 : i + 1));
  }

  public getBoundingClientRect(): BoundingRect {
    // An explicitly assigned box wins; otherwise the estimated layout (dom/layout.ts) when installed
    if (this._layoutBox || !geometryProvider) return { ...this.layoutBox };
    return geometryProvider(this);
  }

  // EventTarget implementation
  public addEventListener(type: string, listener: EventCallback | { handleEvent(event: any): void } | null, options?: boolean | ListenerOptions): void {
    if (arguments.length < 2) throw new TypeError(`Failed to execute 'addEventListener' on 'EventTarget': 2 arguments required, but only ${arguments.length} present.`);
    listener ??= null;
    if (typeof listener !== 'function' && typeof listener !== 'object') throw new TypeError("Failed to execute 'addEventListener' on 'EventTarget': parameter 2 is not of type 'Object'.");
    const o: ListenerOptions = typeof options === 'object' && options ? options : { capture: !!options };
    const capture = !!o.capture, once = !!o.once, asked = o.passive;
    const { signal } = o;
    if (signal === null) throw new TypeError("Failed to execute 'addEventListener' on 'EventTarget': member signal is not of type 'AbortSignal'.");
    // Pages ask this way which options there are
    if (!listener || signal?.aborted) return;
    type = String(type);
    if (this._attrs) noticeAttribute(this, type, handlerName(type));
    const map = (this._listeners ??= new Map());
    const list = map.get(type);
    if (list?.some((l: Listener) => l.fn === listener && l.capture === capture)) return;
    const entry: Listener = { fn: listener, capture, once };
    if (asked === undefined ? SCROLLS.test(type) && scrollsPage(this) : asked) entry.passive = true;
    // A new array: a dispatch that is running keeps its own
    map.set(type, list ? [...list, entry] : [entry]);
    signal?.addEventListener('abort', () => this.removeEventListener(type, listener, capture));
  }

  public removeEventListener(type: string, listener: EventCallback | { handleEvent(event: any): void } | null, options?: boolean | { capture?: boolean }): void {
    type = String(type);
    const list = this._listeners?.get(type);
    const capture = typeof options === 'object' && options ? !!options.capture : !!options;
    const i = list ? list.findIndex(l => l.fn === listener && l.capture === capture) : -1;
    if (i >= 0) { list![i].removed = true; this._listeners!.set(type, list!.filter((_l, j) => j !== i)); }
  }

  public dispatchEvent(event: any): boolean {
    if (event === null || typeof event !== 'object' || !('type' in event)) throw new TypeError("Failed to execute 'dispatchEvent' on 'EventTarget': parameter 1 is not of type 'Event'.");
    if (event.__dispatching || event.__blank) throw new DOMException(`Failed to execute 'dispatchEvent' on 'EventTarget': The event is ${event.__blank ? 'not initialized' : 'already being dispatched'}.`, 'InvalidStateError');
    if (typeof event.preventDefault !== 'function') {
      event.defaultPrevented = event.defaultPrevented || false;
      event.preventDefault = function () { if (this.cancelable !== false && !this.__passive) this.defaultPrevented = true; };
      event.stopPropagation = function () { this.__stopped = true; };
      event.stopImmediatePropagation = function () { this.__stopped = this.__immediateStopped = true; };
    }
    // An event page code dispatches again starts over
    if (event.isTrusted === false && event.target !== this) event.target = this;
    const target = event.target ?? this;
    const { relatedTarget } = event;
    // Null: the event would come from and go to the same element, seen from outside
    const path = eventPath(this, event);
    if (!path) return !event.defaultPrevented;
    const top: any = path[path.length - 1].node;
    // Then the window, except for "load"
    const win = top.nodeType === 9 && event.type !== 'load' ? top.__window : undefined;
    // For composedPath()
    if (this[REALM]) {
      Object.defineProperty(event, '__path', { get: () => pathFor(path, event.currentTarget), configurable: true, enumerable: false });
      if (win && '__toWindow' in event) event.__toWindow = true;
    }
    const slot = windowOf(this);
    const outer = slot?.event;
    const enter = (step: { node: MemoraElement; target: any; related: any }) => {
      if (slot) slot.event = inShadowTree(step.node) ? undefined : event;
      if (step.target !== event.target && step.node !== this) event.target = step.target;
      if (step.related !== event.relatedTarget) event.relatedTarget = step.related;
      event.currentTarget = step.node;
      event.eventPhase = step.node === step.target ? 2 : event.eventPhase === 2 ? 3 : event.eventPhase;
    };
    const outside = path[path.length - 1];
    const hidden = (n: any) => MemoraNode.isNode(n ?? {}) && n.getRootNode() instanceof MemoraShadowRoot;
    const clear = hidden(outside.target) || hidden(outside.related);
    const toWindow = (capture: boolean) => {
      event.target = outside.target;
      if (relatedTarget) event.relatedTarget = outside.related;
      win(event, capture);
    };
    if ('__dispatching' in event) event.__dispatching = true;
    event.eventPhase = 1;
    if (win?.captures(event.type) && !event.__stopped) toWindow(true);
    for (let i = path.length - 1; i > 0 && !event.__stopped; i--) {
      if (!path[i].node._listeners?.has(event.type)) continue;
      event.eventPhase = 1;
      enter(path[i]);
      invoke(path[i].node, event, true);
    }
    if (!event.__stopped) {
      event.target = target;
      if (relatedTarget) event.relatedTarget = path[0].related;
      event.currentTarget = this;
      event.eventPhase = 2;
      if (slot) slot.event = inShadowTree(this) ? undefined : event;
      invoke(this, event, true);
      if (!event.__stopped) invoke(this, event, false);
    }
    for (let i = 1; i < path.length && !event.__stopped; i++) {
      event.eventPhase = 3;
      enter(path[i]);
      // An event that does not bubble still reaches the hosts of the shadow trees it is in
      if (event.bubbles !== false || event.eventPhase === 2) invoke(path[i].node, event, false);
    }
    if (win && event.bubbles !== false && !event.__stopped) { event.eventPhase = 3; toWindow(false); }
    if (slot) slot.event = outer;
    if ('__dispatching' in event) {
      event.__dispatching = event.__stopped = event.__immediateStopped = false;
      event.currentTarget = null;
      event.eventPhase = 0;
      // Nothing of a shadow tree is left in the event
      if (clear) { event.target = null; if (relatedTarget !== undefined) event.relatedTarget = null; } else {
        if (outside.target !== target) event.target = outside.target;
        if (relatedTarget) event.relatedTarget = outside.related;
      }
    } else if (event.__stopped) event.__stopped = event.__immediateStopped = false;
    return !event.defaultPrevented;
  }

  // dispatchEvent for the engine itself (a click, typed text): page listeners get the page's time limit
  public _emit(event: any): boolean {
    const realm = this[REALM];
    if (!realm) return this.dispatchEvent(event);
    if (!hears(this, event)) return !event.defaultPrevented;
    if (realm.eventOf && Object.getPrototypeOf(event) === Object.prototype) event = realm.eventOf(event);
    realm.run(() => this.dispatchEvent(event));
    return !event.defaultPrevented;
  }

  // Returns false when a listener called preventDefault()
  public click(): boolean {
    return this._emit({
      type: 'click',
      target: this,
      currentTarget: this,
      bubbles: true,
      cancelable: true,
      composed: true,
      defaultPrevented: false,
    });
  }

  public focus(): void {
    this._emit({
      type: 'focus',
      target: this,
      currentTarget: this,
      bubbles: false,
    });
  }

  // Selector matching hooks (delegated to css-select adapter)
  public querySelector(selector: string): MemoraElement | null {
    if (!selectorEngine) return null;
    return selectorEngine.selectOne(selector, this);
  }

  public querySelectorAll(selector: string): MemoraElement[] {
    if (!selectorEngine) return [];
    return selectorEngine.selectAll(selector, this);
  }
}

// ---- Attributes that also hold the state of a control
const HELD = /^(value|checked|selected)$/i;
// Page code writes such an attribute (null: removes it). True when the control keeps its state: a user or a script changed it
function writeHeld(el: MemoraElement, name: string, value: string | null): boolean {
  const before = heldBefore?.(el, name) ?? null;
  if (!written?.(el, name, value)) return false;
  if (value === null && before === null) return true;
  mutations?.attribute(el, name, before, null);
  mutationVersion++;
  reactions?.attribute(el, name, before, value, null);
  return true;
}
// An option or radio button was selected by its attribute: the others are no longer
function onlyOne(el: MemoraElement): void {
  if (!hasAttr(el, el.localName === 'option' ? 'selected' : 'checked')) return;
  if (el.localName === 'option') {
    const select = selectOf(el);
    if (!select) return;
    emptied.delete(select);
    if (!hasAttr(select, 'multiple')) for (const o of optionsOf(select)) if (o !== el) dropState(o, 'selected');
  } else if (el.localName === 'input' && typeOfInput(el) === 'radio') for (const o of radioGroupOf(el)) if (o !== el) dropState(o, 'checked');
}
// Takes the state away; the attribute as the page wrote it stays known
export function dropState(el: MemoraElement, name: 'checked' | 'selected'): void {
  if (!hasAttr(el, name)) return;
  // As in Chrome: a radio button another one switched off counts as changed, an option does not
  dirty?.(el, name, name === 'checked');
  removeAttr(el, name);
}

// The select an option belongs to, and its list of options
export function selectOf(option: MemoraNode): MemoraElement | null {
  let grouped = false;
  for (let p: any = option.parentNode; p; p = p.parentNode) {
    switch (p.localName) {
      case 'select': return p;
      case 'option': case 'hr': case 'datalist': return null;
      case 'optgroup': if (grouped) return null; grouped = true;
    }
  }
  return null;
}
export const optionsOf = (select: MemoraElement): MemoraElement[] => select.querySelectorAll('option').filter(o => o.parentNode === select || selectOf(o) === select);

// Called before the state of a control changes, for form.reset() (engine/activation.ts)
// The text of an option: without that of scripts in it
const optionText = (el: MemoraNode): string => (el as any).querySelector?.('script') ? el._kids.map(c => (c.nodeType === 3 || c.nodeType === 4 ? c.textContent : c.nodeType === 1 && ((c as MemoraElement).localName !== 'script' || ![HTML_NS, SVG_NS].includes((c as MemoraElement).namespaceURI!)) ? optionText(c) : '')).join('') : el.textContent;

// ---- Which options of a <select> are chosen. Those marked with the attribute; without a mark a drop-down shows the first
// one a user could choose, unless page code chose none
const emptied = new WeakMap<MemoraElement, MemoraElement[]>();
const isOff = (o: MemoraElement) => hasAttr(o, 'disabled') || (o.parentNode?.localName === 'optgroup' && hasAttr(o.parentNode, 'disabled'));
export function chosenOptions(select: MemoraElement): MemoraElement[] {
  const options = optionsOf(select);
  const marked = options.filter(o => hasAttr(o, 'selected'));
  if (hasAttr(select, 'multiple')) return marked;
  if (marked.length) return marked.slice(-1);
  const none = emptied.get(select);
  if (Number(getAttr(select, 'size')) > 1 || (none && none.length === options.length && none.every((o, i) => o === options[i]))) return [];
  const first = options.find(o => !isOff(o));
  return first ? [first] : [];
}
export function choose(select: MemoraElement, wanted: MemoraElement[]): void {
  const options = [...optionsOf(select)];
  for (const o of options) {
    if (!wanted.includes(o)) { dropState(o, 'selected'); continue; }
    dirty?.(o, 'selected', true);
    if (!hasAttr(o, 'selected')) setAttr(o, 'selected', '');
  }
  if (wanted.length) emptied.delete(select); else emptied.set(select, options);
  mutationVersion++;
}
export function forgetChoice(select: MemoraElement): void { emptied.delete(select); mutationVersion++; }

// <input type> changed: what the field holds goes with it as far as the new type has a value of its own
let typeChanged: ((el: MemoraElement, from: string, to: string, value: string) => void) | undefined;
export function setTypeHook(fn: typeof typeChanged): void { typeChanged = fn; }

let initialValue: (el: MemoraElement) => string | null = el => getAttr(el, 'value');
const typeOfInput = (el: MemoraElement) => (getAttr(el, 'type') ?? '').toLowerCase();
// `own`: the control itself was changed, not just another one of its group
let dirty: ((el: MemoraElement, attr: string, own: boolean) => void) | undefined;
let written: ((el: MemoraElement, attr: string, value: string | null) => boolean) | undefined;
let heldBefore: ((el: MemoraElement, attr: string) => string | null) | undefined;
export function setDirtyHooks(onDirty: typeof dirty, onWritten: typeof written, first: NonNullable<typeof heldBefore>): void { dirty = onDirty; written = onWritten; heldBefore = first; initialValue = el => first(el, 'value'); }

const VALUE = Object.getOwnPropertyDescriptor(MemoraElement.prototype, 'value')!;

// The element with the focus, inside shadow trees too (document.activeElement stops at the host), else <body>
export function focusedElement(doc: MemoraDocument): MemoraElement | null {
  const a = (doc as any).__memoraActive as MemoraElement | undefined;
  return a && a.isConnected && a.ownerDocument === doc ? a : doc.body;
}

function elementById(root: MemoraNode, id: string): MemoraElement | null {
  // Tree walk instead of a "#id" selector: ids may contain characters that are not valid CSS
  const wanted = String(id);
  if (!wanted) return null;
  const index = treeIndex(root);
  if (index) return index.list('#', wanted)[0] ?? null;
  const stack: MemoraNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node !== root && node.nodeType === 1 && getAttr(node as MemoraElement, 'id') === wanted) return node as MemoraElement;
    const kids = node._kids;
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return null;
}

export class MemoraFragment extends MemoraElement {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 11; }
  public nodeType: NodeType = 11;
  constructor() { super('#document-fragment'); }
  public get nodeName(): string { return '#document-fragment'; }
  public getElementById(id: string): MemoraElement | null { return elementById(this, id); }
}

export interface ShadowInit {
  mode: 'open' | 'closed'; delegatesFocus?: boolean; slotAssignment?: 'named' | 'manual'; clonable?: boolean; serializable?: boolean; customElementRegistry?: any;
}
// Whether the definition of an element rules out a shadow root (custom-elements.ts)
let noShadow: (el: MemoraElement) => boolean = () => false;
let readyForInternals: (el: MemoraElement) => boolean = () => false;
export function setShadowRules(refuses: typeof noShadow, ready: typeof readyForInternals): void { noShadow = refuses; readyForInternals = ready; }
export function attachShadowTo(host: MemoraElement, init: ShadowInit, declared = false): MemoraShadowRoot {
  const { mode, slotAssignment = 'named' } = init ?? {};
  if (mode !== 'open' && mode !== 'closed') throw new TypeError("Failed to execute 'attachShadow' on 'Element': Failed to read the 'mode' property from 'ShadowRootInit': " + (mode === undefined ? 'Required member is undefined.' : `The provided value '${mode}' is not a valid enum value of type ShadowRootMode.`));
  if (slotAssignment !== 'named' && slotAssignment !== 'manual') throw new TypeError(`Failed to execute 'attachShadow' on 'Element': Failed to read the 'slotAssignment' property from 'ShadowRootInit': The provided value '${slotAssignment}' is not a valid enum value of type SlotAssignmentMode.`);
  const refuse = (why: string) => { throw new DOMException(`Failed to execute 'attachShadow' on 'Element': ${why}`, 'NotSupportedError'); };
  if (host.nodeType !== 1 || isForeign(host) || (!SHADOW_HOSTS.has(host.localName) && !isCustomName(host.localName))) refuse('This element does not support attachShadow');
  if (noShadow(host)) refuse('attachShadow() is disabled by disabledFeatures static field.');
  const own = host._shadow;
  if (own) {
    if (declared || !own._declared || own.mode !== mode) refuse('Shadow root cannot be created on a host which already hosts a shadow tree.');
    replaceAll(own, []);
    own._declared = false;
    return own;
  }
  ((host[REALM] ?? host.getRootNode()) as { hasShadow?: boolean }).hasShadow = true;
  slots = slotHooks;
  mutationVersion++;
  const root = make(host, MemoraShadowRoot, host, mode);
  root._creatorDocument = host.ownerDocument ?? undefined;
  root.delegatesFocus = !!init.delegatesFocus;
  root.slotAssignment = slotAssignment;
  root.clonable = !!init.clonable;
  root.serializable = !!init.serializable;
  if (declared) root._declared = true;
  if (declared || readyForInternals(host)) root._forInternals = true;
  if (init.customElementRegistry !== undefined || host._registry !== undefined) registries?.created(root, documentOf(host)!, init.customElementRegistry);
  return (host._shadow = root);
}

const SHADOW_HOSTS = new Set(['article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span']);

export class MemoraShadowRoot extends MemoraFragment {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 11 && (o as any).host !== undefined; }
  public delegatesFocus = false;
  public slotAssignment: 'named' | 'manual' = 'named';
  public clonable = false;
  public serializable = false;
  // Made by <template shadowrootmode>: attachShadow() may still take it over
  declare _declared?: boolean;
  declare _forInternals?: boolean;
  // The slot each name belongs to (flat-tree.ts)
  declare _slots?: Map<string, MemoraElement>;
  constructor(public readonly host: MemoraElement, public readonly mode: 'open' | 'closed') { super(); }
}

// DOMTokenList (element.classList). Tokens are also readable by index, which generic array code relies on
const tokenIndex = (key: string | symbol): number => (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) ? Number(key) : -1);
const TOKEN_INDEXES: ProxyHandler<MemoraTokenList> = {
  get(list, key, receiver) {
    const i = tokenIndex(key);
    return i < 0 ? Reflect.get(list, key, receiver) : list.item(i) ?? undefined;
  },
  has(list, key) {
    const i = tokenIndex(key);
    return i < 0 ? Reflect.has(list, key) : i < list.length;
  },
};

export class MemoraTokenList {
  readonly [index: number]: string;
  constructor(private readonly owner: MemoraElement, private readonly attribute: string) { return new Proxy(this, TOKEN_INDEXES); }
  private read(): string[] { return [...new Set((getAttr(this.owner, this.attribute) ?? '').split(/[ \t\n\f\r]+/).filter(Boolean))]; }
  private write(tokens: Iterable<string>): void {
    const text = [...tokens].join(' ');
    if (text || hasAttr(this.owner, this.attribute)) setAttr(this.owner, this.attribute, text);
  }
  private check(method: string, given: unknown[], need = 0): string[] {
    if (given.length < need) throw new TypeError(`Failed to execute '${method}' on 'DOMTokenList': ${need} argument${need > 1 ? 's' : ''} required, but only ${given.length} present.`);
    const tokens = given.map(String);
    if (tokens.includes('')) throw new DOMException(`Failed to execute '${method}' on 'DOMTokenList': The token provided must not be empty.`, 'SyntaxError');
    const bad = tokens.find(t => /[ \t\n\f\r]/.test(t));
    if (bad !== undefined) throw new DOMException(`Failed to execute '${method}' on 'DOMTokenList': The token provided ('${bad}') contains HTML space characters, which are not valid in tokens.`, 'InvalidCharacterError');
    return tokens;
  }
  get [Symbol.toStringTag](): string { return 'DOMTokenList'; }
  get length(): number { return this.read().length; }
  get value(): string { return getAttr(this.owner, this.attribute) ?? ''; }
  set value(v: string) { setAttr(this.owner, this.attribute, String(v)); }
  item(i: number): string | null { return this.read()[i] ?? null; }
  contains(token: string): boolean { return this.read().includes(String(token)); }
  add(...tokens: string[]): void { tokens = this.check('add', tokens); this.write(new Set([...this.read(), ...tokens])); }
  remove(...tokens: string[]): void {
    tokens = this.check('remove', tokens);
    this.write(this.read().filter(t => !tokens.includes(t)));
  }
  toggle(token: string, force?: boolean): boolean {
    [token] = this.check('toggle', arguments.length ? [token] : [], 1);
    const have = this.contains(token);
    const on = force === undefined ? !have : !!force;
    if (on && !have) this.add(token); else if (!on && have) this.remove(token);
    return on;
  }
  replace(token: string, next: string): boolean {
    [token, next] = this.check('replace', arguments.length > 1 ? [token, next] : [...arguments], 2);
    const now = this.read();
    if (!now.includes(token)) return false;
    this.write(new Set(now.map(t => (t === token ? next : t))));
    return true;
  }
  forEach(fn: (token: string, i: number, list: MemoraTokenList) => void, thisArg?: any): void { this.read().forEach((t, i) => fn.call(thisArg, t, i, this)); }
  entries() { return this.read().entries(); }
  keys() { return this.read().keys(); }
  values() { return this.read().values(); }
  [Symbol.iterator]() { return this.read().values(); }
  toString(): string { return this.value; }
  // Which values Orbis knows; only for attributes with a fixed set of them
  supports(token: string): boolean {
    const known = this.attribute === 'sandbox' ? SANDBOX_TOKENS : this.attribute === 'rel' ? (this.owner.localName === 'link' ? LINK_RELS : ANCHOR_RELS) : null;
    if (!known) throw new TypeError("Failed to execute 'supports' on 'DOMTokenList': DOMTokenList has no supported tokens.");
    return known.has(String(token).toLowerCase());
  }
}
const LINK_RELS = new Set(['stylesheet', 'alternate', 'icon', 'manifest', 'preload', 'modulepreload', 'prefetch', 'preconnect', 'dns-prefetch', 'canonical']);
const ANCHOR_RELS = new Set(['noopener', 'noreferrer', 'opener']);
const SANDBOX_TOKENS = new Set(['allow-downloads', 'allow-forms', 'allow-modals', 'allow-orientation-lock', 'allow-pointer-lock', 'allow-popups',
  'allow-popups-to-escape-sandbox', 'allow-presentation', 'allow-same-origin', 'allow-scripts', 'allow-storage-access-by-user-activation',
  'allow-top-navigation', 'allow-top-navigation-by-user-activation', 'allow-top-navigation-to-custom-protocols']);

// An attribute of an SVG element. Orbis does not animate, so both values are the same
export class MemoraAnimatedString {
  readonly #owner: MemoraElement;
  readonly #names: string[];
  constructor(owner: MemoraElement, names: string[]) { this.#owner = owner; this.#names = names; }
  get baseVal(): string { for (const name of this.#names) { const v = getAttr(this.#owner, name); if (v !== null) return v; } return ''; }
  set baseVal(v: string) { setAttr(this.#owner, this.#names.find(n => hasAttr(this.#owner, n)) ?? this.#names[0], String(v)); }
  get animVal(): string { return this.baseVal; }
}
const animated = new WeakMap<MemoraElement, Record<string, MemoraAnimatedString>>();
export function animatedString(owner: MemoraElement, ...names: string[]): MemoraAnimatedString {
  let own = animated.get(owner);
  if (!own) animated.set(owner, (own = {}));
  return (own[names[0]] ??= make(owner, MemoraAnimatedString, owner, names));
}

export function tokenList(owner: MemoraElement, attribute: string): MemoraTokenList {
  return make(owner, MemoraTokenList, owner, attribute);
}

export class MemoraDocument extends MemoraElement {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 9; }
  public nodeType: NodeType = 9;
  // 'loading' and 'interactive' while the page loads (engine/document-loader.ts)
  public readyState: 'loading' | 'interactive' | 'complete' = 'complete';
  // Encoding the document was read with (charset.ts)
  public declare _charset?: string;
  // Media query evaluation for this document's stylesheets (style.ts); without it only plain screen queries apply
  public declare _matchMedia?: (query: string) => boolean;
  // Compiles the code of an attribute. `scope`: objects whose members it sees as variables, the innermost last
  public inlineHandlerCompiler?: (code: string, name?: string, params?: string[], scope?: object[]) => Function;
  // The <script> element whose code is currently running (null outside page script execution)
  public currentScript: MemoraElement | null = null;

  constructor() {
    super('#document');
  }

  // An XML document: names keep their case, and markup is read and written as XML
  declare _xml?: boolean;
  declare _contentType?: string;
  declare _quirks?: boolean;
  public get contentType(): string { return this._contentType ?? 'text/html'; }
  public get compatMode(): string { return this._quirks ? 'BackCompat' : 'CSS1Compat'; }
  public get doctype(): MemoraDocumentType | null { return (this._kids.find(n => n.nodeType === 10) as MemoraDocumentType | undefined) ?? null; }

  // document.cookie, bound by the page to its cookie jar ("" and no-op for a detached document)
  public cookieAccessor?: { get(): string; set(value: string): void; list?(): StoredCookie[] };

  public get cookie(): string {
    return this.cookieAccessor ? this.cookieAccessor.get() : '';
  }

  public set cookie(value: string) {
    this.cookieAccessor?.set(String(value));
  }

  // That of an SVG document is a child of its root; elsewhere it is the first one of HTML
  private titleElement(): MemoraElement | null {
    const root = this.documentElement;
    if (root?._ns === SVG_NS && root.localName === 'svg') return root._kids.find((n): n is MemoraElement => isTag(n) && n._ns === SVG_NS && n.localName === 'title') ?? null;
    return this.querySelectorAll('title').find(el => !isForeign(el)) ?? null;
  }

  public get title(): string {
    const titleEl = this.titleElement();
    return titleEl ? titleEl.textContent.replace(/[\t\n\f\r ]+/g, ' ').replace(/^ | $/g, '') : '';
  }

  public set title(val: string) {
    const root = this.documentElement;
    let titleEl = this.titleElement();
    if (!titleEl && root && root._ns === SVG_NS && root.localName === 'svg') {
      titleEl = makeElement(this, SVG_NS, 'title', null);
      insertNode(root, titleEl, root._kids[0] ?? null);
    } else if (!titleEl) {
      const { head } = this;
      // Nowhere to put it
      if (!head || isForeign(root)) return;
      titleEl = make(this, MemoraElement, 'title');
      insertNode(head, titleEl);
    }
    titleEl.textContent = val;
  }

  // (typed as always there: a page without <html> is one its scripts emptied)
  public get documentElement(): MemoraElement {
    return (this._kids.find(isTag) ?? null) as MemoraElement;
  }

  public get head(): MemoraElement | null {
    const root = this.documentElement;
    return root?.localName === 'html' ? root._kids.find((n): n is MemoraElement => isTag(n) && n.localName === 'head' && !isForeign(n)) ?? null : null;
  }

  public get body(): MemoraElement | null {
    const root = this.documentElement;
    return root?.localName === 'html' && !isForeign(root) ? root._kids.find((n): n is MemoraElement => isTag(n) && (n.localName === 'body' || n.localName === 'frameset') && !isForeign(n)) ?? null : null;
  }

  public set body(el: MemoraElement | null) {
    const refused = (why: string) => new DOMException(`Failed to set the 'body' property on 'Document': ${why}`, 'HierarchyRequestError');
    if (el !== null && !(el instanceof MemoraElement)) throw new TypeError("Failed to set the 'body' property on 'Document': Failed to convert value to 'HTMLElement'.");
    if (!el || isForeign(el) || (el.localName !== 'body' && el.localName !== 'frameset')) throw refused(`The new body element is ${el ? `of type '${el.tagName}'. It must be either a 'BODY' or 'FRAMESET' element.` : 'null.'}`);
    const now = this.body;
    if (el === now) return;
    if (now) { const next = now.nextSibling; removeNode(now.parentNode, now); insertNode(this.documentElement, el, next); return; }
    if (!this.documentElement) throw refused('No document element exists.');
    insertNode(this.documentElement, el);
  }

  // Its children are nodes of the tree, but it has no text of its own
  public get textContent(): string { return textOf(this); }
  public set textContent(_v: string) { /* has none */ }

  public createElement(tagName: string, options?: string | { is?: string; customElementRegistry?: any }): MemoraElement {
    tagName = String(tagName);
    if (!isElementName(tagName)) throw new DOMException(`Failed to execute 'createElement' on 'Document': The tag name provided ('${tagName}') is not a valid name.`, 'InvalidCharacterError');
    const { is, registry } = creation(options, 'createElement');
    if (reactions && (!this._xml || this._contentType === 'application/xhtml+xml')) {
      const own = reactions.create(this, HTML_NS, this._xml ? tagName : tagName.toLowerCase(), null, is, registry);
      if (own) return own;
    }
    const el = make(this, MemoraElement, tagName);
    if (this._xml) {
      el.localName = tagName;
      el._exact = true;
      if (this._contentType !== 'application/xhtml+xml') el._ns = '';
    }
    el._creatorDocument = this;
    if (STARTED.has(el.localName)) this[REALM]?.unstarted.add(el);
    if (is !== null) el._is = is;
    if (registries) registries.created(el, this, registry);
    return el;
  }

  public createElementNS(namespace: string | null, qualified: string, options?: string | { is?: string; customElementRegistry?: any }): MemoraElement {
    if (arguments.length < 2) throw new TypeError(`Failed to execute 'createElementNS' on 'Document': 2 arguments required, but only ${arguments.length} present.`);
    const q = qualify(namespace, qualified, true);
    const { is, registry } = creation(options, 'createElementNS');
    const own = reactions && q.ns === HTML_NS ? reactions.create(this, q.ns, q.local, q.prefix, is, registry) : null;
    if (own) return own;
    const el = makeElement(this, q.ns, q.local, q.prefix);
    if (this._xml) el._exact = true;
    el._creatorDocument = this;
    if (q.ns === HTML_NS && STARTED.has(el.localName)) this[REALM]?.unstarted.add(el);
    if (is !== null) el._is = is;
    if (registries) registries.created(el, this, registry);
    return el;
  }

  public createTextNode(data: string): MemoraTextNode { return this.own(make(this, MemoraTextNode, String(data))); }
  public createComment(data: string): MemoraCommentNode { return this.own(make(this, MemoraCommentNode, String(data))); }
  public createDocumentFragment(): MemoraFragment { return this.own(make(this, MemoraFragment)); }
  public createCDATASection(data: string): MemoraCDataSection {
    if (!this._xml) throw new DOMException("Failed to execute 'createCDATASection' on 'Document': This operation is not supported for HTML documents.", 'NotSupportedError');
    if (String(data).includes(']]>')) throw new DOMException("Failed to execute 'createCDATASection' on 'Document': String cannot contain ']]>' since that is the end delimiter of a CData section.", 'InvalidCharacterError');
    return this.own(make(this, MemoraCDataSection, String(data)));
  }
  public createProcessingInstruction(target: string, data: string): MemoraProcessingInstruction {
    target = String(target);
    data = String(data);
    if (!isXmlName(target)) throw new DOMException(`Failed to execute 'createProcessingInstruction' on 'Document': The target provided ('${target}') is not a valid name.`, 'InvalidCharacterError');
    if (data.includes('?>')) throw new DOMException("Failed to execute 'createProcessingInstruction' on 'Document': The data provided contains '?>'.", 'InvalidCharacterError');
    return this.own(make(this, MemoraProcessingInstruction, target, data));
  }
  public createAttribute(name: string): MemoraAttr {
    name = String(name);
    if (!isAttributeName(name)) throw new DOMException(`Failed to execute 'createAttribute' on 'Document': The localName provided ('${name}') contains an invalid character.`, 'InvalidCharacterError');
    return this.own(make(this, MemoraAttr, null, this._xml ? name : name.toLowerCase()));
  }
  public createAttributeNS(namespace: string | null, qualified: string): MemoraAttr {
    const q = qualify(namespace, qualified, false);
    return this.own(make(this, MemoraAttr, null, q.name, q));
  }
  private own<T extends MemoraNode>(node: T): T { node._creatorDocument = this; return node; }

  // URL of the page showing this document (document.URL / baseURI), bound by the page
  public locationAccessor?: () => string;
  // document.open(), write() and close() (engine/document-loader.ts)
  public declare _writer?: { open(): void; write(text: string): void; close(): void };

  public get URL(): string {
    return this.locationAccessor ? this.locationAccessor() : 'about:blank';
  }

  public getElementById(id: string): MemoraElement | null { return elementById(this, id); }

}

// The options of createElement(): the name of a customized built-in, and a registry
function creation(options: any, method: string): { is: string | null; registry: any } {
  if (options === null || options === undefined || typeof options !== 'object') return { is: null, registry: undefined };
  const { is, customElementRegistry: registry } = options;
  if (registry !== undefined && registry !== null && !registries) throw new TypeError(`Failed to execute '${method}' on 'Document': Failed to read the 'customElementRegistry' property from 'ElementCreationOptions': Failed to convert value to 'CustomElementRegistry'.`);
  return { is: is === undefined ? null : String(is), registry };
}

// The document the contents of templates belong to: nothing in it loads, runs or upgrades
const inert = new WeakMap<MemoraDocument, MemoraDocument>();
export function inertDocument(doc: MemoraDocument): MemoraDocument {
  let own = inert.get(doc);
  if (!own) {
    own = make(doc, MemoraDocument);
    if (doc._xml) { own._xml = true; own._contentType = doc._contentType; }
    inert.set(doc, own);
    inert.set(own, own);
  }
  return own;
}

// An element with a namespace, its name as it is written
export function makeElement(owner: { readonly [REALM]?: ObjectRealm }, ns: string | null, local: string, prefix: string | null): MemoraElement {
  // The class of an element depends on its name in HTML only
  const el = make(owner, MemoraElement, ns === HTML_NS && local === local.toLowerCase() ? local : ns === SVG_NS ? `#svg ${local}` : ns === HTML_NS ? '#unknown' : '#element');
  el.localName = local;
  if (prefix) el._prefix = prefix;
  if (ns !== HTML_NS) { el._ns = ns ?? ''; el._exact = true; }
  return el;
}

const RAW_TEXT_ELEMENTS = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/\u00a0/g, '&nbsp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/\u00a0/g, '&nbsp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// An attribute as a node. The element keeps the value (see getAttr); a node that belongs to no element has its own
export class MemoraAttr extends MemoraNode {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 2; }
  public nodeType: NodeType = 2;
  private _value = '';
  constructor(public _owner: MemoraElement | null, public readonly name: string, public readonly _q?: QualifiedName) { super(); }
  public get localName(): string { return this._q?.local ?? this.name; }
  public get nodeName(): string { return this.name; }
  public get specified(): boolean { return true; }
  public get namespaceURI(): string | null { return this._q?.ns ?? null; }
  public get prefix(): string | null { return this._q?.prefix ?? null; }
  public get ownerElement(): MemoraElement | null { return this._owner; }
  public get value(): string { return this._owner ? this._owner._attrs?.get(this.name) ?? '' : this._value; }
  public set value(v: string) {
    if (this._owner) setAttr(this._owner, this.name, String(v), this._q ?? { ns: null, prefix: null, local: this.name, name: this.name });
    else this._value = String(v);
  }
  public get nodeValue(): string | null { return this.value; }
  public set nodeValue(v: string | null) { this.value = v === null || v === undefined ? '' : String(v); }
  public get textContent(): string { return this.value; }
  public set textContent(v: string) { this.value = v === null || v === undefined ? '' : String(v); }
  public detach(value: string): void { this._creatorDocument = this._owner?.ownerDocument ?? undefined; this._owner = null; this._value = value; }
  public attach(owner: MemoraElement): void { this._owner = owner; }
  public toJSON() { return {}; }
}

// The node of an attribute by its qualified name: always the same one
export function attrNode(owner: MemoraElement, name: string): MemoraAttr | null {
  if (!owner._attrs?.has(name)) return null;
  const nodes = (owner._attrNodes ??= new Map());
  let node = nodes.get(name);
  if (!node) nodes.set(name, (node = make(owner, MemoraAttr, owner, name, owner._attrNs?.get(name))));
  return node;
}

export function setAttrNode(owner: MemoraElement, attr: any): MemoraAttr | null {
  if (!(attr instanceof MemoraAttr)) throw new TypeError("parameter 1 is not of type 'Attr'.");
  if (attr._owner && attr._owner !== owner) throw new DOMException('The node provided is an attribute node that is already an attribute of another Element; attribute nodes must be explicitly cloned.', 'InUseAttributeError');
  const key = attrKeyNS(owner, attr.namespaceURI, attr.localName);
  const old = key === null ? null : attrNode(owner, key);
  if (old === attr) return attr;
  const { value } = attr;
  if (old) {
    old.detach(old.value);
    owner._attrNodes!.delete(key!);
    if (key !== attr.name) {
      // Same place, another prefix
      const all = [...owner._attrs!].map(([k, v]) => [k === key ? attr.name : k, v] as [string, string]);
      owner._attrs!.clear();
      for (const [k, v] of all) owner._attrs!.set(k, v);
      owner._attrNs?.delete(key!);
      if (attr._q?.ns) (owner._attrNs ??= new Map()).set(attr.name, attr._q);
    }
  }
  setAttr(owner, attr.name, value, attr._q ?? { ns: null, prefix: null, local: attr.name, name: attr.name });
  attr.attach(owner);
  (owner._attrNodes ??= new Map()).set(attr.name, attr);
  return old;
}

export function removeAttrNode(owner: MemoraElement, name: string | null): MemoraAttr {
  const attr = name === null ? null : attrNode(owner, name);
  if (!attr) throw new DOMException('The attribute was not found.', 'NotFoundError');
  removeAttr(owner, name!, true);
  return attr;
}

const ATTRIBUTE_MAP: ProxyHandler<MemoraNamedNodeMap> = {
  get(map, key, receiver) {
    if (typeof key !== 'string') return Reflect.get(map, key, receiver);
    if (/^\d+$/.test(key)) return map.item(Number(key)) ?? undefined;
    return key in map ? Reflect.get(map, key, receiver) : map.getNamedItem(key) ?? undefined;
  },
  has(map, key) { return Reflect.has(map, key) || (typeof key === 'string' && (/^\d+$/.test(key) ? Number(key) < map.length : map.getNamedItem(key) !== null)); },
  set(map, key, value) { return typeof key === 'string' && /^\d+$/.test(key) ? false : Reflect.set(map, key, value); },
  deleteProperty(map, key) { return typeof key === 'string' && (/^\d+$/.test(key) ? Number(key) >= map.length : !(map._names().includes(key) && !(key in map))) && Reflect.deleteProperty(map, key); },
  ownKeys(map) { return [...map._names().map((_n, i) => String(i)), ...map._names().filter(n => !(n in map)), ...Reflect.ownKeys(map)]; },
  getOwnPropertyDescriptor(map, key) {
    if (typeof key === 'string') {
      const value = /^\d+$/.test(key) ? map.item(Number(key)) : key in map ? null : map.getNamedItem(key);
      if (value) return { value, enumerable: /^\d+$/.test(key), configurable: true, writable: false };
    }
    return Reflect.getOwnPropertyDescriptor(map, key);
  },
};

export class MemoraNamedNodeMap {
  readonly #owner: MemoraElement;
  constructor(owner: MemoraElement) {
    this.#owner = owner;
    const self = this;
    // Members run on the map itself: a proxy has no private fields
    this._names = () => [...(owner._attrs?.keys() ?? [])];
    Object.defineProperty(this, '_names', { enumerable: false });
    PLAIN.set(self, self);
    const proxy = new Proxy(this, ATTRIBUTE_MAP);
    PLAIN.set(proxy, self);
    return proxy;
  }
  declare _names: () => string[];
  static #of(map: any): MemoraElement {
    const plain = PLAIN.get(map);
    if (!plain) throw new TypeError('Illegal invocation');
    return plain.#owner;
  }
  get length(): number { return MemoraNamedNodeMap.#of(this)._attrs?.size ?? 0; }
  item(index: number): MemoraAttr | null {
    const owner = MemoraNamedNodeMap.#of(this);
    let i = Number(index) >>> 0;
    if (owner._attrs) for (const name of owner._attrs.keys()) if (i-- === 0) return attrNode(owner, name);
    return null;
  }
  getNamedItem(name: string): MemoraAttr | null { const owner = MemoraNamedNodeMap.#of(this); return attrNode(owner, keyOf(owner, String(name))); }
  getNamedItemNS(ns: string | null, local: string): MemoraAttr | null {
    const owner = MemoraNamedNodeMap.#of(this);
    const key = attrKeyNS(owner, ns, String(local));
    return key === null ? null : attrNode(owner, key);
  }
  setNamedItem(attr: MemoraAttr): MemoraAttr | null { return setAttrNode(MemoraNamedNodeMap.#of(this), attr); }
  setNamedItemNS(attr: MemoraAttr): MemoraAttr | null { return setAttrNode(MemoraNamedNodeMap.#of(this), attr); }
  removeNamedItem(name: string): MemoraAttr { const owner = MemoraNamedNodeMap.#of(this); return removeAttrNode(owner, keyOf(owner, String(name))); }
  removeNamedItemNS(ns: string | null, local: string): MemoraAttr { const owner = MemoraNamedNodeMap.#of(this); return removeAttrNode(owner, attrKeyNS(owner, ns, String(local))); }
  *[Symbol.iterator](): IterableIterator<MemoraAttr> { for (let i = 0; i < this.length; i++) yield this.item(i)!; }
}
const PLAIN = new WeakMap<object, MemoraNamedNodeMap>();
