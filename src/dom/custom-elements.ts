import {
  MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, REALM, documentOf, elementReactions, isForeign, makeElement, setElementReactions, setParsedHook, setRegistryHooks, setShadowRules,
} from './node.js';
import { providers } from './faces.js';
import { HTML_NS, RESERVED_NAMES, isCustomName, isElementName } from './names.js';

// Custom elements (HTML Standard, "Custom elements"): autonomous ones, customized built-ins (`is`), and registries of
// their own for parts of a page. Callbacks a DOM member causes wait until it is done, see `enter` and `leave`

type State = 'undefined' | 'failed' | 'precustomized' | 'custom';
interface Reaction { callback?: Function; args: any[]; upgrade?: Definition }
// What an element knows about being custom (MemoraElement._ce)
interface Custom { state: State; def?: Definition; queue: Reaction[]; running?: number }

export interface Definition {
  registry: Registry;
  name: string;
  localName: string;
  ctor: any;
  observed: Set<string>;
  callbacks: Record<string, Function | undefined>;
  formAssociated: boolean;
  noInternals: boolean;
  noShadow: boolean;
  // The elements an upgrade is running for; null: super() has returned it already
  building: Array<MemoraElement | null>;
}

// What a page gives its registries
export interface ElementHost {
  document: MemoraDocument;
  report(err: unknown): void;
  // Calls page code under the time limit of the page; errors are reported
  run<T>(fn: () => T): T | undefined;
  // Creates promises in the page's realm
  newPromise(executor: (resolve: (v: any) => void, reject: (e: any) => void) => void): Promise<any>;
  // The class of an HTML name (HTMLDivElement)
  classOf(localName: string): string;
}

const LIFECYCLE = ['connectedCallback', 'disconnectedCallback', 'connectedMoveCallback', 'adoptedCallback', 'attributeChangedCallback'];
const OF_FORMS = ['formAssociatedCallback', 'formResetCallback', 'formDisabledCallback', 'formStateRestoreCallback'];

const customOf = (el: MemoraElement): Custom | undefined => el._ce;
export const definitionOf = (el: MemoraElement): Definition | undefined => { const c = customOf(el); return c && (c.state === 'custom' || c.state === 'precustomized') ? c.def : undefined; };
const isCustom = (el: MemoraElement) => customOf(el)?.state === 'custom';
const isHtml = (el: MemoraElement) => el.nodeType === 1 && !isForeign(el);

// ---- Which registry an element belongs to. Undefined on the node itself: the one of its document's window

const globals = new WeakMap<MemoraDocument, Registry>();
const ownDocuments = new WeakMap<MemoraDocument, Registry>();
export const documentRegistry = (doc: MemoraDocument): Registry | null => globals.get(doc) ?? ownDocuments.get(doc) ?? null;
export function registryOf(node: MemoraNode): Registry | null {
  if (node.nodeType === 9) return documentRegistry(node as MemoraDocument);
  const own = (node as MemoraElement)._registry;
  if (own !== undefined) return own;
  const doc = documentOf(node);
  return (doc && globals.get(doc)) ?? null;
}
export function setRegistry(node: MemoraElement, registry: Registry | null): void {
  const doc = documentOf(node);
  // That of the window is not kept: it changes with the document
  if (registry?.isScoped === false && doc && globals.get(doc) === registry) { if (node._registry !== undefined) node._registry = undefined; return; }
  node._registry = registry;
  watchRegistries();
}
let watching = false;
function watchRegistries(): void {
  if (watching) return;
  watching = true;
  setParsedHook(fragmentParsed);
  setRegistryHooks({
    of: registryOf,
    created(el, doc, registry) {
      registry = given(registry, "Failed to read the 'customElementRegistry' property");
      if (registry !== undefined) {
        if (registry && !registry.isScoped && globals.get(doc) !== registry) throw new DOMException('The registry belongs to another window.', 'NotSupportedError');
        setRegistry(el, registry);
      } else if (el.nodeType === 11) { if ((el as MemoraShadowRoot).host._registry !== undefined && !globals.has(doc)) el._registry = documentRegistry(doc) ?? undefined; }
      else { const own = ownDocuments.get(doc); if (own) el._registry = own; }
    },
  });
}

