import { PagePerformanceEntry } from './page-performance.js';
import { PageDataTransfer, PageFormData } from './file-api.js';
import { CustomElementRegistry } from '../dom/custom-elements.js';
import { NodeIterator, TreeWalker } from '../dom/traversal.js';
import {
  MemoraAttr, MemoraCommentNode, MemoraDocument, MemoraElement, MemoraFragment, MemoraNode, MemoraShadowRoot, MemoraTextNode, MemoraTokenList, REALM, type ObjectRealm,
} from '../dom/node.js';

// Prototypes and Web API classes of one page.
//
// The engine's DOM classes and Node's Web APIs exist once per process. Handing them to pages directly would let
// `Element.prototype.x = ...` or `URL.prototype.x = ...` in one page change every other page, and the application
// Orbis runs in. Each page therefore gets its own prototype objects holding the engine's members. A member itself is
// shared: only the objects it is looked up on belong to the page. This keeps pages from interfering with each other; it is not
// a security boundary (see README, "Security").

import type { PageHost } from './page-host.js';

type Descriptors = Record<PropertyKey, PropertyDescriptor>;
type Ctor = new (...args: any[]) => any;

const BODY_METHODS = new Set(['json', 'text', 'arrayBuffer', 'blob', 'formData', 'bytes']);
// DOM members returning node lists
const LIST_MEMBERS = [
  'querySelectorAll', 'getElementsByTagName', 'getElementsByClassName', 'getElementsByName', 'children', 'images', 'scripts', 'links', 'forms',
  'elements', 'options', 'selectedOptions', 'labels', 'files', 'assignedNodes', 'assignedElements', 'getClientRects', 'getAttributeNames',
];
// Built-ins of the page's own realm for plain objects the engine returns (Uint8Array from TextEncoder, { value, done } of a reader...)
const INTRINSICS = [
  'Object', 'Array', 'ArrayBuffer', 'DataView', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array',
  'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Map', 'Set', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError',
];
export const REALM_INTRINSICS_SOURCE = `({ parse: JSON.parse, protos: [${INTRINSICS.map(n => `${n}.prototype`).join(', ')}] })`;
export interface RealmIntrinsics { parse: (text: string) => any; protos: object[] }

export interface PageRealmOptions {
  intrinsics: RealmIntrinsics;
  // Page-realm promise for a host one
  promise: (host: Promise<any>) => Promise<any>;
  // Counts async work as pending page work
  // source: the response, request or blob being read
  track: <T>(work: Promise<T>, source?: object) => Promise<T>;
  // See ObjectRealm
  run: <T>(fn: () => T) => T | undefined;
  // The same, throwing errors
  enter: <T>(fn: () => T) => T | undefined;
  report: (err: unknown) => void;
  // Services of the page for engine classes exposed to it (workers, IndexedDB...)
  host: PageHost;
}

const member = (fn: Function, name: PropertyKey, value: (this: any, ...args: any[]) => any): any =>
  Object.defineProperties(value, { name: { value: fn.name || String(name), configurable: true }, length: { value: fn.length, configurable: true } });

const mapFunctions = (d: PropertyDescriptor, key: PropertyKey, wrap: (fn: Function, key: PropertyKey) => any): PropertyDescriptor => ({
  ...d,
  ...(typeof d.value === 'function' ? { value: wrap(d.value, key) } : {}),
  ...(d.get ? { get: wrap(d.get, key) } : {}),
});

// Members of a prototype and its ancestors, up to `stop`
function collect(proto: object, stop: object = Object.prototype): Descriptors {
  const chain: object[] = [];
  for (let p: object | null = proto; p && p !== stop && p !== Object.prototype; p = Object.getPrototypeOf(p)) chain.unshift(p);
  const out: Descriptors = Object.assign({}, ...chain.map(p => Object.getOwnPropertyDescriptors(p)));
  delete (out as any).constructor;
  return out;
}

