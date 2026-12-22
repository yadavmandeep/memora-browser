import { MemoraDocument, MemoraElement, MemoraNode, setElementReactions } from './node.js';

// Custom elements (autonomous ones; `is=""` is not supported). One registry per document's page realm: defining a
// name upgrades the elements already in the document, later ones upgrade when they are created or inserted.

interface Definition {
  name: string;
  ctor: new () => MemoraElement;
  observed: Set<string>;
}

const VALID_NAME = /^[a-z][^A-Z\s/>\0]*-[^A-Z\s/>\0]*$/;
const RESERVED = new Set(['annotation-xml', 'color-profile', 'font-face', 'font-face-src', 'font-face-uri', 'font-face-format', 'font-face-name', 'missing-glyph']);
const registries = new WeakMap<MemoraDocument, CustomElementRegistry>();
const upgraded = new WeakMap<MemoraElement, Definition>();
const failed = new WeakSet<MemoraElement>();

export class CustomElementRegistry {
  private byName = new Map<string, Definition>();
  private byCtor = new Map<Function, Definition>();
  private waiting = new Map<string, { promise: Promise<any>; resolve: (ctor: any) => void }>();
  // The element HTMLElement's constructor returns while an upgrade runs it
  private constructing: MemoraElement[] = [];

  constructor(
    private readonly document: MemoraDocument,
    private readonly reportError: (err: unknown) => void,
    // Creates promises in the page's realm
    private readonly newPromise: (executor: (resolve: (v: any) => void, reject: (e: any) => void) => void) => Promise<any>,
  ) {
    registries.set(document, this);
  }

  public define(name: string, ctor: any, options?: { extends?: string }): void {
    name = String(name);
    if (typeof ctor !== 'function' || !ctor.prototype) throw new TypeError("Failed to execute 'define' on 'CustomElementRegistry': parameter 2 is not a constructor.");
    if (!VALID_NAME.test(name) || RESERVED.has(name)) throw new DOMException(`"${name}" is not a valid custom element name`, 'SyntaxError');
    if (this.byName.has(name)) throw new DOMException(`the name "${name}" has already been used with this registry`, 'NotSupportedError');
    if (this.byCtor.has(ctor)) throw new DOMException('this constructor has already been used with this registry', 'NotSupportedError');
    if (options?.extends) throw new DOMException('customized built-in elements are not supported', 'NotSupportedError');
    const observed = typeof ctor.prototype.attributeChangedCallback === 'function' ? [...(ctor.observedAttributes ?? [])].map(a => String(a).toLowerCase()) : [];
    const def: Definition = { name, ctor, observed: new Set(observed) };
    this.byName.set(name, def);
    this.byCtor.set(ctor, def);
    installReactions();
    for (const el of descendants(this.document)) if (el.localName === name) this.upgradeElement(el);
    this.waiting.get(name)?.resolve(ctor);
    this.waiting.delete(name);
  }

  public get(name: string): any { return this.byName.get(String(name))?.ctor; }
  public getName(ctor: Function): string | null { return this.byCtor.get(ctor)?.name ?? null; }

  public whenDefined(name: string): Promise<any> {
    name = String(name);
    if (!VALID_NAME.test(name)) return this.newPromise((_r, reject) => reject(new DOMException(`"${name}" is not a valid custom element name`, 'SyntaxError')));
    const def = this.byName.get(name);
    if (def) return this.newPromise(resolve => resolve(def.ctor));
    let entry = this.waiting.get(name);
    if (!entry) {
      let resolve!: (ctor: any) => void;
      const promise = this.newPromise(r => { resolve = r; });
      entry = { promise, resolve };
      this.waiting.set(name, entry);
    }
    return entry.promise;
  }

  public upgrade(root: MemoraNode): void {
    for (const el of descendants(root)) this.upgradeElement(el);
  }

  // Body of `new HTMLElement()`, reached through super() of a page's element class
  public construct(newTarget: Function): MemoraElement {
    const def = this.byCtor.get(newTarget);
    if (!def) throw new TypeError('Illegal constructor');
    let el = this.constructing.pop();
    if (el) Object.setPrototypeOf(el, newTarget.prototype);
    else {
      el = Reflect.construct(MemoraElement, [def.name], newTarget) as MemoraElement;
      el._creatorDocument = this.document;
    }
    upgraded.set(el, def);
    return el;
  }

  public upgradeElement(el: MemoraElement): void {
    const def = this.byName.get(el.localName);
    if (!def || upgraded.has(el) || failed.has(el)) return;
    const depth = this.constructing.length;
    this.constructing.push(el);
    try {
      if ((new def.ctor() as unknown) !== el) throw new TypeError('The custom element constructor returned a different element');
    } catch (err) {
      failed.add(el);
      upgraded.delete(el);
      this.reportError(err);
      return;
    } finally {
      this.constructing.length = depth;
    }
    for (const [name, value] of el.attributeMap) if (def.observed.has(name)) this.call(el, 'attributeChangedCallback', name, null, value, null);
    if (el.isConnected) this.call(el, 'connectedCallback');
  }

  public attributeChanged(el: MemoraElement, name: string, old: string | null, value: string | null): void {
    if (upgraded.get(el)?.observed.has(name)) this.call(el, 'attributeChangedCallback', name, old, value, null);
  }

  public call(el: MemoraElement, callback: string, ...args: any[]): void {
    const fn = (upgraded.get(el)?.ctor.prototype as any)?.[callback];
    if (typeof fn !== 'function') return;
    try { fn.apply(el, args); } catch (err) { this.reportError(err); }
  }
}

// Snapshot of the elements in a subtree (callbacks may change the tree), in document order
function descendants(root: MemoraNode): MemoraElement[] {
  const out: MemoraElement[] = [];
  const walk = (n: MemoraNode) => {
    if (n.nodeType === 1) out.push(n as MemoraElement);
    for (const c of n._kids) walk(c);
  };
  walk(root);
  return out;
}

const registryOf = (node: MemoraNode) => {
  const doc = node instanceof MemoraDocument ? node : node.ownerDocument;
  return doc ? registries.get(doc) : undefined;
};

// DOM mutations report here only once some page has defined an element
let installed = false;
function installReactions(): void {
  if (installed) return;
  installed = true;
  setElementReactions({
    created: el => registryOf(el)?.upgradeElement(el),
    inserted: node => {
      const registry = registryOf(node);
      if (!registry || !node.isConnected) return;
      for (const el of descendants(node)) {
        if (upgraded.has(el)) { if (el.isConnected) registry.call(el, 'connectedCallback'); }
        else registry.upgradeElement(el);
      }
    },
    removed: (node, parent) => {
      const registry = parent.isConnected ? registryOf(parent) : undefined;
      if (registry) for (const el of descendants(node)) registry.call(el, 'disconnectedCallback');
    },
    attribute: (el, name, old, value) => { if (upgraded.has(el)) registryOf(el)?.attributeChanged(el, name, old, value); },
  });
}