// ---- Reactions waiting to run: per DOM member that is running, the elements with any

const levels: Array<MemoraElement[] | null> = [];
// Definitions whose constructor an upgrade is running
const upgrading: Definition[] = [];
// After a script was stopped in the middle nothing of it goes on
export function forgetReactions(): void { levels.length = 0; for (const def of upgrading) def.building.length = 0; upgrading.length = 0; }

function runReactions(elements: MemoraElement[]): void {
  for (const el of elements) {
    const own = customOf(el);
    if (!own) continue;
    own.running = (own.running ?? 0) + 1;
    try {
      while (own.queue.length) {
        const r = own.queue.shift()!;
        const { upgrade } = r;
        if (upgrade) upgrade.registry.host.run(() => { try { upgradeNow(el, upgrade); } catch (err) { upgrade.registry.report(err); } });
        else own.def?.registry.host.run(() => r.callback!.apply(el, r.args));
      }
    } finally { own.running--; }
  }
}
function queueReaction(el: MemoraElement, reaction: Reaction): void {
  const own: Custom = (el._ce ??= { state: 'undefined', queue: [] });
  own.queue.push(reaction);
  // Its queue is being run already
  if (!levels.length) { if (!own.running) runReactions([el]); return; }
  (levels[levels.length - 1] ??= []).push(el);
}
export function react(el: MemoraElement, name: string, args: any[] = []): void {
  const callback = customOf(el)?.def?.callbacks[name];
  if (callback) queueReaction(el, { callback, args });
}
function tryUpgrade(el: MemoraElement): void {
  if (!el._is && !el.localName.includes('-')) return;
  const state = customOf(el)?.state;
  if (state && state !== 'undefined') return;
  const def = isHtml(el) ? registryOf(el)?.definitionFor(el.localName, el._is ?? null) : undefined;
  if (def) queueReaction(el, { upgrade: def, args: [] });
}

// Form-associated elements (element-internals.ts), once there is a class of them
let forms: typeof providers.forms;

function upgradeNow(el: MemoraElement, def: Definition): void {
  const own = customOf(el)!;
  if (own.state !== 'undefined') return;
  own.def = def;
  own.state = 'failed';
  for (const [key, value] of el._attrs ?? []) {
    const q = el._attrNs?.get(key);
    if (def.observed.has(q?.local ?? key)) react(el, 'attributeChangedCallback', [q?.local ?? key, null, value, q?.ns ?? null]);
  }
  if (el.isConnected) react(el, 'connectedCallback');
  def.building.push(el);
  upgrading.push(def);
  try {
    if (def.noShadow && el._shadow) throw new DOMException(`Failed to upgrade '${def.name}': it has a shadow root, which its definition disables.`, 'NotSupportedError');
    own.state = 'precustomized';
    if (construct(def) !== el) throw new TypeError('The custom element constructor did not produce the element being upgraded.');
  } catch (err) {
    own.state = 'failed';
    own.def = undefined;
    own.queue.length = 0;
    throw err;
  } finally {
    def.building.pop();
    upgrading.pop();
  }
  if (def.formAssociated) forms?.upgraded(el);
  own.state = 'custom';
}
// `new C()` in the registry of the definition: the same class may be defined in several
const constructing = new Map<Function, Registry>();
function construct(def: Definition): any {
  const before = constructing.get(def.ctor);
  constructing.set(def.ctor, def.registry);
  try { return new def.ctor(); } finally { if (before) constructing.set(def.ctor, before); else constructing.delete(def.ctor); }
}

// ---- Trees

const NO_ELEMENTS: MemoraElement[] = [];
// Elements and shadow roots of a subtree, shadow trees included, in order (callbacks may change the tree)
function within(root: MemoraNode): MemoraElement[] {
  if (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11) return NO_ELEMENTS;
  const out: MemoraElement[] = [];
  const walk = (n: MemoraElement) => {
    out.push(n);
    if (n._shadow) walk(n._shadow);
    for (const c of n._kids) if (c.nodeType === 1) walk(c as MemoraElement);
  };
  walk(root as MemoraElement);
  return out;
}