// ---- Web API classes: whatever a member returns is moved into the realm of the object it was called on
const apiMembers = new WeakMap<object, Descriptors>();
function apiDescriptors(proto: object): Descriptors {
  let out = apiMembers.get(proto);
  if (out) return out;
  out = collect(proto);
  const text = out.text?.value as Function | undefined;
  // Node's classes call listeners on their own; the engine's do so under the page's time limit already
  const foreign = !API_NAMES.has(proto.constructor);
  for (const key of Reflect.ownKeys(out)) {
    out[key] = mapFunctions(out[key], key, (fn) => {
      if (typeof key === 'string' && BODY_METHODS.has(key) && typeof out![key].value === 'function') {
        return member(fn, key, function (...args) {
          const realm = this?.[REALM] as PageRealm | undefined;
          if (!realm) return fn.apply(this, args);
          // The page's own JSON.parse: objects and arrays of the page, not of the host
          return realm.body(key === 'json' && text ? text.call(this).then((t: string) => realm.parse(t)) : fn.apply(this, args), this);
        });
      }
      return member(fn, key, function (...args) {
        const realm = this?.[REALM] as PageRealm | undefined;
        if (realm && foreign) for (let i = 0; i < args.length; i++) if (typeof args[i] === 'function') args[i] = realm.callback(args[i]);
        const v = fn.apply(this, args);
        return v !== null && typeof v === 'object' ? this?.[REALM]?.adopt(v) ?? v : v;
      });
    });
  }
  apiMembers.set(proto, out);
  return out;
}

// ---- DOM prototypes
let domMembers: Record<NodeKind, Descriptors> | null = null;
function domDescriptors() {
  if (domMembers) return domMembers;
  const list = (d: Descriptors): Descriptors => {
    for (const key of LIST_MEMBERS) {
      if (Object.hasOwn(d, key)) d[key] = mapFunctions(d[key], key, fn => member(fn, key, function (...args) {
        const v = fn.apply(this, args);
        return Array.isArray(v) ? this?.[REALM]?.list(v) ?? v : v;
      }));
    }
    return d;
  };
  const base = MemoraNode.prototype;
  // Document and fragment prototypes do not inherit from Element.prototype in browsers: they hold the shared members themselves
  domMembers = {
    node: list(collect(base)),
    element: list(collect(MemoraElement.prototype, base)),
    document: list(collect(MemoraDocument.prototype, base)),
    text: collect(MemoraTextNode.prototype, base),
    comment: collect(MemoraCommentNode.prototype, base),
    fragment: list(collect(MemoraFragment.prototype, base)),
    shadow: collect(MemoraShadowRoot.prototype, MemoraFragment.prototype),
  };
  return domMembers;
}

// Array.prototype as it was before any page ran, for node lists
const LIST_DESCRIPTORS: Descriptors = {
  ...collect(Array.prototype),
  item: { value: function item(this: any[], i: number) { return this[i] ?? null; }, writable: true, configurable: true, enumerable: false },
};
delete LIST_DESCRIPTORS.length;

