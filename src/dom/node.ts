import { NodeType, BoundingRect } from '../types/index.js';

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

export abstract class MemoraNode {
  public abstract nodeType: NodeType;
  public parentNode: MemoraElement | null = null;
  public childNodes: MemoraNode[] = [];

  public abstract get textContent(): string;
  public abstract set textContent(val: string);

  public appendChild<T extends MemoraNode>(child: T): T {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this as any;
    this.childNodes.push(child);
    mutationVersion++;
    return child;
  }

  public removeChild<T extends MemoraNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      mutationVersion++;
    }
    return child;
  }

  public insertBefore<T extends MemoraNode>(newChild: T, refChild: MemoraNode | null): T {
    if (!refChild) {
      return this.appendChild(newChild);
    }
    const idx = this.childNodes.indexOf(refChild);
    if (idx === -1) {
      return this.appendChild(newChild);
    }
    if (newChild.parentNode) {
      newChild.parentNode.removeChild(newChild);
    }
    newChild.parentNode = this as any;
    this.childNodes.splice(idx, 0, newChild);
    mutationVersion++;
    return newChild;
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

  public get parentElement(): MemoraElement | null {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  // Document that created this node (document.createElement / createTextNode): ownerDocument stays
  // set while the node is detached, as in browsers
  public _creatorDocument?: MemoraDocument;

  public get ownerDocument(): MemoraDocument | null {
    let cur: MemoraNode = this;
    while (cur.parentNode) cur = cur.parentNode;
    if (this instanceof MemoraDocument) return null;
    return cur instanceof MemoraDocument ? cur : (this._creatorDocument ?? null);
  }

  public get isConnected(): boolean {
    let cur: MemoraNode = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur instanceof MemoraDocument;
  }

  public getRootNode(): MemoraNode {
    let cur: MemoraNode = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }

  public get firstChild(): MemoraNode | null {
    return this.childNodes[0] ?? null;
  }

  public get lastChild(): MemoraNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  public get nextSibling(): MemoraNode | null {
    const sibs = this.parentNode?.childNodes;
    return sibs ? sibs[sibs.indexOf(this) + 1] ?? null : null;
  }

  public get previousSibling(): MemoraNode | null {
    const sibs = this.parentNode?.childNodes;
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
    return this.childNodes.length > 0;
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

export class MemoraTextNode extends MemoraNode {
  public nodeType: NodeType = 3;
  public data: string;

  public get nodeName(): string {
    return '#text';
  }

  public get wholeText(): string {
    return this.data;
  }

  constructor(data: string) {
    super();
    this.data = data;
  }

  public get textContent(): string {
    return this.data;
  }

  public set textContent(val: string) {
    this.data = val;
    mutationVersion++;
  }
}

export class MemoraCommentNode extends MemoraNode {
  public nodeType: NodeType = 8;
  public data: string;

  public get nodeName(): string {
    return '#comment';
  }

  constructor(data: string) {
    super();
    this.data = data;
  }

  public get textContent(): string {
    return this.data;
  }

  public set textContent(val: string) {
    this.data = val;
  }
}

export class MemoraElement extends MemoraNode {
  public nodeType: NodeType = 1;
  // Lowercase element name (HTML parser normalises case). Internal code compares against this.
  public localName: string;
  // Attribute map, allocated on first write/access (many elements have no attributes)
  private _attrs?: Map<string, string>;

  // Internal attribute store (name -> value, insertion order). Engine code uses this.
  public get attributeMap(): Map<string, string> {
    return (this._attrs ??= new Map());
  }

  // DOM `element.attributes`: a NamedNodeMap view (length, [i], item(), getNamedItem(), iterates Attr
  // objects) as page scripts and tools such as Playwright's trace snapshotter expect it.
  private _attrView?: any;
  public get attributes(): any {
    return (this._attrView ??= createNamedNodeMap(this));
  }

  public set attributes(map: Map<string, string>) {
    this._attrs = map;
  }
  // Created on first addEventListener (most elements never get a listener)
  private eventListeners?: Map<string, Set<EventCallback>>;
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
  public readonly shadowRoot = null;

  public get children(): MemoraElement[] {
    return this.childNodes.filter((c): c is MemoraElement => c.nodeType === 1);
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
    return this.getAttribute('id') || '';
  }

  public set id(val: string) {
    this.setAttribute('id', val);
  }

  public get className(): string {
    return this.getAttribute('class') || '';
  }

  public set className(val: string) {
    this.setAttribute('class', val);
  }

  public get classList(): {
    contains: (cls: string) => boolean;
    add: (...classes: string[]) => void;
    remove: (...classes: string[]) => void;
    toggle: (cls: string) => boolean;
  } {
    return {
      contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
      add: (...classes: string[]) => {
        const cur = new Set(this.className.split(/\s+/).filter(Boolean));
        classes.forEach(c => cur.add(c));
        this.className = Array.from(cur).join(' ');
      },
      remove: (...classes: string[]) => {
        const cur = new Set(this.className.split(/\s+/).filter(Boolean));
        classes.forEach(c => cur.delete(c));
        this.className = Array.from(cur).join(' ');
      },
      toggle: (cls: string) => {
        const cur = new Set(this.className.split(/\s+/).filter(Boolean));
        const has = cur.has(cls);
        if (has) cur.delete(cls); else cur.add(cls);
        this.className = Array.from(cur).join(' ');
        return !has;
      }
    };
  }

  public getAttribute(name: string): string | null {
    return this._attrs?.get(name.toLowerCase()) ?? null;
  }

  public setAttribute(name: string, value: string): void {
    (this._attrs ??= new Map()).set(name.toLowerCase(), String(value));
    mutationVersion++;
  }

  public hasAttribute(name: string): boolean {
    return this._attrs?.has(name.toLowerCase()) ?? false;
  }

  public removeAttribute(name: string): void {
    this._attrs?.delete(name.toLowerCase());
    mutationVersion++;
  }

  public get textContent(): string {
    let text = '';
    for (const child of this.childNodes) {
      text += child.textContent;
    }
    return text;
  }

  public set textContent(val: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    mutationVersion++;
    if (val !== null && val !== undefined && val !== '') {
      this.appendChild(new MemoraTextNode(String(val)));
    }
  }

  // ParentNode.append / prepend: nodes or strings (strings become text nodes)
  public append(...nodes: Array<MemoraNode | string>): void {
    for (const n of nodes) this.appendChild(typeof n === 'string' ? new MemoraTextNode(n) : n);
  }

  public prepend(...nodes: Array<MemoraNode | string>): void {
    const first = this.childNodes[0] ?? null;
    for (const n of nodes) this.insertBefore(typeof n === 'string' ? new MemoraTextNode(n) : n, first);
  }

  public get innerHTML(): string {
    // Raw-text elements serialize their text as-is (HTML serialization algorithm): CSS like
    // `a > b` or JS like `x && y` must not come back entity-escaped
    const raw = RAW_TEXT_ELEMENTS.has(this.localName);
    return this.childNodes.map(child => {
      if (child instanceof MemoraElement) return child.outerHTML;
      if (child instanceof MemoraTextNode) return raw ? child.data : escapeHtml(child.data);
      return '';
    }).join('');
  }

  public set innerHTML(html: string) {
    this.childNodes = [];
    mutationVersion++;
    if (fragmentParser) {
      fragmentParser(html, this);
    }
  }

  public get outerHTML(): string {
    const attrs = Array.from(this._attrs?.entries() ?? [])
      .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
      .join('');
    
    const selfClosing = ['img', 'br', 'hr', 'input', 'meta', 'link'].includes(this.localName);
    if (selfClosing && this.childNodes.length === 0) {
      return `<${this.localName}${attrs} />`;
    }
    return `<${this.localName}${attrs}>${this.innerHTML}</${this.localName}>`;
  }

  // <input type=file>: the selected files (WHATWG File objects), set by setInputFiles / DataTransfer
  private _files?: File[];

  public get isFileInput(): boolean {
    return this.localName === 'input' && (this.getAttribute('type') || '').toLowerCase() === 'file';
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
      const v = this.getAttribute('value');
      return v !== null ? v : this.textContent.replace(/\s+/g, ' ').trim();
    }
    // HTML "default/on" value mode: a checkbox or radio without a value attribute has the value "on"
    if (this.localName === 'input' && /^(checkbox|radio)$/i.test(this.getAttribute('type') || '')) {
      const v = this.getAttribute('value');
      return v !== null ? v : 'on';
    }
    return this.getAttribute('value') || '';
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
        if (o.value === target) o.setAttribute('selected', '');
        else o.removeAttribute('selected');
      }
      return;
    }
    this.setAttribute('value', val);
  }

  // <select>: the selected <option> (the first one when none is marked, as browsers do for single selects)
  private selectedOption(): MemoraElement | null {
    const opts = this.querySelectorAll('option');
    return opts.find((o) => o.hasAttribute('selected')) ?? (this.hasAttribute('multiple') ? null : opts[0] ?? null);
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
    const l = this.getAttribute('label');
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
    this.querySelectorAll('option').forEach((o, idx) => (idx === i ? o.setAttribute('selected', '') : o.removeAttribute('selected')));
  }

  public getBoundingClientRect(): BoundingRect {
    // An explicitly assigned box wins; otherwise the estimated layout (dom/layout.ts) when installed
    if (this._layoutBox || !geometryProvider) return { ...this.layoutBox };
    return geometryProvider(this);
  }

  // EventTarget implementation
  public addEventListener(type: string, listener: EventCallback): void {
    const map = (this.eventListeners ??= new Map());
    if (!map.has(type)) {
      map.set(type, new Set());
    }
    map.get(type)!.add(listener);
  }

  public removeEventListener(type: string, listener: EventCallback): void {
    this.eventListeners?.get(type)?.delete(listener);
  }

  public dispatchEvent(event: any): boolean {
    if (typeof event.preventDefault !== 'function') {
      event.defaultPrevented = event.defaultPrevented || false;
      event.preventDefault = function () { if (this.cancelable !== false) this.defaultPrevented = true; };
      event.stopPropagation = function () { this.__stopped = true; };
    }
    event.currentTarget = this;

    let propHandler = (this as any)[`on${event.type}`];
    const inlineCode = typeof propHandler !== 'function' ? this.getAttribute(`on${event.type}`) : null;
    if (inlineCode) {
      const compile = this.ownerDocument?.inlineHandlerCompiler;
      if (compile) {
        try {
          propHandler = compile(inlineCode);
        } catch (err) {
          console.error(`[MemoraDOM] Invalid inline on${event.type} handler:`, err);
        }
      }
    }
    if (typeof propHandler === 'function') {
      try {
        if (propHandler.call(this, event) === false) event.preventDefault();
      } catch (err) {
        console.error(`[MemoraDOM] Error in on${event.type} handler:`, err);
      }
    }

    const listeners = this.eventListeners?.get(event.type);
    if (listeners) {
      for (const listener of listeners) {
        try {
          listener.call(this, event);
        } catch (err) {
          console.error(`[MemoraDOM] Error in ${event.type} listener:`, err);
        }
      }
    }
    // Bubble up to parent
    if (this.parentNode && event.bubbles !== false && !event.__stopped) {
      this.parentNode.dispatchEvent(event);
    }
    return !event.defaultPrevented;
  }

  // Returns false when a listener called preventDefault()
  public click(): boolean {
    return this.dispatchEvent({
      type: 'click',
      target: this,
      currentTarget: this,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
    });
  }

  public focus(): void {
    this.dispatchEvent({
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

export class MemoraDocument extends MemoraElement {
  public nodeType: NodeType = 9;
  public readonly readyState = 'complete';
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
      titleEl = new MemoraElement('title');
      head.appendChild(titleEl);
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
    const el = new MemoraElement(tagName);
    el._creatorDocument = this;
    return el;
  }

  public createTextNode(data: string): MemoraTextNode {
    const t = new MemoraTextNode(data);
    t._creatorDocument = this;
    return t;
  }

  // URL of the page showing this document (document.URL / baseURI), bound by the page
  public locationAccessor?: () => string;

  public get URL(): string {
    return this.locationAccessor ? this.locationAccessor() : 'about:blank';
  }

  public getElementById(id: string): MemoraElement | null {
    // Tree walk instead of a "#id" selector: ids may contain characters that are not valid CSS
    const wanted = String(id);
    if (!wanted) return null;
    const stack: MemoraNode[] = [this];
    while (stack.length) {
      const node = stack.pop()!;
      if (node !== this && node.nodeType === 1 && (node as MemoraElement).getAttribute('id') === wanted) return node as MemoraElement;
      const kids = node.childNodes;
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return null;
  }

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
class MemoraAttr {
  constructor(private readonly owner: MemoraElement, public readonly name: string) {}
  get localName() { return this.name; }
  get nodeName() { return this.name; }
  get nodeType() { return 2; }
  get specified() { return true; }
  get namespaceURI() { return null; }
  get prefix() { return null; }
  get ownerElement() { return this.owner; }
  get value() { return this.owner.getAttribute(this.name) ?? ''; }
  set value(v: string) { this.owner.setAttribute(this.name, String(v)); }
  get nodeValue() { return this.value; }
  get textContent() { return this.value; }
  toJSON() { return {}; }
}

function makeAttr(owner: MemoraElement, name: string) {
  return new MemoraAttr(owner, name);
}

function createNamedNodeMap(owner: MemoraElement): any {
  const names = () => Array.from(owner.attributeMap.keys());
  const api: Record<string | symbol, any> = {
    item: (i: number) => { const n = names()[i]; return n === undefined ? null : makeAttr(owner, n); },
    getNamedItem: (n: string) => owner.hasAttribute(n) ? makeAttr(owner, String(n).toLowerCase()) : null,
    getNamedItemNS: (_ns: string | null, n: string) => api.getNamedItem(n),
    removeNamedItem: (n: string) => {
      const a = api.getNamedItem(n);
      if (!a) throw new Error(`Failed to execute 'removeNamedItem' on 'NamedNodeMap': No item with name '${n}' was found.`);
      const value = a.value;
      owner.removeAttribute(n);
      return { name: a.name, localName: a.name, nodeName: a.name, nodeType: 2, value, ownerElement: null };
    },
    setNamedItem: (attr: { name: string; value: string }) => { owner.setAttribute(attr.name, attr.value); return null; },
    [Symbol.iterator]: function* () { for (const n of names()) yield makeAttr(owner, n); },
    [Symbol.toStringTag]: 'NamedNodeMap',
  };
  return new Proxy(api, {
    get(target, prop) {
      if (prop === 'length') return owner.attributeMap.size;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return target.item(Number(prop)) ?? undefined;
      if (prop in target) return target[prop];
      // Named access (attributes.href / attributes['data-x']), as in browsers
      if (typeof prop === 'string' && owner.hasAttribute(prop)) return makeAttr(owner, prop.toLowerCase());
      return undefined;
    },
    has(target, prop) {
      if (prop === 'length' || prop in target) return true;
      if (typeof prop === 'string' && /^\d+$/.test(prop)) return Number(prop) < owner.attributeMap.size;
      return typeof prop === 'string' && owner.hasAttribute(prop);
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