// DOM mutations report here only once some page has defined an element
let installed = false;
function installReactions(): void {
  if (installed) return;
  installed = true;
  setParsedHook(fragmentParsed);
  setShadowRules(
    el => { if (!el._is && !el.localName.includes('-')) return false; const c = customOf(el); return !!(c?.def ?? registryOf(el)?.definitionFor(el.localName, el._is ?? null))?.noShadow; },
    el => { const state = customOf(el)?.state; return state === 'custom' || state === 'precustomized'; },
  );
  setElementReactions({
    enter: () => { levels.push(null); },
    leave: () => { const elements = levels.pop(); if (elements) runReactions(elements); },
    create(doc, ns, local, prefix, is, registry) {
      if (is === null && !local.includes('-')) return null;
      const own = given(registry, "Failed to execute 'createElement' on 'Document'") ?? (registry === undefined ? documentRegistry(doc) : null);
      const def = own?.definitionFor(local, is);
      return def ? def.registry.create(def, doc, prefix) : null;
    },
    cloned: tryUpgrade,
    inserted(node) {
      if (node.nodeType !== 1 && !node._kids.length) return;
      const connected = node.isConnected;
      if (!connected && !forms) return;
      for (const el of within(node)) {
        if (el.nodeType !== 1) continue;
        if (!connected) { /* only its form may be another */ } else if (isCustom(el)) react(el, 'connectedCallback'); else tryUpgrade(el);
        forms?.inserted(el);
      }
    },
    removed(node, parent) {
      if (node.nodeType !== 1) return;
      const connected = parent.isConnected;
      if (!connected && !forms) return;
      for (const el of within(node)) {
        if (el.nodeType !== 1) continue;
        if (connected && isCustom(el)) react(el, 'disconnectedCallback');
        forms?.removed(el, parent);
      }
    },
    moved(node, parent) {
      for (const el of within(node)) {
        if (el.nodeType !== 1) continue;
        if (isCustom(el)) {
          if (customOf(el)?.def?.callbacks.connectedMoveCallback) react(el, 'connectedMoveCallback');
          else { react(el, 'disconnectedCallback'); react(el, 'connectedCallback'); }
        }
        forms?.removed(el, parent);
        forms?.inserted(el);
      }
    },
    adopted(el, from, to) {
      const own = el._registry;
      if (own === null || own?.isScoped === false) el._registry = undefined;
      if (from && from !== to && isCustom(el)) react(el, 'adoptedCallback', [from, to]);
    },
    attribute(el, name, old, value, ns) {
      const own = customOf(el);
      if (own?.state === 'custom') {
        const local = ns === null ? name : el._attrNs?.get(name)?.local ?? name.slice(name.indexOf(':') + 1);
        if (own.def!.observed.has(local)) react(el, 'attributeChangedCallback', [local, old, value, ns]);
      }
      forms?.attribute(el, name);
    },
  });
}

// ---- The registry

export class Registry {
  private readonly byName = new Map<string, Definition>();
  private readonly byCtor = new Map<Function, Definition>();
  private readonly waiting = new Map<string, { promise: Promise<any>; resolve: (ctor: any) => void }>();
  private defining = false;
  // Documents with elements of a scoped registry
  private readonly documents = new Set<MemoraDocument>();

  // `view`: what page code sees of it
  constructor(readonly host: ElementHost, readonly isScoped: boolean, readonly view: CustomElementRegistry) {
    if (isScoped) { this.documents.add(host.document); watchRegistries(); }
    else globals.set(host.document, this);
  }
  report(err: unknown): void { this.host.report((this.host.document as any)[REALM]?.fault(err) ?? err); }