// HTML*Element class of each tag (every other element is an HTMLElement)
export const HTML_CLASSES: Array<[name: string, tags: string[]]> = ([
  ['Input', 'input'], ['TextArea', 'textarea'], ['Select', 'select'], ['Option', 'option'], ['Button', 'button'], ['Form', 'form'], ['Anchor', 'a'],
  ['Label', 'label'], ['Image', 'img'], ['IFrame', 'iframe'], ['Frame', 'frame'], ['Template', 'template'], ['Slot', 'slot'], ['Body', 'body'], ['Html', 'html'],
  ['Area', 'area'], ['Audio', 'audio'], ['BR', 'br'], ['Base', 'base'], ['Canvas', 'canvas'], ['DList', 'dl'], ['Data', 'data'],
  ['DataList', 'datalist'], ['Details', 'details'], ['Dialog', 'dialog'], ['Div', 'div'], ['Embed', 'embed'], ['FieldSet', 'fieldset'],
  ['HR', 'hr'], ['Head', 'head'], ['Heading', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'], ['LI', 'li'], ['Legend', 'legend'], ['Link', 'link'],
  ['Map', 'map'], ['Menu', 'menu'], ['Meta', 'meta'], ['Meter', 'meter'], ['Mod', 'ins', 'del'], ['OList', 'ol'], ['Object', 'object'],
  ['OptGroup', 'optgroup'], ['Output', 'output'], ['Paragraph', 'p'], ['Picture', 'picture'], ['Pre', 'pre', 'listing', 'xmp'],
  ['Progress', 'progress'], ['Quote', 'blockquote', 'q'], ['Script', 'script'], ['Source', 'source'], ['Span', 'span'], ['Style', 'style'],
  ['Table', 'table'], ['TableCaption', 'caption'], ['TableCell', 'td', 'th'], ['TableCol', 'col', 'colgroup'], ['TableRow', 'tr'],
  ['TableSection', 'thead', 'tbody', 'tfoot'], ['Time', 'time'], ['Title', 'title'], ['Track', 'track'], ['UList', 'ul'], ['Video', 'video'],
] as string[][]).map(([name, ...tags]) => [`HTML${name}Element`, tags]);
const CLASS_OF_TAG = new Map(HTML_CLASSES.flatMap(([name, tags]) => tags.map(tag => [tag, name] as const)));

export type NodeKind = 'node' | 'element' | 'document' | 'text' | 'comment' | 'fragment' | 'shadow';

const KIND_CLASS: Record<NodeKind, string> = {
  node: 'Node', element: 'Element', document: 'Document', text: 'Text', comment: 'Comment', fragment: 'DocumentFragment', shadow: 'ShadowRoot',
};

// Engine classes under their standard names. `illegal`: only the engine creates instances
const API_NAMES = new Map<Function, { name: string; illegal?: boolean }>([
  [PageFormData, { name: 'FormData' }], [PageDataTransfer, { name: 'DataTransfer' }],
  [MemoraTokenList, { name: 'DOMTokenList', illegal: true }], [MemoraAttr, { name: 'Attr', illegal: true }],
  [TreeWalker, { name: 'TreeWalker', illegal: true }], [NodeIterator, { name: 'NodeIterator', illegal: true }],
  [PagePerformanceEntry, { name: 'PerformanceEntry', illegal: true }],
  [CustomElementRegistry, { name: 'CustomElementRegistry', illegal: true }],
]);

const STREAMS = new Set<Function>([ReadableStream, WritableStream, TransformStream]);

// Names a Web API class for expose()
export function nameApiClass(Class: Function, name: string, illegal = false): void { API_NAMES.set(Class, { name, illegal }); }

const KIND_OF = new Map<Function, NodeKind>([
  [MemoraTextNode, 'text'], [MemoraCommentNode, 'comment'], [MemoraDocument, 'document'], [MemoraFragment, 'fragment'], [MemoraShadowRoot, 'shadow'],
]);

// Created before the HTML of a page with scripts is parsed, so that nodes get their prototypes when they are built.
// attach() connects it to the JS context, which comes later.
export class PageRealm implements ObjectRealm {
  // NodeList.prototype, built when the page first gets a list
  private _listProto?: any;
  public get listProto(): any {
    if (this._listProto) return this._listProto;
    const proto = (this._listProto = Object.create(this.options ? this.objectProto : null, LIST_DESCRIPTORS));
    this.lazyConstructor(proto, 'NodeList');
    this.List.prototype = proto;
    this.protos.set(Array.prototype, proto);
    return proto;
  }
  // Statics of the class the lists belong to (NodeList). filter() and map() are not NodeList members in browsers; here they
  // give the engine and embedding applications ordinary arrays
  public readonly listStatics: Record<PropertyKey, any> = { [Symbol.species]: Array };
  private readonly List: any;
  private readonly htmlProtos = new Map<string, object>();
  // new.target functions for Reflect.construct: per element tag, and per other class
  private readonly tagTargets = new Map<string, any>();
  private readonly targets = new Map<Function, any>();
  // Host prototype -> this page's
  private readonly protos = new Map<object, object>();
  private options?: PageRealmOptions;

  // Script and stylesheet elements made by page code, waiting to be inserted
  public readonly unstarted = new Set<MemoraElement>();
  // Some element of the page has a shadow root
  public hasShadow = false;
  // Loads or runs such an element (engine/document-loader.ts)
  public onStart?: (el: MemoraElement) => void;
  public startConnected(): void {
    if (!this.onStart) return;
    for (const el of [...this.unstarted]) {
      const ready = el.localName === 'script' ? el._attrs?.has('src') || el._kids.length : el._attrs?.has('href');
      if (!ready || !this.unstarted.has(el) || !el.isConnected) continue;
      this.unstarted.delete(el);
      this.onStart(el);
    }
  }
  public run<T>(fn: () => T): T | undefined { return this.options ? this.options.run(fn) : fn(); }
  public report(err: unknown): void { if (this.options) this.options.report(err); else console.error(err); }
  public get host(): PageHost { return this.options!.host; }

  constructor() {
    const List: any = function (...args: any[]) { return Reflect.construct(Array, args, List); };
    this.List = List;
  }

  public attach(options: PageRealmOptions): void {
    this.options = options;
    const { protos } = options.intrinsics;
    INTRINSICS.forEach((name, i) => { if (name !== 'Array') this.protos.set((globalThis as any)[name].prototype, protos[i]); });
    if (this._listProto) Object.setPrototypeOf(this._listProto, this.objectProto);
    Object.setPrototypeOf(this.dom('node'), this.objectProto);
  }

  // The page's class of a name (HTMLDivElement, Text...), set with the page's globals. Classes are built when first used
  public classOf?: (name: string) => any;
  private lazyConstructor(proto: object, name: string): void {
    const settle = (value: any) => { Object.defineProperty(proto, 'constructor', { value, writable: true, configurable: true, enumerable: false }); return value; };
    Object.defineProperty(proto, 'constructor', { get: () => this.classOf && settle(this.classOf(name)), set: settle, configurable: true, enumerable: false });
  }

  public get objectProto(): object { return this.options!.intrinsics.protos[0]; }
  public get parse(): (text: string) => any { return this.options!.intrinsics.parse; }

  // Prototype per node kind, built when the first such node is
  private readonly domProtos: Partial<Record<NodeKind, any>> = {};
  public dom(kind: NodeKind): any {
    let proto = this.domProtos[kind];
    if (proto) return proto;
    proto = Object.create(kind === 'node' ? null : this.dom(kind === 'shadow' ? 'fragment' : 'node'), domDescriptors()[kind]);
    this.lazyConstructor(proto, KIND_CLASS[kind]);
    if (kind === 'node') Object.defineProperty(proto, REALM, { value: this });
    return (this.domProtos[kind] = proto);
  }

  // HTMLDivElement.prototype... by class name
  public htmlProto(name: string): object {
    let proto = this.htmlProtos.get(name);
    if (!proto) {
      proto = Object.create(name === 'HTMLElement' ? this.dom('element') : this.htmlProto('HTMLElement')) as object;
      this.lazyConstructor(proto, name);
      this.htmlProtos.set(name, proto);
    }
    return proto;
  }

  private elementProto(tag: string): object {
    return this.htmlProto(CLASS_OF_TAG.get(tag) ?? 'HTMLElement');
  }

  public build<T>(Class: new (...args: any[]) => T, args: any[]): T {
    let target;
    if ((Class as unknown) === MemoraElement) {
      const tag = args[0];
      target = this.tagTargets.get(tag);
      if (!target) {
        const lower = String(tag).toLowerCase();
        // Unknown names share one entry: they are page input
        const key = CLASS_OF_TAG.has(lower) ? lower : '';
        target = this.tagTargets.get(key);
        if (!target) this.tagTargets.set(key, (target = newTarget(this.elementProto(key))));
      }
    } else {
      target = this.targets.get(Class);
      if (!target) {
        const kind = KIND_OF.get(Class);
        this.targets.set(Class, (target = newTarget(kind ? this.dom(kind) : this.apiProto(Class.prototype))));
      }
    }
    return Reflect.construct(Class, args, target);
  }

  private newList(): any[] {
    this.listProto;
    return Reflect.construct(Array, NO_ARGS, this.List);
  }

  public place(root: MemoraNode): void {
    const stack: MemoraNode[] = [root];
    while (stack.length) {
      const node = stack.pop()!;
      // A node keeps the realm it was created in, as in browsers
      if (node[REALM]) continue;
      const kind = node.nodeType === 11 ? (node instanceof MemoraShadowRoot ? 'shadow' : 'fragment') : ({ 3: 'text', 8: 'comment', 9: 'document' } as const)[node.nodeType as 3 | 8 | 9];
      Object.setPrototypeOf(node, kind ? this.dom(kind) : this.elementProto((node as MemoraElement).localName));
      for (const child of node._kids) stack.push(child);
      const el = node as MemoraElement;
      // Views made for the engine; the page gets its own
      el._classList = el._attrView = undefined;
      if (el._shadow) stack.push(el._shadow);
      if (el._content) stack.push(el._content);
    }
  }

  public list<T>(items: T[]): T[] {
    if (Object.getPrototypeOf(items) === this.listProto) return items;
    const out = this.newList();
    // Named entries and item() of form collections too
    if (Object.getOwnPropertyNames(items).length > items.length + 1) return Object.defineProperties(out, Object.getOwnPropertyDescriptors(items) as any);
    for (let i = 0; i < items.length; i++) out.push(items[i]);
    return out;
  }

  public adopt<T>(value: T): T {
    const v: any = value;
    if (v === null || typeof v !== 'object') return value;
    if (v instanceof Promise) return this.options!.promise(v) as any;
    // Already some page's: this one's, a subclass instance the page made, or a same-origin frame's
    if (v[REALM]) return value;
    if (MemoraNode.isNode(v)) { this.place(v); return value; }
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v) && proto === Array.prototype) {
      for (let i = 0; i < v.length; i++) v[i] = this.adopt(v[i]);
      return this.list(v) as any;
    }
    let own = this.protos.get(proto);
    if (!own) {
      // Page objects passed through, and iterators, stay as they are
      if (!isHostProto(proto) || typeof v.next === 'function') return value;
      own = this.apiProto(proto);
    }
    if (own !== proto) Object.setPrototypeOf(v, own);
    return value;
  }

  // Structured data copied into the page: plain objects, arrays, maps and sets at any depth
  public adoptDeep<T>(value: T, seen: Set<unknown> = new Set()): T {
    const v: any = value;
    if (v === null || typeof v !== 'object' || seen.has(v)) return value;
    seen.add(v);
    if (Array.isArray(v)) { v.forEach(x => this.adoptDeep(x, seen)); return Object.setPrototypeOf(v, this.options!.intrinsics.protos[1]); }
    if (v instanceof Map) for (const [k, x] of v) { this.adoptDeep(k, seen); this.adoptDeep(x, seen); }
    else if (v instanceof Set) for (const x of v) this.adoptDeep(x, seen);
    else if (Object.getPrototypeOf(v) === Object.prototype || v instanceof Error) for (const k of Object.keys(v)) this.adoptDeep(v[k], seen);
    return this.adopt(value);
  }

  // A page function handed to a host object that may call it later, outside of any call into the page. The same function
  // gives the same wrapper: removeEventListener() must find it
  private readonly callbacks = new WeakMap<Function, Function>();
  public callback(fn: Function): Function {
    let own = this.callbacks.get(fn);
    if (!own) {
      const { options } = this;
      own = function (this: any, ...args: any[]) { return options!.enter(() => fn.apply(this, args)); };
      this.callbacks.set(fn, own);
      this.callbacks.set(own, own);
    }
    return own;
  }

  // Result of response.json() / blob.text() ...: async work of the page
  public body(work: Promise<any>, source: object): Promise<any> {
    return this.options!.promise(this.options!.track(work, source));
  }

  private apiProto(hostProto: object): object {
    let own = this.protos.get(hostProto);
    if (own) return own;
    // The host prototype stays above it: Node checks its own classes with instanceof
    own = Object.create(hostProto, apiDescriptors(hostProto)) as object;
    Object.defineProperty(own, REALM, { value: this });
    // Never the host's class, which every page would share
    defineLazy(own, { constructor: () => this.expose((hostProto as any).constructor) }, false);
    this.protos.set(hostProto, own);
    this.protos.set(own, own);
    return own;
  }

  // This page's version of a host class, to be used as a global
  private readonly classes = new Map<Function, any>();
  public expose(Host: Ctor): any {
    const known = this.classes.get(Host);
    if (known) return known;
    const { name, illegal } = API_NAMES.get(Host) ?? { name: Host.name, illegal: false };
    const realm = this;
    const proto: any = this.apiProto(Host.prototype);
    const C: any = function (this: any, ...args: any[]) {
      if (!new.target) throw new TypeError(`Class constructor ${name} cannot be invoked without 'new'`);
      if (illegal) throw new TypeError(`Failed to construct '${name}': Illegal constructor`);
      // Node knows no document to resolve a relative URL against
      if ((Host as any) === Request && args.length && !(args[0] instanceof Request)) args[0] = new URL(String(args[0]), realm.host.url()).href;
      // Sources, sinks and transformers of streams
      if (STREAMS.has(Host) && args[0] !== null && typeof args[0] === 'object') args[0] = realm.callbackObject(args[0]);
      return Reflect.construct(Host, args, new.target);
    };
    Object.setPrototypeOf(C, Host);
    Object.defineProperties(C, {
      name: { value: name, configurable: true },
      length: { value: Host.length, configurable: true },
      prototype: { value: proto, writable: false },
      // Objects the engine created are instances too (a DOMException it throws, for example)
      [Symbol.hasInstance]: { value(this: any, o: any) { return this === C ? o instanceof Host : Function.prototype[Symbol.hasInstance].call(this, o); } },
    });
    for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(Host))) {
      if (typeof d.value !== 'function') continue;
      Object.defineProperty(C, key, { ...d, value: member(d.value, key, (...args) => realm.adopt(d.value.apply(Host, args))) });
    }
    Object.defineProperty(proto, 'constructor', { value: C, writable: true, configurable: true, enumerable: false });
    this.classes.set(Host, C);
    return C;
  }

  private callbackObject(source: any): object {
    const out: any = {};
    for (const key in source) {
      const fn = source[key];
      out[key] = typeof fn === 'function' ? this.callback((...args: any[]) => fn.apply(source, args)) : fn;
    }
    return out;
  }

  // Page-side stand-ins for host objects of one class that are shared or not page objects: same members, called on the target
  public facade<T extends object[]>(name: string, ...targets: T): { objects: { [K in keyof T]: any }; Class: any } {
    const Class: any = member(() => {}, name, function () { throw new TypeError(`Failed to construct '${name}': Illegal constructor`); });
    const targetOf = new WeakMap<object, object>();
    const target = (self: any) => {
      const t = targetOf.get(self);
      if (!t) throw new TypeError('Illegal invocation');
      return t;
    };
    const realm = this;
    const members = collect(Object.getPrototypeOf(targets[0]));
    for (const key of Reflect.ownKeys(members)) {
      members[key] = mapFunctions(members[key], key, fn => member(fn, key, function (...args) { return realm.adopt(fn.apply(target(this), args)); }));
      const { set } = members[key];
      if (set) members[key].set = function (this: any, v: any) { set.call(target(this), v); };
    }
    const proto = Object.create(this.objectProto, members);
    Object.defineProperty(proto, 'constructor', { value: Class, writable: true, configurable: true });
    Object.defineProperty(Class, 'prototype', { value: proto, writable: false });
    const objects = targets.map(t => { const o = Object.create(proto); targetOf.set(o, t); return o; }) as any;
    return { objects, Class };
  }
}

// Properties that are built when first read: most pages use few of the Web API classes
export function defineLazy(target: object, entries: Record<string, () => any>, enumerable = true): void {
  const descriptors: PropertyDescriptorMap = {};
  for (const [name, create] of Object.entries(entries)) {
    const settle = (value: any) => { Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable }); return value; };
    descriptors[name] = { get: () => settle(create()), set: settle, configurable: true, enumerable };
  }
  Object.defineProperties(target, descriptors);
}

const NO_ARGS: never[] = [];

function newTarget(proto: object): any {
  const target: any = function () {};
  target.prototype = proto;
  return target;
}

function isHostProto(proto: object | null): boolean {
  let root = proto;
  for (let p = proto; p; p = Object.getPrototypeOf(p)) root = p;
  return root === Object.prototype;
}
