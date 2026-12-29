import { NodeType, BoundingRect } from '../types/index.js';
import { assignedSlot } from './flat-tree.js';

export type EventCallback = (event: any) => void;

let fragmentParser: ((html: string, container: MemoraElement) => void) | null = null;
let selectorEngine: {
  selectOne: (selector: string, root: MemoraNode) => MemoraElement | null;
  selectAll: (selector: string, root: MemoraNode) => MemoraElement[];
  // Tests one element without scanning the document
  matches?: (elem: MemoraElement, selector: string) => boolean;
} | null = null;

export function setFragmentParser(fn: (html: string, container: MemoraElement) => void): void {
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
export function bumpDomVersion(): void { mutationVersion++; }

// Custom element callbacks (custom-elements.ts); null until a page defines an element
export interface ElementReactions {
  created(el: MemoraElement): void;
  inserted(node: MemoraNode): void;
  removed(node: MemoraNode, parent: MemoraNode): void;
  attribute(el: MemoraElement, name: string, old: string | null, value: string | null): void;
}
let reactions: ElementReactions | null = null;
export function setElementReactions(r: ElementReactions): void { reactions = r; }

// MutationObserver bookkeeping (mutation-observer.ts); null while no page observes anything
export interface MutationHooks {
  children(parent: MemoraNode, added: MemoraNode[], removed: MemoraNode[], prev: MemoraNode | null, next: MemoraNode | null): void;
  attribute(el: MemoraElement, name: string, old: string | null): void;
  text(node: MemoraNode, old: string): void;
}
let mutations: MutationHooks | null = null;
export function setMutationHooks(hooks: MutationHooks | null): void { mutations = hooks; }

// Bumped when a <style> or stylesheet <link> changes, or enters or leaves a tree (style.ts)
let sheetVersion = 0;
export function styleSheetVersion(): number { return sheetVersion; }
export function bumpStyleSheetVersion(): void { sheetVersion++; mutationVersion++; }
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
  // Creates an engine object with this page's prototype. (Changing prototypes afterwards is slow in V8: it stops
  // sharing hidden classes after a few hundred changes, and then every property access misses its cache)
  build<T>(Class: new (...args: any[]) => T, args: any[]): T;
  // Node list as the page sees it
  list<T>(items: T[]): T[];
  // Any other object handed to page code
  adopt<T>(value: T): T;
  // Moves a subtree without a realm here (nodes the embedding application created itself)
  place(root: MemoraNode): void;
  // <script> and <link> elements made by script that have not been started yet
  readonly unstarted: Set<MemoraElement>;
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

function link(parent: MemoraNode, child: MemoraNode, before: MemoraNode | null): void {
  child.parentNode = parent as any;
  // looked up after the removal: moving a node within its parent shifts the positions
  if (before) parent._kids.splice(parent._kids.indexOf(before), 0, child);
  else parent._kids.push(child);
  if (!child[REALM]) parent[REALM]?.place(child);
  mutationVersion++;
  if (child._hasSheet || isSheetElement(child) || isSheetElement(parent)) sheetMoved(child, parent);
  reactions?.inserted(child);
}

function started(parent: MemoraNode): void {
  const realm = parent[REALM];
  if (realm?.unstarted.size) realm.startConnected();
}

export function removeNode<T extends MemoraNode>(parent: MemoraNode | null, child: T): T {
  const idx = parent ? parent._kids.indexOf(child) : -1;
  if (idx !== -1) {
    mutations?.children(parent!, [], [child], parent!._kids[idx - 1] ?? null, parent!._kids[idx + 1] ?? null);
    parent!._kids.splice(idx, 1);
    child.parentNode = null;
    mutationVersion++;
    if (child._hasSheet || isSheetElement(parent!)) sheetVersion++;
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
  for (const child of old) child.parentNode = null;
  parent._kids = [];
  mutationVersion++;
  if (parent._hasSheet || isSheetElement(parent)) sheetVersion++;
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
  parent._kids.splice(parent._kids.indexOf(old), 1);
  old.parentNode = null;
  mutationVersion++;
  if (old._hasSheet || isSheetElement(parent)) sheetVersion++;
  if (!all.includes(old)) reactions?.removed(old, parent);
  for (const n of all) link(parent, n, next);
  if (all.length) started(parent);
}

export function getAttr(el: MemoraElement, name: string): string | null {
  return el._attrs?.get(name.toLowerCase()) ?? null;
}

export function hasAttr(el: MemoraElement, name: string): boolean {
  return el._attrs?.has(name.toLowerCase()) ?? false;
}

export function setAttr(el: MemoraElement, name: string, value: string): void {
  const key = name.toLowerCase();
  const old = reactions || mutations ? getAttr(el, key) : null;
  mutations?.attribute(el, key, old);
  (el._attrs ??= new Map()).set(key, String(value));
  mutationVersion++;
  if (el._hasSheet && isSheetElement(el)) sheetVersion++;
  reactions?.attribute(el, key, old, String(value));
  if (key === 'src' || key === 'href') started(el);
}

export function removeAttr(el: MemoraElement, name: string): void {
  const key = name.toLowerCase();
  const old = reactions || mutations ? getAttr(el, key) : null;
  if (!el._attrs?.has(key)) return;
  mutations?.attribute(el, key, old);
  el._attrs.delete(key);
  mutationVersion++;
  if (el._hasSheet && isSheetElement(el)) sheetVersion++;
  reactions?.attribute(el, key, old, null);
}

// For nodes of a tree: cheaper than instanceof, in code that visits every node
export function isElement(node: MemoraNode | null | undefined): node is MemoraElement {
  return !!node && node.nodeType !== 3 && node.nodeType !== 8;
}
// Elements only: documents and fragments share the MemoraElement class but are not tags
export function isTag(node: MemoraNode): node is MemoraElement {
  return node.nodeType === 1;
}
export function isText(node: MemoraNode | null | undefined): node is MemoraTextNode {
  return !!node && node.nodeType === 3;
}
export function textOf(node: MemoraNode): string {
  if (!isElement(node)) return (node as MemoraTextNode)._data;
  let text = '';
  const kids = node._kids;
  for (let i = 0; i < kids.length; i++) text += textOf(kids[i]);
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
    return insertNode(this, child);
  }

  public removeChild<T extends MemoraNode>(child: T): T {
    return removeNode(this, child);
  }

  public insertBefore<T extends MemoraNode>(newChild: T, refChild: MemoraNode | null): T {
    return insertNode(this, newChild, refChild);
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
    return this.nodeType === 3 || this.nodeType === 8 ? this.textContent : null;
  }

  public set nodeValue(val: string | null) {
    if (this.nodeType === 3 || this.nodeType === 8) this.textContent = val === null ? '' : String(val);
  }

  public get parentElement(): MemoraElement | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  // Document that created this node (document.createElement / createTextNode): ownerDocument stays
  // set while the node is detached, as in browsers
  public _creatorDocument?: MemoraDocument;

  public get ownerDocument(): MemoraDocument | null {
    const cur = this.composedRoot();
    if (this instanceof MemoraDocument) return null;
    return cur instanceof MemoraDocument ? cur : (this._creatorDocument ?? null);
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

for (const [name, value] of Object.entries({ ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 })) {
  Object.defineProperty(MemoraNode.prototype, name, { value, enumerable: true, configurable: true, writable: false });
}

// Text of a text or comment node changed
export function setData(node: MemoraTextNode | MemoraCommentNode, value: string): void {
  mutations?.text(node, node._data);
  node._data = value;
  mutationVersion++;
  if (node.parentNode && isSheetElement(node.parentNode)) sheetVersion++;
}

export class MemoraTextNode extends MemoraNode {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 3; }
  public nodeType: NodeType = 3;
  public _data: string;
  public get data(): string { return this._data; }
  public set data(val: string) { setData(this, val === null ? '' : String(val)); }

  public get nodeName(): string {
    return '#text';
  }

  public get wholeText(): string {
    return this.data;
  }

  constructor(data: string) {
    super();
    this._data = String(data);
  }

  public get textContent(): string {
    return this._data;
  }

  public set textContent(val: string) {
    setData(this, val === null ? '' : String(val));
  }
}

export class MemoraCommentNode extends MemoraNode {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 8; }
  public nodeType: NodeType = 8;
  public _data: string;
  public get data(): string { return this._data; }
  public set data(val: string) { setData(this, val === null ? '' : String(val)); }

  public get nodeName(): string {
    return '#comment';
  }

  constructor(data: string) {
    super();
    this._data = String(data);
  }

  public get textContent(): string {
    return this._data;
  }

  public set textContent(val: string) {
    setData(this, val === null ? '' : String(val));
  }
}

// Parses markup into detached nodes, complete before any of them enters a document
function parseNodes(html: string, owner: MemoraNode): MemoraNode[] {
  if (!fragmentParser) return [];
  const holder = make(owner, MemoraFragment);
  fragmentParser(html, holder);
  const nodes = holder._kids;
  for (const node of nodes) node.parentNode = null;
  return nodes;
}

interface ListenerOptions { capture?: boolean; once?: boolean; passive?: boolean; signal?: AbortSignal }
interface Listener { fn: EventCallback | { handleEvent(event: any): void }; capture: boolean; once: boolean; removed?: boolean }
interface PathStep { node: MemoraElement; target: any }

// Events a person causes cross shadow roots; the engine's own event objects do not say so
const COMPOSED = /^(click|dblclick|auxclick|contextmenu|input|beforeinput|wheel|focus|blur|focusin|focusout|key(down|up|press)|(mouse|pointer|touch|drag|composition).*|drop)$/;

// Nodes an event passes, with the target each of them sees: outside a shadow tree that is its host
function eventPath(start: MemoraElement, event: any): PathStep[] {
  const path: PathStep[] = [];
  let target: any = event.target ?? start;
  for (let n: MemoraElement | null = start; n;) {
    path.push({ node: n, target });
    if (n instanceof MemoraShadowRoot) {
      let root: MemoraNode | null = target;
      while (root?.parentNode) root = root.parentNode;
      if (root === n) {
        if (!(event.composed ?? COMPOSED.test(event.type))) break;
        target = n.host;
      }
      n = n.host;
      continue;
    }
    n = (n.parentNode?._shadow && assignedSlot(n)) || n.parentNode;
  }
  return path;
}

// Runs this node's listeners for an event; the on<type> handler goes with the bubbling ones
function markupOf(node: MemoraElement): string {
  // Raw-text elements serialize their text as-is (HTML serialization algorithm): CSS like
  // `a > b` or JS like `x && y` must not come back entity-escaped
  const raw = RAW_TEXT_ELEMENTS.has(node.localName);
  return node._kids.map(child => {
    if (isElement(child)) return child.outerHTML;
    if (isText(child)) return raw ? child.data : escapeHtml(child.data);
    return '';
  }).join('');
}

function invoke(node: MemoraElement, event: any, capture: boolean): void {
  const failed = (err: unknown) => {
    const realm = node[REALM];
    if (realm) realm.report(err); else console.error(`[MemoraDOM] Error in ${event.type} listener:`, err);
  };
  if (!capture) {
    const property = `on${event.type}`;
    let handler = (node as any)[property];
    const inlineCode = typeof handler !== 'function' ? getAttr(node, property) : null;
    if (inlineCode) {
      try { handler = node.ownerDocument?.inlineHandlerCompiler?.(inlineCode); } catch (err) { failed(err); }
    }
    if (typeof handler === 'function') {
      try { if (handler.call(node, event) === false) event.preventDefault(); } catch (err) { failed(err); }
    }
  }
  const list = node._listeners?.get(event.type);
  if (!list) return;
  for (const l of list.slice()) {
    if (l.capture !== capture || l.removed || event.__immediateStopped) continue;
    if (l.once) node.removeEventListener(event.type, l.fn, l.capture);
    try { typeof l.fn === 'function' ? l.fn.call(node, event) : l.fn.handleEvent(event); } catch (err) { failed(err); }
  }
}

// Whether an event can reach a listener. Entering the page costs a timer thread, and most of the engine's events reach nobody
export function hears(target: MemoraElement, event: { type: string; bubbles?: boolean; target?: any }): boolean {
  const property = `on${event.type}`;
  const path = eventPath(target, event);
  for (const { node } of path) {
    if (node._listeners?.get(event.type)?.length) return true;
    if ((node === target || event.bubbles !== false) && (property in node || node._attrs?.has(property))) return true;
  }
  const top: any = path[path.length - 1].node;
  return event.bubbles !== false && top.nodeType === 9 && event.type !== 'load' && !!top.__window && top.__windowHears?.(event.type) !== false;
}

export class MemoraElement extends MemoraNode {
  // Documents and fragments are elements too in this class tree
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType !== 3 && o.nodeType !== 8; }
  public nodeType: NodeType = 1;
  // Lowercase element name (HTML parser normalises case). Internal code compares against this.
  public localName: string;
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
    return (this._attrView ??= createNamedNodeMap(this));
  }

  public set attributes(map: Map<string, string>) {
    this._attrs = map;
  }
  // Created on first addEventListener (most elements never get a listener)
  public _listeners?: Map<string, Listener[]>;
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
    this.localName = tagName.toLowerCase();
  }

  public get nodeName(): string {
    return this.localName.startsWith('#') ? this.localName : this.localName.toUpperCase();
  }

  // DOM tagName: uppercase for HTML elements (as browsers report it: "INPUT"); SVG/MathML
  // subtrees keep their lowercase name, and synthetic nodes ("#document") are unchanged.
  public get tagName(): string {
    const name = this.localName;
    if (name.startsWith('#')) return name;
    for (let cur: MemoraElement | null = this; cur && cur.nodeType === 1; cur = cur.parentNode) {
      if (cur.localName === 'svg' || cur.localName === 'math') return name;
      if (cur.localName === 'foreignobject' && cur !== this) break;
    }
    return name.toUpperCase();
  }

  public readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  public _shadow?: MemoraShadowRoot;
  // null for closed roots, as in browsers
  public get shadowRoot(): MemoraShadowRoot | null {
    return this._shadow?.mode === 'open' ? this._shadow : null;
  }

  // Shadow trees are kept apart from the page's own tree: its selectors and text do not include them. What a person
  // sees does (flat-tree.ts)
  public attachShadow(init: { mode: 'open' | 'closed'; delegatesFocus?: boolean }): MemoraShadowRoot {
    if (init?.mode !== 'open' && init?.mode !== 'closed') throw new TypeError("Failed to execute 'attachShadow' on 'Element': Failed to read the 'mode' property from 'ShadowRootInit'.");
    if (!this.localName.includes('-') && !SHADOW_HOSTS.has(this.localName)) throw new DOMException("Failed to execute 'attachShadow' on 'Element': This element does not support attachShadow", 'NotSupportedError');
    if (this._shadow) throw new DOMException("Failed to execute 'attachShadow' on 'Element': Shadow root cannot be created on a host which already hosts a shadow tree.", 'NotSupportedError');
    ((this[REALM] ?? this.getRootNode()) as { hasShadow?: boolean }).hasShadow = true;
    mutationVersion++;
    return (this._shadow = make(this, MemoraShadowRoot, this, init.mode));
  }

  // <template>.content: its markup, outside the page's tree
  public _content?: MemoraFragment;
  public get content(): any {
    if (this.localName === 'template') return (this._content ??= make(this, MemoraFragment));
    return this.localName === 'meta' ? getAttr(this, 'content') ?? '' : undefined;
  }
  public set content(value: any) {
    if (this.localName === 'meta') setAttr(this, 'content', String(value));
  }

  public get children(): MemoraElement[] {
    return this._kids.filter((c): c is MemoraElement => c.nodeType === 1);
  }

  public get childElementCount(): number {
    return this.children.length;
  }

  public get firstElementChild(): MemoraElement | null {
    return this.children[0] ?? null;
  }

  public get lastElementChild(): MemoraElement | null {
    const kids = this.children;
    return kids[kids.length - 1] ?? null;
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

  public getAttribute(name: string): string | null {
    return getAttr(this, name);
  }

  public setAttribute(name: string, value: string): void {
    setAttr(this, name, value);
  }

  public hasAttribute(name: string): boolean {
    return hasAttr(this, name);
  }

  public removeAttribute(name: string): void {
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
    if (this._content) return this._content.innerHTML;
    if (serializeShadows && this._shadow) return `<template shadowrootmode="${this._shadow.mode}">${this._shadow.innerHTML}</template>${markupOf(this)}`;
    return markupOf(this);
  }

  public set innerHTML(html: string) {
    if (this.localName === 'template') { this.content.innerHTML = html; return; }
    replaceAll(this, parseNodes(String(html ?? ''), this));
  }

  public insertAdjacentHTML(position: string, html: string): void {
    this.insertAdjacentNodes('insertAdjacentHTML', position, () => parseNodes(String(html), this));
  }

  public insertAdjacentElement(position: string, element: MemoraElement): MemoraElement | null {
    return this.insertAdjacentNodes('insertAdjacentElement', position, () => [element]) ? element : null;
  }

  public insertAdjacentText(position: string, text: string): void {
    this.insertAdjacentNodes('insertAdjacentText', position, () => [make(this, MemoraTextNode, String(text))]);
  }

  private insertAdjacentNodes(method: string, position: string, make: () => MemoraNode[]): boolean {
    const where = String(position).toLowerCase();
    const inside = where === 'afterbegin' || where === 'beforeend';
    if (!inside && where !== 'beforebegin' && where !== 'afterend') {
      throw new DOMException(`Failed to execute '${method}' on 'Element': The value provided ('${position}') is not one of 'beforeBegin', 'afterBegin', 'beforeEnd', or 'afterEnd'.`, 'SyntaxError');
    }
    const parent = inside ? this : this.parentNode;
    if (!parent) return false;
    const before = where === 'beforebegin' ? this : where === 'afterbegin' ? this.firstChild : where === 'afterend' ? this.nextSibling : null;
    insertNodes(parent, make(), before);
    return true;
  }

  public get outerHTML(): string {
    const attrs = Array.from(this._attrs?.entries() ?? [])
      .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
      .join('');
    
    const selfClosing = ['img', 'br', 'hr', 'input', 'meta', 'link'].includes(this.localName);
    if (selfClosing && this._kids.length === 0) {
      return `<${this.localName}${attrs} />`;
    }
    return `<${this.localName}${attrs}>${this.innerHTML}</${this.localName}>`;
  }

  // <input type=file>: the selected files (WHATWG File objects), set by setInputFiles / DataTransfer
  private _files?: File[];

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
    return getAttr(this, 'value') || '';
  }

  public set value(val: string) {
    if (this.isFileInput) {
      // Only clearing is allowed on a file input (as in browsers)
      if (String(val) === '') this._files = [];
      return;
    }
    if (this.localName === 'select') {
      const target = String(val);
      for (const o of this.querySelectorAll('option')) {
        if (o.value === target) setAttr(o, 'selected', '');
        else removeAttr(o, 'selected');
      }
      return;
    }
    setAttr(this, 'value', val);
  }

  // <select>: the selected <option> (the first one when none is marked, as browsers do for single selects)
  private selectedOption(): MemoraElement | null {
    const opts = this.querySelectorAll('option');
    return opts.find((o) => hasAttr(o, 'selected')) ?? (hasAttr(this, 'multiple') ? null : opts[0] ?? null);
  }

  // HTMLOptionElement.text (whitespace collapsed) / HTMLAnchorElement.text etc. (textContent)
  public get text(): string {
    return this.localName === 'option' ? this.textContent.replace(/\s+/g, ' ').trim() : this.textContent;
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
    let sel: MemoraNode | null = this.parentNode;
    while (sel && !(sel instanceof MemoraElement && sel.localName === 'select')) sel = sel.parentNode;
    return sel instanceof MemoraElement ? sel.querySelectorAll('option').indexOf(this) : 0;
  }

  public get options(): MemoraElement[] {
    return this.localName === 'select' ? this.querySelectorAll('option') : [];
  }

  public get selectedIndex(): number {
    if (this.localName !== 'select') return -1;
    const opt = this.selectedOption();
    return opt ? this.querySelectorAll('option').indexOf(opt) : -1;
  }

  public set selectedIndex(i: number) {
    if (this.localName !== 'select') return;
    this.querySelectorAll('option').forEach((o, idx) => (idx === i ? setAttr(o, 'selected', '') : removeAttr(o, 'selected')));
  }

  public getBoundingClientRect(): BoundingRect {
    // An explicitly assigned box wins; otherwise the estimated layout (dom/layout.ts) when installed
    if (this._layoutBox || !geometryProvider) return { ...this.layoutBox };
    return geometryProvider(this);
  }

  // EventTarget implementation
  public addEventListener(type: string, listener: EventCallback | { handleEvent(event: any): void }, options?: boolean | ListenerOptions): void {
    if (!listener) return;
    const o: ListenerOptions = typeof options === 'object' && options ? options : { capture: !!options };
    if (o.signal?.aborted) return;
    const map = (this._listeners ??= new Map());
    const list = map.get(type);
    const capture = !!o.capture;
    if (list?.some((l: Listener) => l.fn === listener && l.capture === capture)) return;
    const entry: Listener = { fn: listener, capture, once: !!o.once };
    if (list) list.push(entry); else map.set(type, [entry]);
    o.signal?.addEventListener('abort', () => this.removeEventListener(type, listener, capture));
  }

  public removeEventListener(type: string, listener: EventCallback | { handleEvent(event: any): void }, options?: boolean | { capture?: boolean }): void {
    const list = this._listeners?.get(type);
    const capture = typeof options === 'object' && options ? !!options.capture : !!options;
    const i = list ? list.findIndex(l => l.fn === listener && l.capture === capture) : -1;
    // A new array: a dispatch that is running keeps its own
    if (i >= 0) { list![i].removed = true; this._listeners!.set(type, list!.filter((_l, j) => j !== i)); }
  }

  public dispatchEvent(event: any): boolean {
    if (typeof event.preventDefault !== 'function') {
      event.defaultPrevented = event.defaultPrevented || false;
      event.preventDefault = function () { if (this.cancelable !== false) this.defaultPrevented = true; };
      event.stopPropagation = function () { this.__stopped = true; };
      event.stopImmediatePropagation = function () { this.__stopped = this.__immediateStopped = true; };
    }
    if (event.__stopped) event.__stopped = event.__immediateStopped = false;
    const target = event.target ?? this;
    const path = eventPath(this, event);
    // For composedPath()
    if (this[REALM]) Object.defineProperty(event, '__path', { value: path.map(p => p.node), configurable: true, enumerable: false });
    const enter = (step: PathStep) => {
      if (step.target !== event.target && step.node !== this) event.target = step.target;
      event.currentTarget = step.node;
    };
    event.eventPhase = 1;
    for (let i = path.length - 1; i > 0 && !event.__stopped; i--) {
      if (!path[i].node._listeners?.has(event.type)) continue;
      enter(path[i]);
      invoke(path[i].node, event, true);
    }
    if (!event.__stopped) {
      event.target = target;
      event.currentTarget = this;
      event.eventPhase = 2;
      invoke(this, event, true);
      if (!event.__stopped) invoke(this, event, false);
    }
    if (event.bubbles !== false) {
      event.eventPhase = 3;
      for (let i = 1; i < path.length && !event.__stopped; i++) {
        enter(path[i]);
        invoke(path[i].node, event, false);
      }
      // Then the window, except for "load"
      const top = path[path.length - 1].node;
      if (!event.__stopped && top.nodeType === 9 && event.type !== 'load') (top as any).__window?.(event);
    }
    return !event.defaultPrevented;
  }

  // dispatchEvent for the engine itself (a click, typed text): page listeners get the page's time limit
  public _emit(event: any): boolean {
    const realm = this[REALM];
    if (!realm) return this.dispatchEvent(event);
    if (!hears(this, event)) return !event.defaultPrevented;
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

function elementById(root: MemoraNode, id: string): MemoraElement | null {
  // Tree walk instead of a "#id" selector: ids may contain characters that are not valid CSS
  const wanted = String(id);
  if (!wanted) return null;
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

const SHADOW_HOSTS = new Set(['article', 'aside', 'blockquote', 'body', 'div', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'main', 'nav', 'p', 'section', 'span']);

export class MemoraShadowRoot extends MemoraFragment {
  static [Symbol.hasInstance](o: any): boolean { return isNode(o) && o.nodeType === 11 && (o as any).host !== undefined; }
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
  private read(): string[] { return [...new Set((getAttr(this.owner, this.attribute) ?? '').split(/\s+/).filter(Boolean))]; }
  private write(tokens: Iterable<string>): void { setAttr(this.owner, this.attribute, [...tokens].join(' ')); }
  get length(): number { return this.read().length; }
  get value(): string { return getAttr(this.owner, this.attribute) ?? ''; }
  set value(v: string) { setAttr(this.owner, this.attribute, String(v)); }
  item(i: number): string | null { return this.read()[i] ?? null; }
  contains(token: string): boolean { return this.read().includes(String(token)); }
  add(...tokens: string[]): void { this.write(new Set([...this.read(), ...tokens.map(String)])); }
  remove(...tokens: string[]): void {
    const now = this.read();
    if (now.length) this.write(now.filter(t => !tokens.map(String).includes(t)));
  }
  toggle(token: string, force?: boolean): boolean {
    const on = force ?? !this.contains(token);
    if (on) this.add(token); else this.remove(token);
    return on;
  }
  replace(token: string, next: string): boolean {
    const now = this.read();
    if (!now.includes(token)) return false;
    this.write(new Set(now.map(t => (t === token ? String(next) : t))));
    return true;
  }
  forEach(fn: (token: string, i: number, list: MemoraTokenList) => void, thisArg?: any): void { this.read().forEach((t, i) => fn.call(thisArg, t, i, this)); }
  entries() { return this.read().entries(); }
  keys() { return this.read().keys(); }
  values() { return this.read().values(); }
  [Symbol.iterator]() { return this.read().values(); }
  toString(): string { return this.value; }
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
  public inlineHandlerCompiler?: (code: string) => Function;
  // The <script> element whose code is currently running (null outside page script execution)
  public currentScript: MemoraElement | null = null;

  constructor() {
    super('#document');
  }

  // document.cookie, bound by the page to its cookie jar ("" and no-op for a detached document)
  public cookieAccessor?: { get(): string; set(value: string): void };

  public get cookie(): string {
    return this.cookieAccessor ? this.cookieAccessor.get() : '';
  }

  public set cookie(value: string) {
    this.cookieAccessor?.set(String(value));
  }

  public get title(): string {
    const titleEl = this.querySelector('title');
    return titleEl ? titleEl.textContent : '';
  }

  public set title(val: string) {
    let titleEl = this.querySelector('title');
    if (!titleEl) {
      const head = this.querySelector('head') || this;
      titleEl = make(this, MemoraElement, 'title');
      insertNode(head, titleEl);
    }
    titleEl.textContent = val;
  }

  public get documentElement(): MemoraElement {
    const html = this.querySelector('html');
    return html || this;
  }

  public get head(): MemoraElement | null {
    return this.querySelector('head');
  }

  public get body(): MemoraElement | null {
    return this.querySelector('body');
  }

  public createElement(tagName: string): MemoraElement {
    const el = make(this, MemoraElement, tagName);
    el._creatorDocument = this;
    if (el.localName === 'script' || el.localName === 'link') this[REALM]?.unstarted.add(el);
    reactions?.created(el);
    return el;
  }

  public createTextNode(data: string): MemoraTextNode {
    const t = make(this, MemoraTextNode, data);
    t._creatorDocument = this;
    return t;
  }

  // URL of the page showing this document (document.URL / baseURI), bound by the page
  public locationAccessor?: () => string;

  public get URL(): string {
    return this.locationAccessor ? this.locationAccessor() : 'about:blank';
  }

  public getElementById(id: string): MemoraElement | null { return elementById(this, id); }

  public getElementsByTagName(tagName: string): MemoraElement[] {
    return this.querySelectorAll(tagName);
  }

  public getElementsByClassName(className: string): MemoraElement[] {
    return this.querySelectorAll(`.${className}`);
  }
}

const RAW_TEXT_ELEMENTS = new Set(['style', 'script', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Attr node for the NamedNodeMap view. Members live on the prototype, as in browsers
// (JSON.stringify(attr) is "{}" and never walks into the DOM); value writes go through setAttribute.
export class MemoraAttr {
  constructor(private readonly owner: MemoraElement, public readonly name: string) {}
  get localName() { return this.name; }
  get nodeName() { return this.name; }
  get nodeType() { return 2; }
  get specified() { return true; }
  get namespaceURI() { return null; }
  get prefix() { return null; }
  get ownerElement() { return this.owner; }
  get value() { return getAttr(this.owner, this.name) ?? ''; }
  set value(v: string) { setAttr(this.owner, this.name, String(v)); }
  get nodeValue() { return this.value; }
  get textContent() { return this.value; }
  toJSON() { return {}; }
}

function makeAttr(owner: MemoraElement, name: string) {
  return make(owner, MemoraAttr, owner, name);
}

function createNamedNodeMap(owner: MemoraElement): any {
  const names = () => Array.from(owner.attributeMap.keys());
  const api: Record<string | symbol, any> = {
    item: (i: number) => { const n = names()[i]; return n === undefined ? null : makeAttr(owner, n); },
    getNamedItem: (n: string) => hasAttr(owner, n) ? makeAttr(owner, String(n).toLowerCase()) : null,
    getNamedItemNS: (_ns: string | null, n: string) => api.getNamedItem(n),
    removeNamedItem: (n: string) => {
      const a = api.getNamedItem(n);
      if (!a) throw new Error(`Failed to execute 'removeNamedItem' on 'NamedNodeMap': No item with name '${n}' was found.`);
      const value = a.value;
      removeAttr(owner, n);
      return { name: a.name, localName: a.name, nodeName: a.name, nodeType: 2, value, ownerElement: null };
    },
    setNamedItem: (attr: { name: string; value: string }) => { setAttr(owner, attr.name, attr.value); return null; },
    [Symbol.iterator]: function* () { for (const n of names()) yield makeAttr(owner, n); },
    [Symbol.toStringTag]: 'NamedNodeMap',
  };
  return new Proxy(api, {
    get(target, prop) {
      if (prop === 'length') return owner.attributeMap.size;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return target.item(Number(prop)) ?? undefined;
      if (prop in target) return target[prop];
      // Named access (attributes.href / attributes['data-x']), as in browsers
      if (typeof prop === 'string' && hasAttr(owner, prop)) return makeAttr(owner, prop.toLowerCase());
      return undefined;
    },
    has(target, prop) {
      if (prop === 'length' || prop in target) return true;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return Number(prop) < owner.attributeMap.size;
      return typeof prop === 'string' && hasAttr(owner, prop);
    },
    ownKeys() { return names().map((_, i) => String(i)); },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string' && /^\d+$/.test(prop) && Number(prop) < owner.attributeMap.size) {
        return { value: target.item(Number(prop)), enumerable: true, configurable: true, writable: false };
      }
      return undefined;
    },
  });
}