  define(given: number, name: string, ctor: any, options?: { extends?: string }): void {
    if (given < 2) throw new TypeError(`Failed to execute 'define' on 'CustomElementRegistry': 2 arguments required, but only ${given} present.`);
    name = String(name);
    const failed = (why: string, kind = 'NotSupportedError') => new DOMException(`Failed to execute 'define' on 'CustomElementRegistry': ${why}`, kind);
    if (typeof ctor !== 'function') throw new TypeError("Failed to execute 'define' on 'CustomElementRegistry': parameter 2 is not of type 'Function'.");
    // Whether `new` works, without calling it
    try { new (new Proxy(ctor, { construct: () => ({}) }))(); } catch { throw new TypeError("Failed to execute 'define' on 'CustomElementRegistry': The callback provided as parameter 2 is not a constructor."); }
    const base = options === null || options === undefined || options.extends === undefined ? null : String(options.extends);
    if (!isCustomName(name)) throw failed(`"${name}" is not a valid custom element name`, 'SyntaxError');
    if (this.byName.has(name)) throw failed(`the name "${name}" has already been used with this registry`);
    if (this.byCtor.has(ctor)) throw failed('this constructor has already been used with this registry');
    let localName = name;
    if (base !== null) {
      if (this.isScoped) throw failed('"extends" is not supported by a scoped registry');
      if (isCustomName(base)) throw failed(`"${base}" is a valid custom element name`);
      if (!isElementName(base) || this.host.classOf(base) === 'HTMLUnknownElement') throw failed(`"${base}" is an unknown element`);
      localName = base;
    }
    if (this.defining) throw failed('this registry is already processing a definition');
    this.defining = true;
    const callbacks: Definition['callbacks'] = {};
    let observed: string[] = [];
    let disabled: string[] = [];
    let formAssociated = false;
    try {
      const { prototype } = ctor;
      if (prototype === null || (typeof prototype !== 'object' && typeof prototype !== 'function')) throw new TypeError("Failed to execute 'define' on 'CustomElementRegistry': constructor prototype is not an object");
      const take = (names: string[]) => { for (const key of names) {
        const fn = prototype[key];
        if (fn === undefined) continue;
        if (typeof fn !== 'function') throw new TypeError(`Failed to execute 'define' on 'CustomElementRegistry': "${key}" is not a callable object`);
        callbacks[key] = fn;
      } };
      const list = (key: string): string[] => {
        const value = ctor[key];
        if (value === undefined) return [];
        if (value === null || (typeof value !== 'object' && typeof value !== 'function') || typeof value[Symbol.iterator] !== 'function') throw new TypeError(`Failed to execute 'define' on 'CustomElementRegistry': The provided value cannot be converted to a sequence.`);
        return [...value].map(v => `${v}`);
      };
      take(LIFECYCLE);
      if (callbacks.attributeChangedCallback) observed = list('observedAttributes');
      disabled = list('disabledFeatures');
      formAssociated = !!ctor.formAssociated;
      if (formAssociated) { take(OF_FORMS); forms = providers.forms; }
    } finally { this.defining = false; }
    const def: Definition = { registry: this, name, localName, ctor, observed: new Set(observed), callbacks, formAssociated, noInternals: disabled.includes('internals'), noShadow: disabled.includes('shadow'), building: [] };
    this.byName.set(name, def);
    this.byCtor.set(ctor, def);
    installReactions();
    const reactions = elementReactions()!;
    reactions.enter();
    try {
      for (const doc of this.isScoped ? this.documents : [this.host.document]) {
        for (const el of within(doc)) if (el.localName === localName && (base === null || el._is === name)) tryUpgrade(el);
      }
    } finally { reactions.leave(); }
    this.waiting.get(name)?.resolve(ctor);
    this.waiting.delete(name);
  }

  get(name: string): any { return this.byName.get(String(name))?.ctor; }
  getName(ctor: Function): string | null {
    if (typeof ctor !== 'function') throw new TypeError("Failed to execute 'getName' on 'CustomElementRegistry': parameter 1 is not of type 'Function'.");
    return this.byCtor.get(ctor)?.name ?? null;
  }

  whenDefined(name: string): Promise<any> {
    name = String(name);
    if (!isCustomName(name)) {
      const err = new DOMException(`Failed to execute 'whenDefined' on 'CustomElementRegistry': "${name}" is not a valid custom element name`, 'SyntaxError');
      return this.host.newPromise((_r, reject) => reject((this.host.document as any)[REALM]?.fault(err) ?? err));
    }
    const def = this.byName.get(name);
    if (def) return this.host.newPromise(resolve => resolve(def.ctor));
    let entry = this.waiting.get(name);
    if (!entry) {
      let resolve!: (ctor: any) => void;
      const promise = this.host.newPromise(r => { resolve = r; });
      entry = { promise, resolve };
      this.waiting.set(name, entry);
    }
    return entry.promise;
  }

  upgrade(root: MemoraNode): void {
    if (!MemoraNode.isNode(root ?? {})) throw new TypeError("Failed to execute 'upgrade' on 'CustomElementRegistry': parameter 1 is not of type 'Node'.");
    for (const el of within(root)) if (el.nodeType === 1) tryUpgrade(el);
  }

  // Elements without a registry in a subtree get this one
  initialize(root: MemoraNode): void {
    if (!MemoraNode.isNode(root ?? {})) throw new TypeError("Failed to execute 'initialize' on 'CustomElementRegistry': parameter 1 is not of type 'Node'.");
    const doc = documentOf(root);
    const refuse = () => new DOMException("Failed to execute 'initialize' on 'CustomElementRegistry': The registry of the window can only be given to nodes of its document.", 'NotSupportedError');
    if (!this.isScoped && doc !== this.host.document) throw refuse();
    if (root.nodeType === 9 && !documentRegistry(root as MemoraDocument)) ownDocuments.set(root as MemoraDocument, this);
    else if (root.nodeType === 11 && (root as MemoraShadowRoot).host && registryOf(root) === null) { setRegistry(root as MemoraElement, this); if ((root as any)._keepsNull) (root as any)._keepsNull = false; }
    if (this.isScoped && doc) this.documents.add(doc);
    installReactions();
    const walk = (n: MemoraNode) => {
      if (n.nodeType === 1 && registryOf(n) === null) { setRegistry(n as MemoraElement, this); if (n.isConnected || customOf(n as MemoraElement) === undefined) tryUpgrade(n as MemoraElement); }
      for (const c of [...n._kids]) walk(c);
    };
    walk(root);
  }

  definitionFor(localName: string, is: string | null): Definition | undefined {
    const own = this.byName.get(localName);
    if (own?.localName === localName) return own;
    const built = is === null ? undefined : this.byName.get(is);
    return built?.localName === localName ? built : undefined;
  }

  // createElement() of a defined name
  create(def: Definition, doc: MemoraDocument, prefix: string | null): MemoraElement {
    const customized = def.name !== def.localName;
    if (customized) {
      const el = makeElement(doc, HTML_NS, def.localName, prefix);
      el._creatorDocument = doc;
      el._is = def.name;
      el._ce = { state: 'undefined', def, queue: [] } satisfies Custom;
      this.host.run(() => { try { upgradeNow(el, def); } catch (err) { this.report(err); } });
      return el;
    }
    let el: MemoraElement | undefined;
    this.host.run(() => {
      try {
        const made = construct(def);
        if (!MemoraNode.isNode(made ?? {}) || made.nodeType !== 1 || !isHtml(made)) throw new TypeError("Failed to execute 'createElement' on 'Document': The result must implement HTMLElement interface");
        const wrong = made._attrs?.size ? 'attributes' : made._kids.length ? 'children' : made.parentNode ? 'a parent' : documentOf(made) !== doc ? 'another document' : made.localName !== def.localName ? 'another name' : '';
        if (wrong) throw new DOMException(`Failed to execute 'createElement' on 'Document': The result must not have ${wrong}`, 'NotSupportedError');
        el = made;
      } catch (err) { this.report(err); }
    });
    if (!el) {
      el = makeElement(doc, HTML_NS, '#unknown', null);
      el.localName = def.localName;
      el._creatorDocument = doc;
      el._ce = { state: 'failed', queue: [] } satisfies Custom;
      if (this.isScoped) setRegistry(el, this);
    }
    if (prefix) el._prefix = prefix;
    return el;
  }

  // What super() of a page's element class comes to. `cls`: the class of the engine it ends in
  construct(newTarget: any, cls: string, own: Function): MemoraElement {
    const illegal = () => new TypeError(`Failed to construct '${cls}': Illegal constructor`);
    if (newTarget === own) throw illegal();
    const registry = constructing.get(newTarget) ?? this;
    const def = registry.byCtor.get(newTarget);
    if (!def) throw illegal();
    if (def.name === def.localName ? cls !== 'HTMLElement' : this.host.classOf(def.localName) !== cls) throw illegal();
    let proto = newTarget.prototype;
    if (proto === null || (typeof proto !== 'object' && typeof proto !== 'function')) proto = own.prototype;
    if (!def.building.length) {
      const target: any = function () {};
      target.prototype = proto;
      const el = Reflect.construct(MemoraElement, [def.localName], target) as MemoraElement;
      el._creatorDocument = this.host.document;
      if (def.name !== def.localName) el._is = def.name;
      el._ce = { state: 'custom', def, queue: [] } satisfies Custom;
      if (registry.isScoped) setRegistry(el, registry);
      return el;
    }
    const el = def.building[def.building.length - 1];
    if (!el) throw new TypeError(`Failed to construct '${cls}': This instance is already constructed`);
    Object.setPrototypeOf(el, proto);
    def.building[def.building.length - 1] = null;
    return el;
  }
}


// What page code has: customElements, and what `new CustomElementRegistry()` returns
let ownOf: (view: any) => Registry | undefined;
export class CustomElementRegistry {
  readonly #own: Registry;
  constructor(host: ElementHost, scoped = false) { this.#own = new Registry(host, scoped, this); }
  static { ownOf = view => (typeof view === 'object' && view !== null && #own in view ? view.#own : undefined); }
  get [Symbol.toStringTag](): string { return 'CustomElementRegistry'; }
  define(name: string, ctor: any, options?: { extends?: string }): void { this.#own.define(arguments.length, name, ctor, options); }
  get(name: string): any { return this.#own.get(name); }
  getName(ctor: Function): string | null { return this.#own.getName(ctor); }
  whenDefined(name: string): Promise<any> { return this.#own.whenDefined(name); }
  upgrade(root: MemoraNode): void { this.#own.upgrade(root); }
  initialize(root: MemoraNode): void { this.#own.initialize(root); }
}
export const registryBehind = (view: CustomElementRegistry): Registry => ownOf(view)!;

// The registry in the options of a DOM member; undefined: none given
function given(view: any, what: string): Registry | null | undefined {
  if (view === undefined || view === null) return view;
  const own = ownOf(view);
  if (!own) throw new TypeError(`${what}: Failed to convert value to 'CustomElementRegistry'.`);
  return own;
}

// Elements in markup become custom ones without being in a document, as those of createElement() do
function fragmentParsed(nodes: MemoraNode[], context: MemoraNode | null, html: string): void {
  registriesFromMarkup(nodes, context, html);
  if (!installed || !html.includes('-')) return;
  for (const node of nodes) for (const el of within(node)) if (el.nodeType === 1) tryUpgrade(el as MemoraElement);
}

// ---- Registries of what markup says. `context`: the element the markup is for
export function registriesFromMarkup(nodes: MemoraNode[], context: MemoraNode | null, html: string): void {
  const marked = /customelementregistry/i.test(html);
  if (!marked && !watching) return;
  const start = context ? registryOf(context) : undefined;
  // The usual case: everything belongs to the window
  if (!marked && (!start || !start.isScoped) && (!context || (context as MemoraElement)._registry === undefined)) return;
  watchRegistries();
  const walk = (node: MemoraNode, registry: Registry | null | undefined) => {
    const el = node as MemoraElement;
    if (node.nodeType === 1) {
      if (el._attrs?.has('customelementregistry')) registry = null;
      if (registry !== undefined) setRegistry(el, registry);
      if (el._shadow) for (const c of el._shadow._kids) walk(c, el._shadow._registry);
      if (el._content) for (const c of el._content._kids) walk(c, undefined);
    }
    for (const c of node._kids) walk(c, registry);
  };
  for (const n of nodes) walk(n, start ?? (context ? null : undefined));
}
