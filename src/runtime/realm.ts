import { PagePerformanceEntry, PagePerformanceMark, PagePerformanceMeasure, PagePerformanceNavigationTiming, PagePerformanceResourceTiming } from './page-performance.js';
import { SVG_CLASSES, SVG_PARENTS } from '../dom/svg-classes.js';
import { PageDataTransfer } from './file-api.js';
import { CustomElementRegistry, type ElementHost } from '../dom/custom-elements.js';
import { MemoraImplementation, liveList } from '../dom/document-api.js';
import { MemoraRange, MemoraSelection, MemoraStaticRange } from '../dom/range.js';
import { NodeIterator, TreeWalker } from '../dom/traversal.js';
import { domVersion, elementReactions, writtenMarkup, getAttr, isForeign } from '../dom/node.js';
import { SVG_NS } from '../dom/names.js';
import { unscopables } from '../dom/event-handlers.js';
import { DOCUMENT_NAMES, documentNamesOf, isFormControl, namesOf } from './named-elements.js';
import { CLASS_MEMBERS } from '../dom/html-members.js';
import { CONTROL_MEMBERS, MemoraValidityState } from '../dom/form-controls.js';
import { initialOf } from '../engine/activation.js';
import { fastSelector } from '../dom/fast-selector.js';
import { CLASS_ONLY, homeMembers, reflectedMembers } from '../dom/reflection.js';
import { PageXPathEvaluator, PageXPathExpression, PageXPathResult } from '../dom/xpath-api.js';
import {
  MemoraAttr, MemoraCDataSection, MemoraCharacterData, MemoraCommentNode, MemoraDocument, MemoraDocumentType, MemoraElement, MemoraFragment, MemoraNamedNodeMap,
  MemoraNode, MemoraProcessingInstruction, MemoraShadowRoot, MemoraTextNode, MemoraTokenList, MemoraAnimatedString, REALM, type ObjectRealm,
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
  'elements', 'options', 'selectedOptions', 'getElementsByTagNameNS', 'embeds', 'plugins', 'applets', 'anchors', 'labels', 'files', 'getClientRects', 'getAttributeNames',
];
// Ordinary arrays in browsers
const ARRAY_MEMBERS = new Set(['assignedNodes', 'assignedElements', 'getAttributeNames']);
// Those that stay up to date, by the class of the list
const LIVE = new Map([['getElementsByName', false], ['labels', false], ['options', true], ['selectedOptions', true], ...['getElementsByTagName', 'getElementsByTagNameNS', 'getElementsByClassName', 'children', 'images', 'scripts', 'links', 'forms', 'embeds', 'plugins', 'applets', 'anchors']
  .map(name => [name, true] as const)] as Array<[string, boolean]>);
// Members page code calls in long loops, and which do not throw
const QUIET = new Set(['getAttribute', 'hasAttribute', 'contains', 'hasChildNodes', 'getElementById', 'getRootNode', 'getBoundingClientRect', 'isSameNode']);
// Built-ins of the page's own realm for plain objects the engine returns (Uint8Array from TextEncoder, { value, done } of a reader...)
const INTRINSICS = [
  'Object', 'Array', 'ArrayBuffer', 'DataView', 'Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array',
  'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Map', 'Set', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError', 'SyntaxError',
  'EvalError', 'ReferenceError', 'URIError', 'Boolean', 'Number', 'String', 'BigInt',
];
export const REALM_INTRINSICS_SOURCE = `({ parse: JSON.parse, protos: [${INTRINSICS.map(n => `${n}.prototype`).join(', ')}] })`;
export interface RealmIntrinsics { parse: (text: string) => any; protos: object[] }

export interface PageRealmOptions {
  intrinsics: RealmIntrinsics;
  // Page-realm promise for a host one
  promise: (host: Promise<any>) => Promise<any>;
  drainLater: () => void;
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

// Errors the engine or Node throws, as errors of the page
const faulty = (fn: Function, name: PropertyKey): any => member(fn, name, function (...args) {
  // Callbacks of custom elements run at the end of the member that caused them
  const reactions = elementReactions();
  reactions?.enter();
  try { return fn.apply(this, args); } catch (err) { throw (this?.[REALM] ?? running)?.fault?.(err) ?? err; } finally { reactions?.leave(); }
});

// Members that take a selector. For pages one that is not CSS is an error
const SELECTOR_MEMBERS = ['querySelector', 'querySelectorAll', 'matches', 'closest', 'webkitMatchesSelector'];
const checksSelector = (fn: Function, name: string): any => member(fn, name, function (...args) {
  const on = this?.nodeType === 9 ? 'Document' : this?.nodeType === 11 ? 'DocumentFragment' : 'Element';
  if (!args.length) throw new TypeError(`Failed to execute '${name}' on '${on}': 1 argument required, but only 0 present.`);
  const css = String(args[0]);
  if (!fastSelector(css)) throw new DOMException(css.trim() ? `Failed to execute '${name}' on '${on}': '${css}' is not a valid selector.` : `Failed to execute '${name}' on '${on}': The provided selector is empty.`, 'SyntaxError');
  return fn.call(this, css);
});

const mapFunctions = (d: PropertyDescriptor, key: PropertyKey, wrap: (fn: Function, key: PropertyKey) => any): PropertyDescriptor => ({
  ...d,
  ...(typeof d.value === 'function' ? { value: wrap(d.value, key) } : {}),
  ...(d.get ? { get: wrap(d.get, key) } : {}),
  ...(d.set ? { set: wrap(d.set, key) } : {}),
});

// ---- select.options
const selects = new WeakMap<object, any>();
// options[i] = option (null: removes it) and options.length = n
function writeOption(select: any, at: number | 'length', value: any): void {
  if (at === 'length') { select.length = value; return; }
  if (value === null || value === undefined) { select.remove(at); return; }
  if (!(value instanceof MemoraElement) || value.localName !== 'option') throw select[REALM].fault(new TypeError(`Failed to set an indexed property [${at}] on 'HTMLOptionsCollection': parameter 2 is not of type 'HTMLOptionElement'.`));
  const old = select.options[at];
  if (old === value) return;
  if (old) { old.parentNode.replaceChild(value, old); return; }
  if (at > select.length) select.length = at;
  select.appendChild(value);
}

// form[0] and select[0], as members of the class: elements are ordinary objects here
const INDEXED: PropertyDescriptorMap = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [i, {
  configurable: true, enumerable: false,
  get(this: any) { return (this?.localName === 'select' ? this.options : this?.localName === 'form' ? this.elements : undefined)?.[i]; },
  set(this: any, value: any) { if (this?.localName === 'select') writeOption(this, i, value); },
}]));
const INDEX_STEPS = [0, 16, 64, 256].map((to, i, all) => Object.fromEntries(Object.entries(INDEXED).slice(all[i - 1] ?? 0, to)) as PropertyDescriptorMap);
const ITERATOR: PropertyDescriptorMap = { [Symbol.iterator]: { configurable: true, writable: true, enumerable: false, value: function values(this: any) { return (this.localName === 'select' ? this.options : this.elements)[Symbol.iterator](); } } };

const INDEXED_CLASSES = ['HTMLFormElement', 'HTMLSelectElement'];
// Elements that cannot be a control of a form or an option of a select are not counted. Custom elements can be controls
const UNCOUNTED = new Set(['a', 'div', 'span', 'p', 'li', 'ul', 'ol', 'td', 'tr', 'th', 'br', 'img', 'script', 'style', 'link', 'meta', 'h1', 'h2', 'h3', 'h4', 'label', 'form', 'path']);

// The page whose code runs: errors for calls on objects of no page are made there
let running: PageRealm | undefined;
export function runningRealm(): PageRealm | undefined { return running; }
export function setRunningRealm(realm: PageRealm | undefined): void { running = realm; }
// Members of nodes called on something else, such as the prototype they are read from
const isOne = (o: any): boolean => o !== null && typeof o === 'object' && MemoraNode.isNode(o);
function illegal(on: any): never { const err = new TypeError('Illegal invocation'); throw ((on?.[REALM] as PageRealm | undefined) ?? running)?.fault(err) ?? err; }
// Listeners: a window has the same ones. Handlers check on their own, two of them without an error
const ANY_TARGET = new Set(['addEventListener', 'removeEventListener', 'dispatchEvent']);
// How many arguments members of nodes need
const REQUIRED: Record<string, number> = Object.fromEntries(['', `appendChild removeChild contains compareDocumentPosition isEqualNode isSameNode lookupPrefix lookupNamespaceURI isDefaultNamespace removeAttribute toggleAttribute
  getAttributeNode setAttributeNode setAttributeNodeNS removeAttributeNode getElementsByTagName getElementsByClassName getElementsByName attachShadow setPointerCapture releasePointerCapture hasPointerCapture createElement
  createTextNode createComment createCDATASection importNode adoptNode createAttribute createEvent createNodeIterator createTreeWalker appendData splitText setCustomValidity setRangeText queryCommandEnabled queryCommandIndeterm
  queryCommandState queryCommandSupported queryCommandValue execCommand`, `insertBefore replaceChild moveBefore getAttributeNS hasAttributeNS setAttribute removeAttributeNS getAttributeNodeNS getElementsByTagNameNS insertAdjacentElement
  insertAdjacentText insertAdjacentHTML createElementNS createAttributeNS createProcessingInstruction substringData insertData deleteData setSelectionRange`, 'setAttributeNS replaceData']
  .flatMap((names, n) => names.split(/\s+/).filter(Boolean).map(name => [name, n])));
// As browsers have them: listed by for...in, and only for nodes
function standard(d: Descriptors): Descriptors {
  for (const key of Reflect.ownKeys(d)) {
    if (typeof key !== 'string' || key[0] === '_' || key === 'constructor') continue;
    const own = { ...d[key], enumerable: true };
    if (!ANY_TARGET.has(key)) {
      const lenient = key === 'onmouseenter' || key === 'onmouseleave' || key === 'onreadystatechange';
      const wanted = Object.hasOwn(REQUIRED, key) ? REQUIRED[key] : 0;
      const { get, set, value } = own;
      if (get) own.get = member(get, key, function (this: any) { return isOne(this) ? get.call(this) : lenient ? undefined : illegal(this); });
      if (set) own.set = member(set, key, function (this: any, v: any) { if (isOne(this)) set.call(this, v); else if (!lenient) illegal(this); });
      if (typeof value === 'function' && !QUIET.has(key)) own.value = member(value, key, function (...args) {
        if (!isOne(this)) illegal(this);
        if (args.length < wanted) { const err = new TypeError(`Failed to execute '${key}' on '${this[Symbol.toStringTag] ?? 'Node'}': ${wanted} argument${wanted > 1 ? 's' : ''} required, but only ${args.length} present.`); throw this[REALM]?.fault(err) ?? err; }
        return value.apply(this, args);
      });
    }
    d[key] = own;
  }
  return d;
}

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
function apiDescriptors(proto: object, home: PageRealm): Descriptors {
  // Node's classes call listeners on their own; the engine's do so under the page's time limit already.
  // Called on a wrong object, Node's give a rejected promise: it must be the page's too, or it ends the process
  const foreign = !API_NAMES.has(proto.constructor);
  let out = foreign ? undefined : apiMembers.get(proto);
  if (out) return out;
  out = collect(proto);
  const text = out.text?.value as Function | undefined;
  for (const key of Reflect.ownKeys(out)) {
    out[key] = mapFunctions(out[key], key, (fn) => {
      if (typeof key === 'string' && BODY_METHODS.has(key) && typeof out![key].value === 'function') {
        return member(fn, key, function (...args) {
          const realm = this?.[REALM] as PageRealm | undefined;
          if (!realm) return foreign ? home.adopt(fn.apply(this, args)) : fn.apply(this, args);
          // The page's own JSON.parse: objects and arrays of the page, not of the host
          return realm.body(key === 'json' && text ? text.call(this).then((t: string) => realm.parse(t)) : fn.apply(this, args), this);
        });
      }
      return member(fn, key, function (...args) {
        const realm = (this?.[REALM] ?? (foreign ? home : running)) as PageRealm | undefined;
        if (realm && foreign) for (let i = 0; i < args.length; i++) if (typeof args[i] === 'function') args[i] = realm.callback(args[i]);
        let v;
        const reactions = elementReactions();
        reactions?.enter();
        try { v = fn.apply(this, args); } catch (err) { throw realm ? realm.fault(err) : err; } finally { reactions?.leave(); }
        return v !== null && typeof v === 'object' ? realm?.adopt(v) ?? v : v;
      });
    });
    if (out[key].set) out[key] = { ...out[key], set: faulty(out[key].set!, key) };
    if (!foreign && typeof key === 'string' && key[0] !== '_') out[key] = { ...out[key], enumerable: true };
  }
  if (!foreign) apiMembers.set(proto, out);
  return out;
}

// ---- DOM prototypes
// A prototype with these members. Faster than Object.create(parent, members) for the hundreds a DOM prototype has: every page
// builds its own ones, and an object without a prototype starts as a hash table, which these end up as anyway
const memberLists = new WeakMap<object, [PropertyKey[], PropertyDescriptor[]]>();
function withMembers(parent: object | null, members: Descriptors): object {
  let list = memberLists.get(members);
  if (!list) { const keys = Reflect.ownKeys(members); memberLists.set(members, (list = [keys, keys.map(key => members[key])])); }
  const [keys, descriptors] = list;
  const proto = Object.create(null);
  for (let i = 0; i < keys.length; i++) Object.defineProperty(proto, keys[i], descriptors[i]);
  if (parent) Object.setPrototypeOf(proto, parent);
  return proto;
}
let domMembers: Record<NodeKind, Descriptors> | null = null;
// Members of some HTML classes only (dom/reflection.ts)
const elementOnly: Descriptors = {};
function withFaults(d: Descriptors): Descriptors {
  for (const key of Reflect.ownKeys(d)) {
    if (typeof key !== 'string' || QUIET.has(key) || LIST_MEMBERS.includes(key)) continue;
    const own = d[key];
    if (typeof own.value === 'function') d[key] = { ...own, value: faulty(own.value, key) };
    else if (own.set) d[key] = { ...own, set: faulty(own.set, key) };
  }
  return d;
}
function domDescriptors() {
  if (domMembers) return domMembers;
  const list = (d: Descriptors): Descriptors => {
    for (const key of SELECTOR_MEMBERS) if (Object.hasOwn(d, key)) d[key] = { ...d[key], value: checksSelector(d[key].value, key) };
    for (const key of LIST_MEMBERS) {
      const live = LIVE.get(key);
      if (Object.hasOwn(d, key)) d[key] = mapFunctions(d[key], key, fn => member(fn, key, function (...args) {
        const realm = this?.[REALM] as PageRealm | undefined;
        if (live !== undefined && realm && (key !== 'labels' || fn.apply(this, args))) return realm.live(this, `${key} ${args.join(' ')}`, () => fn.apply(this, args), live);
        let v;
        try { v = fn.apply(this, args); } catch (err) { throw realm ? realm.fault(err) : err; }
        return Array.isArray(v) && realm ? (ARRAY_MEMBERS.has(key) ? realm.array(v) : realm.list(v)) : v;
      }));
    }
    return withFaults(d);
  };
  const base = MemoraNode.prototype;
  const data = MemoraCharacterData.prototype;
  // Document and fragment prototypes do not inherit from Element.prototype in browsers: they hold the shared members themselves
  domMembers = {
    node: list(collect(base)),
    element: list(collect(MemoraElement.prototype, base)),
    document: list(collect(MemoraDocument.prototype, base)),
    data: withFaults(collect(data, base)),
    text: withFaults(collect(MemoraTextNode.prototype, data)),
    cdata: collect(MemoraCDataSection.prototype, MemoraTextNode.prototype),
    comment: collect(MemoraCommentNode.prototype, data),
    instruction: withFaults(collect(MemoraProcessingInstruction.prototype, data)),
    doctype: collect(MemoraDocumentType.prototype, base),
    attr: withFaults(collect(MemoraAttr.prototype, base)),
    fragment: list(collect(MemoraFragment.prototype, base)),
    shadow: withFaults(collect(MemoraShadowRoot.prototype, MemoraFragment.prototype)),
  };
  // Every node can have listeners, and frameworks take these from Node.prototype
  for (const key of ['addEventListener', 'removeEventListener', 'dispatchEvent']) {
    domMembers.node[key] = domMembers.element[key];
    for (const kind of ['element', 'document', 'fragment'] as const) delete domMembers[kind][key];
  }
  // Engine classes share these; in browsers only elements have them
  for (const key of ['attachShadow', 'shadowRoot', 'assignedSlot', 'setHTMLUnsafe', 'getHTML']) { delete domMembers.document[key]; delete domMembers.fragment[key]; }
  for (const key of ['setHTMLUnsafe', 'getHTML', 'customElementRegistry']) domMembers.shadow[key] ??= domMembers.element[key];
  delete domMembers.fragment.customElementRegistry;
  for (const key of ['id', 'className', 'classList', 'attributes', 'slot', 'tagName', 'matches', 'closest', 'getAttribute', 'setAttribute', 'hasAttribute', 'removeAttribute', 'getAttributeNames']) {
    delete domMembers.fragment[key];
    delete domMembers.document[key];
  }
  // The engine keeps what a control holds now in its attributes; pages see the attribute as it was written
  const written = (el: any, name: any) => { const key = String(name).toLowerCase(); return key === 'value' || key === 'checked' || key === 'selected' ? initialOf(el, key) : undefined; };
  const { getAttribute, hasAttribute } = domMembers.element;
  for (const [key, own, first] of [
    ['getAttribute', getAttribute.value, (el: any, name: any) => written(el, name)],
    ['hasAttribute', hasAttribute.value, (el: any, name: any) => { const v = written(el, name); return v === undefined ? v : v !== null; }],
  ] as const) domMembers.element[key] = { ...domMembers.element[key], value: member(own, key, function (name) { const v = arguments.length ? first(this, name) : undefined; return v === undefined ? own.apply(this, arguments) : v; }) };
  for (const key of ['innerHTML', 'outerHTML']) { const { get } = domMembers.element[key]; domMembers.element[key] = { ...domMembers.element[key], get: member(get!, key, function () { return writtenMarkup(() => get!.call(this)); }) }; }
  const own = Object.getOwnPropertyDescriptors(MemoraDocument.prototype);
  for (const name of CLASS_ONLY) {
    if (domMembers.element[name]) elementOnly[name] = domMembers.element[name];
    delete domMembers.element[name];
    delete domMembers.fragment[name];
    if (!Object.hasOwn(own, name)) delete domMembers.document[name];
  }
  // Of elements, texts and doctypes, not of every node
  for (const key of ['before', 'after', 'remove', 'replaceWith']) {
    const own = domMembers.element[key] ?? domMembers.node[key];
    for (const kind of ['element', 'data', 'doctype'] as const) domMembers[kind][key] = own;
    for (const kind of ['node', 'document', 'fragment', 'shadow'] as const) delete domMembers[kind][key];
  }
  for (const d of [...Object.values(domMembers), elementOnly]) standard(d);
  return domMembers;
}

// Array.prototype as it was before any page ran, for node lists
const LIST_DESCRIPTORS: Descriptors = {
  ...collect(Array.prototype),
  item: { value: function item(this: any[], i: number) { return this[i] ?? null; }, writable: true, configurable: true, enumerable: false },
  // [].concat(list) adds the list, not its elements
  [Symbol.isConcatSpreadable]: { value: false, configurable: true },
};
delete LIST_DESCRIPTORS.length;
// "[object NodeList]", not the texts of the nodes
delete (LIST_DESCRIPTORS as any).toString;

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
  ['TableSection', 'thead', 'tbody', 'tfoot'], ['Time', 'time'], ['Title', 'title'], ['Track', 'track'], ['UList', 'ul'], ['Video', 'video'], ['FrameSet', 'frameset'],
  ['Directory', 'dir'], ['Font', 'font'], ['Param', 'param'], ['Marquee', 'marquee'],
] as string[][]).map(([name, ...tags]) => [`HTML${name}Element`, tags]);
const CLASS_OF_TAG = new Map(HTML_CLASSES.flatMap(([name, tags]) => tags.map(tag => [tag, name] as const)));

// Elements that are plain HTMLElements; other names are unknown ones
const PLAIN_TAGS = new Set(('abbr acronym address article aside b basefont bdi bdo big center cite code dd dfn dt em figcaption figure footer header hgroup i kbd main mark nav nobr noembed noframes '
  + 'noscript plaintext rb rp rt rtc ruby s samp search section small strike strong sub summary sup tt u var wbr').split(' '));

// Members of one HTML class: those it shares with the engine's elements, those of attributes, and its own
const classMembers = new Map<string, Descriptors>();
function classDescriptors(name: string): Descriptors {
  let out = classMembers.get(name);
  if (!out) {
    domDescriptors();
    out = Object.fromEntries(homeMembers(name).filter(m => elementOnly[m]).map(m => [m, elementOnly[m]])) as Descriptors;
    classMembers.set(name, Object.assign(out, standard(withFaults({ ...reflectedMembers(name), ...(Object.hasOwn(CLASS_MEMBERS, name) ? CLASS_MEMBERS[name] : {}), ...(Object.hasOwn(CONTROL_MEMBERS, name) ? CONTROL_MEMBERS[name] : {}) }))));
  }
  return out;
}

export type NodeKind = 'node' | 'element' | 'document' | 'data' | 'text' | 'cdata' | 'comment' | 'instruction' | 'doctype' | 'attr' | 'fragment' | 'shadow';
const PARENT_KIND: Partial<Record<NodeKind, NodeKind>> = { shadow: 'fragment', text: 'data', comment: 'data', instruction: 'data', cdata: 'text' };

const KIND_CLASS: Record<NodeKind, string> = {
  node: 'Node', element: 'Element', document: 'Document', text: 'Text', comment: 'Comment', data: 'CharacterData', cdata: 'CDATASection', instruction: 'ProcessingInstruction',
  doctype: 'DocumentType', attr: 'Attr', fragment: 'DocumentFragment', shadow: 'ShadowRoot',
};

// Engine classes under their standard names. `illegal`: only the engine creates instances
const API_NAMES = new Map<Function, { name: string; illegal?: boolean }>([
  [PageDataTransfer, { name: 'DataTransfer' }],
  [MemoraTokenList, { name: 'DOMTokenList', illegal: true }], [MemoraAnimatedString, { name: 'SVGAnimatedString', illegal: true }], [MemoraNamedNodeMap, { name: 'NamedNodeMap', illegal: true }],
  [MemoraRange, { name: 'Range' }], [MemoraStaticRange, { name: 'StaticRange' }], [MemoraSelection, { name: 'Selection', illegal: true }],
  [MemoraValidityState, { name: 'ValidityState', illegal: true }],
  [MemoraImplementation, { name: 'DOMImplementation', illegal: true }],
  [TreeWalker, { name: 'TreeWalker', illegal: true }], [NodeIterator, { name: 'NodeIterator', illegal: true }],
  [PageXPathResult, { name: 'XPathResult', illegal: true }], [PageXPathExpression, { name: 'XPathExpression', illegal: true }],
  [PageXPathEvaluator, { name: 'XPathEvaluator' }],
  [PagePerformanceEntry, { name: 'PerformanceEntry', illegal: true }],
  [PagePerformanceMark, { name: 'PerformanceMark' }], [PagePerformanceMeasure, { name: 'PerformanceMeasure', illegal: true }],
  [PagePerformanceResourceTiming, { name: 'PerformanceResourceTiming', illegal: true }], [PagePerformanceNavigationTiming, { name: 'PerformanceNavigationTiming', illegal: true }],
  [CustomElementRegistry, { name: 'CustomElementRegistry' }],
]);

const STREAMS = new Set<Function>([ReadableStream, WritableStream, TransformStream]);
const STREAM_HOOKS = ['start', 'pull', 'cancel', 'type', 'autoAllocateChunkSize', 'write', 'close', 'abort', 'transform', 'flush', 'readableType', 'writableType'];

// Names a Web API class for expose()
export function nameApiClass(Class: Function, name: string, illegal = false): void { API_NAMES.set(Class, { name, illegal }); }

const KIND_OF = new Map<Function, NodeKind>([
  [MemoraTextNode, 'text'], [MemoraCommentNode, 'comment'], [MemoraDocument, 'document'], [MemoraFragment, 'fragment'], [MemoraShadowRoot, 'shadow'],
  [MemoraCDataSection, 'cdata'], [MemoraProcessingInstruction, 'instruction'], [MemoraDocumentType, 'doctype'], [MemoraAttr, 'attr'],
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
  // RadioNodeList: the controls of a form that share a name. Its value is that of the checked radio button
  private _radioProto?: any;
  public get radioProto(): any {
    if (this._radioProto) return this._radioProto;
    const proto = (this._radioProto = Object.create(this.listProto));
    const radios = (list: any[]) => list.filter(el => el.localName === 'input' && el.type === 'radio');
    Object.defineProperty(proto, 'value', {
      get: member(() => {}, 'value', function (this: any) { return radios(this).find(el => el.checked)?.value ?? ''; }),
      set: member(() => {}, 'value', function (this: any, v: any) { const hit = radios(this).find(el => el.value === String(v)); if (hit) hit.checked = true; }),
      configurable: true, enumerable: true,
    });
    this.lazyConstructor(proto, 'RadioNodeList');
    return proto;
  }
  // HTMLCollection.prototype
  private _collectionProto?: any;
  public get collectionProto(): any {
    if (this._collectionProto) return this._collectionProto;
    const proto = (this._collectionProto = Object.create(this.options ? this.objectProto : null, LIST_DESCRIPTORS));
    Object.defineProperties(proto, {
      namedItem: { value: member(() => {}, 'namedItem', function (name: string) { const e = String(name) ? this[String(name)] : null; return e && typeof e === 'object' ? e : null; }), writable: true, configurable: true },
    });
    this.lazyConstructor(proto, 'HTMLCollection');
    this.Collection.prototype = proto;
    return proto;
  }
  // HTMLOptionsCollection.prototype
  private _optionsProto?: any;
  public get optionsProto(): any {
    if (this._optionsProto) return this._optionsProto;
    const proto = (this._optionsProto = Object.create(this.collectionProto));
    const select = (list: any): any => { const el = selects.get(list); if (!el) throw this.fault(new TypeError('Illegal invocation')); return el; };
    const attempt = <T>(fn: () => T): T => { try { return fn(); } catch (err) { throw this.fault(err); } };
    Object.defineProperties(proto, {
      add: { value: member(() => {}, 'add', function (el: any, before: any = null) { attempt(() => select(this).add(el, before)); }), writable: true, configurable: true, enumerable: true },
      remove: { value: member(() => {}, 'remove', function (i: any) { select(this).remove(Number(i) | 0); }), writable: true, configurable: true, enumerable: true },
      selectedIndex: { get: member(() => {}, 'selectedIndex', function () { return select(this).selectedIndex; }), set: member(() => {}, 'selectedIndex', function (i: any) { select(this).selectedIndex = Number(i) | 0; }), configurable: true, enumerable: true },
    });
    this.lazyConstructor(proto, 'HTMLOptionsCollection');
    this.Options.prototype = proto;
    return proto;
  }
  private readonly Options: any;
  private readonly Collection: any;
  private readonly lives = new WeakMap<object, Map<string, any[]>>();
  // A list that follows the document. Asked again, the same one
  public live(owner: any, key: string, compute: () => any[], collection: boolean): any[] {
    let own = this.lives.get(owner);
    if (!own) this.lives.set(owner, (own = new Map()));
    let list = own.get(key);
    if (!list) {
      let target: any[];
      const options = key.startsWith('options') && owner.localName === 'select';
      if (options) { this.optionsProto; target = Reflect.construct(Array, NO_ARGS, this.Options); }
      else if (collection) { this.collectionProto; target = Reflect.construct(Array, NO_ARGS, this.Collection); } else target = this.newList();
      if (own.size > 200) own.clear();
      own.set(key, (list = liveList(target, compute, collection, key.startsWith('selectedOptions') ? domVersion : undefined, options ? (at, value) => writeOption(owner, at, value) : undefined)));
      if (options) { selects.set(list, owner); selects.set(target, owner); }
    }
    return list;
  }

  // An error of the engine or of Node as one of the page: instanceof TypeError works, and it leads to nothing of the host
  private readonly stateErrors = new WeakMap<object, any>();
  public fault(err: any): any {
    if (err === null || typeof err !== 'object' || err[REALM]) return err;
    if (err instanceof DOMException) return this.adopt(err);
    if (!(err instanceof Error) || !this.options) return err;
    const base = err instanceof TypeError ? TypeError : err instanceof RangeError ? RangeError : err instanceof SyntaxError ? SyntaxError : err instanceof EvalError || err instanceof ReferenceError ? null : Error;
    const own = base && this.protos.get(base.prototype);
    // Node keeps one such error ("Reader released") for the whole process: each page gets its own
    if (own && (err as any).code === 'ERR_INVALID_STATE') {
      let copy = this.stateErrors.get(err);
      if (!copy) this.stateErrors.set(err, copy = Object.setPrototypeOf(new Error(err.message), own));
      return copy;
    }
    return own ? Object.setPrototypeOf(err, own) : err;
  }

  // Statics of the class the lists belong to (NodeList). filter() and map() are not NodeList members in browsers; here they
  // give the engine and embedding applications ordinary arrays
  public readonly listStatics: Record<PropertyKey, any> = { [Symbol.species]: Array };
  private readonly List: any;
  private readonly htmlProtos = new Map<string, object>();
  // new.target functions for Reflect.construct: per element tag, and per other class
  private readonly tagTargets = new Map<string, any>();
  private readonly targets = new Map<Function, any>();
  // Whether there ever was an element of this HTML name
  public made(tag: string): boolean { return this.tagTargets.has(tag); }
  // Host prototype -> this page's
  private readonly protos = new Map<object, object>();
  private options?: PageRealmOptions;

  // Script and stylesheet elements made by page code, waiting to be inserted
  public quirks = false;
  public readonly unstarted = new Set<MemoraElement>();
  // Microtasks for observers and "slotchange" (dom/mutation-observer.ts), once the page has a JS context
  public mutationHost?: () => any;
  // Some element of the page has a shadow root
  public hasShadow = false;
  // Loads or runs such an element (engine/document-loader.ts)
  public onStart?: (el: MemoraElement) => void;
  public startConnected(): void {
    if (!this.onStart) return;
    for (const el of [...this.unstarted]) {
      const ready = el.localName === 'iframe' || el.localName === 'frame' || el.localName === 'script' && el._kids.some(k => k.nodeType === 3 || k.nodeType === 4) ? true : el.localName === 'script' ? el._attrs?.has('src') || el._kids.length : el._attrs?.has('href');
      if (!ready || !this.unstarted.has(el) || !el.isConnected) continue;
      this.unstarted.delete(el);
      this.onStart(el);
    }
  }
  public run<T>(fn: () => T): T | undefined { return this.options ? this.options.run(fn) : fn(); }
  public report(err: unknown): void { if (this.options) this.options.report(err); else console.error(err); }
  public get host(): PageHost { return this.options!.host; }

  // Whether the page has a JS context
  public get attached(): boolean { return !!this.options; }

  constructor() {
    const List: any = function (...args: any[]) { return Reflect.construct(Array, args, List); };
    this.List = List;
    const Collection: any = function (...args: any[]) { return Reflect.construct(Array, args, Collection); };
    this.Collection = Collection;
    const Options: any = function (...args: any[]) { return Reflect.construct(Array, args, Options); };
    this.Options = Options;
  }

  public attach(options: PageRealmOptions): void {
    this.options = options;
    const { protos } = options.intrinsics;
    INTRINSICS.forEach((name, i) => { if (name !== 'Array') this.protos.set((globalThis as any)[name].prototype, protos[i]); });
    if (this._listProto) Object.setPrototypeOf(this._listProto, this.objectProto);
    if (this._collectionProto) Object.setPrototypeOf(this._collectionProto, this.objectProto);
    Object.setPrototypeOf(this.dom('node'), this.objectProto);
  }

  // The page's class of a name (HTMLDivElement, Text...), set with the page's globals. Classes are built when first used
  public classOf?: (name: string) => any;
  public eventOf?: (plain: any) => any;
  // A trusted MessageEvent of the page (common-globals.ts)
  public eventClass?: () => any;
  public messageEvent?: (type: string, init: object) => any;
  private lazyConstructor(proto: object, name: string): void {
    if (!Object.hasOwn(proto, Symbol.toStringTag)) Object.defineProperty(proto, Symbol.toStringTag, name === 'Document' ? { get(this: any) { return this?._xml ? 'XMLDocument' : 'HTMLDocument'; }, configurable: true } : { value: name, configurable: true });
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
    proto = withMembers(kind === 'node' ? null : this.dom(PARENT_KIND[kind] ?? 'node'), domDescriptors()[kind]);
    this.lazyConstructor(proto, KIND_CLASS[kind]);
    if (kind === 'node') Object.defineProperty(proto, REALM, { value: this });
    if (kind === 'element' || kind === 'document') Object.defineProperty(proto, Symbol.unscopables, { value: unscopables(kind), configurable: true });
    return (this.domProtos[kind] = proto);
  }

  // form[0] and select[0]: as many members as the page has had elements that could be there, in steps. Most pages need few of the 256
  private indexStep = 1;
  private counted = 0;
  private count(): void {
    if (++this.counted === 16 || this.counted === 64) this.addIndexes(this.counted === 16 ? 2 : 3);
  }
  private addIndexes(step: number): void {
    while (this.indexStep < step) {
      this.indexStep++;
      for (const name of INDEXED_CLASSES) { const proto = this.htmlProtos.get(name); if (proto) Object.defineProperties(proto, INDEX_STEPS[this.indexStep]); }
    }
  }
  // Elements of another page came in
  public allIndexes(): void { this.addIndexes(3); }

  // HTMLDivElement.prototype... by class name
  public htmlProto(name: string): object {
    let proto = this.htmlProtos.get(name);
    if (!proto) {
      proto = withMembers(name === 'HTMLElement' || name === 'SVGElement' ? this.dom('element') : this.htmlProto(SVG_PARENTS[name] ?? (/^HTML(Audio|Video)Element$/.test(name) ? 'HTMLMediaElement' : 'HTMLElement')), classDescriptors(name));
      this.lazyConstructor(proto, name);
      this.htmlProtos.set(name, proto);
      if (INDEXED_CLASSES.includes(name)) { Object.defineProperties(proto, ITERATOR); for (let step = 1; step <= this.indexStep; step++) Object.defineProperties(proto, INDEX_STEPS[step]); }
    }
    return proto;
  }

  // The class of an HTML name
  public classNameOf(tag: string): string { return CLASS_OF_TAG.get(tag) ?? (PLAIN_TAGS.has(tag) || tag.includes('-') ? 'HTMLElement' : 'HTMLUnknownElement'); }
  // `tag`: an HTML name, '#svg ' and the name of an SVG element, or '#element' for others
  private elementProto(tag: string): object {
    return tag === '#element' ? this.dom('element') : this.htmlProto(tag.startsWith('#svg') ? SVG_CLASSES.get(tag.slice(5)) ?? 'SVGElement' : CLASS_OF_TAG.get(tag) ?? (PLAIN_TAGS.has(tag) || tag.includes('-') ? 'HTMLElement' : 'HTMLUnknownElement'));
  }

  public build<T>(Class: new (...args: any[]) => T, args: any[]): T {
    let target;
    if ((Class as unknown) === MemoraElement) {
      const tag = args[0];
      if (this.counted < 64 && !UNCOUNTED.has(tag)) this.count();
      target = this.tagTargets.get(tag);
      if (!target) {
        const lower = String(tag).toLowerCase();
        // Unknown names share one entry: they are page input
        const key = lower.startsWith('#svg') ? (SVG_CLASSES.has(tag.slice(5)) ? tag : '#svg') : CLASS_OF_TAG.has(lower) || lower === '#element' ? lower : PLAIN_TAGS.has(lower) || lower.includes('-') ? 'b' : '#unknown';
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

  // Names of elements, for the variables of the page (named-elements.ts). They are kept until the page has its window
  private readonly names = new Set<string>();
  private onName?: (name: string) => void;
  public name(el: MemoraElement): void {
    for (const name of namesOf(el)) if (!this.names.has(name)) { this.names.add(name); this.onName?.(name); }
    const inForm = isFormControl(el);
    const note = (name: string | null, form: boolean) => {
      const key = `${form ? 'form' : 'document'} ${name}`;
      if (name && !this.ownNames.has(key)) { this.ownNames.add(key); this.onOwnName?.(name, form); }
    };
    if (inForm) { note(getAttr(el, 'id'), true); note(getAttr(el, 'name'), true); }
    if (el.localName in DOCUMENT_NAMES) for (const name of documentNamesOf(el)) note(name, false);
  }
  private readonly ownNames = new Set<string>();
  private onOwnName?: (name: string, inForm: boolean) => void;
  public installOwnNames(onName: (name: string, inForm: boolean) => void): void {
    this.onOwnName = onName;
    for (const key of this.ownNames) { const at = key.indexOf(' '); onName(key.slice(at + 1), key.slice(0, at) === 'form'); }
  }
  public installNames(onName: (name: string) => void): void {
    this.onName = onName;
    this.names.forEach(onName);
  }

  public place(root: MemoraNode): void {
    const stack: MemoraNode[] = [root];
    while (stack.length) {
      const node = stack.pop()!;
      // A node keeps the realm it was created in, as in browsers
      if (node[REALM]) continue;
      if (node.nodeType === 1 && this.counted < 64) this.count();
      const kind = node.nodeType === 11 ? (node instanceof MemoraShadowRoot ? 'shadow' : 'fragment') : ({ 2: 'attr', 3: 'text', 4: 'cdata', 7: 'instruction', 8: 'comment', 9: 'document', 10: 'doctype' } as Record<number, NodeKind>)[node.nodeType];
      Object.setPrototypeOf(node, kind ? this.dom(kind) : this.elementProto(isForeign(node as MemoraElement) ? ((node as MemoraElement)._ns === SVG_NS ? `#svg ${(node as MemoraElement).localName}` : '#element') : (node as MemoraElement).localName));
      for (const child of node._kids) stack.push(child);
      if ((node as MemoraDocument)._quirks) this.quirks = true;
      const el = node as MemoraElement;
      if (el._attrs) this.name(el);
      // Views made for the engine; the page gets its own
      el._classList = el._attrView = undefined;
      if (el._shadow) stack.push(el._shadow);
      if (el._content) stack.push(el._content);
    }
  }

  public list<T>(items: T[]): T[] {
    const proto = Object.getPrototypeOf(items);
    if (proto === this._listProto || proto === this._collectionProto) return items;
    // Named entries and item() of form collections too
    if (Object.getOwnPropertyNames(items).length > items.length + 1) {
      this.collectionProto;
      return Object.defineProperties(Reflect.construct(Array, NO_ARGS, this.Collection), Object.getOwnPropertyDescriptors(items) as any) as T[];
    }
    const out = this.newList();
    for (let i = 0; i < items.length; i++) out.push(items[i]);
    return out;
  }

  // An engine's array as one of the page
  public array<T>(items: T[]): T[] {
    return this.options && Object.getPrototypeOf(items) === Array.prototype ? Object.setPrototypeOf(items, this.options.intrinsics.protos[1]) : items;
  }
  // Lists are arrays inside, which is what the engine works with. The page's Array.isArray() is told that they are none
  public isList(value: object): boolean {
    const proto = Object.getPrototypeOf(value);
    return proto !== null && (proto === this._listProto || proto === this._collectionProto || proto === this._optionsProto || proto === this._radioProto);
  }

  private readonly promises = new WeakMap<Promise<any>, Promise<any>>();
  public adopt<T>(value: T): T {
    const v: any = value;
    if (v === null || typeof v !== 'object') return value;
    if (v instanceof Promise) {
      // `writer.ready` is the same promise each time
      let own = this.promises.get(v);
      if (!own) this.promises.set(v, own = this.options!.promise(v));
      return own as any;
    }
    // Already some page's: this one's, a subclass instance the page made, or a same-origin frame's
    if (v[REALM]) return value;
    if (MemoraNode.isNode(v)) { this.place(v); return value; }
    const proto = Object.getPrototypeOf(v);
    if (Array.isArray(v) && proto === Array.prototype) {
      for (let i = 0; i < v.length; i++) v[i] = this.adopt(v[i]);
      return this.array(v) as any;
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
    own = Object.create(hostProto, apiDescriptors(hostProto, this)) as object;
    Object.defineProperty(own, REALM, { value: this });
    const { name } = API_NAMES.get((hostProto as any).constructor) ?? {};
    if (name && !(Symbol.toStringTag in own)) Object.defineProperty(own, Symbol.toStringTag, { value: name, configurable: true });
    // Never the host's class, which every page would share
    defineLazy(own, { constructor: () => this.expose((hostProto as any).constructor) }, false);
    this.protos.set(hostProto, own);
    this.protos.set(own, own);
    return own;
  }

  // What custom element registries need from the page
  public elements?: ElementHost;
  // The document of the window, for `new Range()`
  public document?: MemoraDocument;
  // performance.now()
  public clock?: () => number;
  // What web-classes.ts hands to the members of elements
  public webParts?: { trackOf(el: object, mode: string): any; textTracks(media: object, elements: () => [object, string][]): any; addTextTrack(media: object, elements: () => [object, string][], kind: string, label: string, language: string): any };

  // This page's version of a host class, to be used as a global
  private readonly classes = new Map<Function, any>();
  public expose(Host: Ctor): any {
    const known = this.classes.get(Host);
    if (known) return known;
    const { name, illegal } = API_NAMES.get(Host) ?? { name: Host.name, illegal: false };
    const realm = this;
    const proto: any = this.apiProto(Host.prototype);
    const C: any = function (this: any, ...args: any[]) {
      if (!new.target) throw realm.fault(new TypeError(`Class constructor ${name} cannot be invoked without 'new'`));
      if (illegal) throw realm.fault(new TypeError(`Failed to construct '${name}': Illegal constructor`));
      // Node knows no document to resolve a relative URL against
      if (name === 'Request' && (Host as any) === Request && args.length && !(args[0] instanceof Request)) args[0] = new URL(String(args[0]), realm.host.url()).href;
      // Sources, sinks and transformers of streams
      if (STREAMS.has(Host) && args[0] !== null && typeof args[0] === 'object') args[0] = realm.callbackObject(args[0]);
      if ((Host as any) === MemoraRange) args = [realm.document];
      if ((Host as any) === PagePerformanceMark) args = realm.clock && args.length ? [String(args[0]), { startTime: realm.clock(), ...args[1] }] : args;
      if ((Host as any) === CustomElementRegistry) args = [realm.elements, true];
      try { return Reflect.construct(Host, args, new.target); } catch (err) { throw realm.fault(err); }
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
      if (typeof d.value === 'number') Object.defineProperty(C, key, d);
      if (typeof d.value !== 'function') continue;
      Object.defineProperty(C, key, { ...d, value: member(d.value, key, (...args) => { try { return realm.adopt(d.value.apply(Host, args)); } catch (err) { throw realm.fault(err); } }) });
    }
    Object.defineProperty(proto, 'constructor', { value: C, writable: true, configurable: true, enumerable: false });
    this.classes.set(Host, C);
    return C;
  }

  private callbackObject(source: any): object {
    const out: any = {};
    // Read when Node asks for them: the methods of a class instance are not enumerable
    for (const key of STREAM_HOOKS) Object.defineProperty(out, key, { get: () => {
      const fn = source[key];
      return typeof fn === 'function' ? this.callback((...args: any[]) => {
        const result = fn.apply(source, args.map(a => this.adopt(a)));
        if (result === null || typeof result !== 'object') return result;
        // Asked for its result here: Node would do it after the call, in the page's queue that nobody runs then
        return new Promise((resolve, reject) => {
          const { then } = result;
          const { drainLater } = this.options!;
          if (typeof then === 'function') then.call(result, (v: any) => { resolve(v); drainLater(); }, (e: any) => { reject(e); drainLater(); });
          else resolve(result);
        });
      }) : fn;
    } });
    return out;
  }

  // Page-side stand-ins for host objects of one class that are shared or not page objects: same members, called on the target
  public facade<T extends object[]>(name: string, ...targets: T): { objects: { [K in keyof T]: any }; Class: any; alias(view: object, of: object): object } {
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
      members[key] = mapFunctions(members[key], key, fn => member(fn, key, function (...args) { try { return realm.adopt(fn.apply(target(this), args)); } catch (err) { throw realm.fault(err); } }));
      const { set } = members[key];
      if (set) members[key].set = function (this: any, v: any) { set.call(target(this), v); };
    }
    const proto = Object.create(this.objectProto, members);
    Object.defineProperty(proto, 'constructor', { value: Class, writable: true, configurable: true });
    Object.defineProperty(Class, 'prototype', { value: proto, writable: false });
    const objects = targets.map(t => { const o = Object.create(proto); targetOf.set(o, t); return o; }) as any;
    // `view`: another object that stands for one of them (a proxy)
    return { objects, Class, alias: (view, of) => { targetOf.set(view, targetOf.get(of)!); return view; } };
  }
}

// Properties that are built when first read: most pages use few of the Web API classes.
// `shared`: the target is the global object of a page. Its accessors are then the same for all pages and find what to build by the
// object they are called on, which saves two functions per name and page
const builders = new WeakMap<object, Map<string, () => any>>();
// `alias`: the same global object as page code has it
export function shareLazy(global: object, alias: object): void { builders.set(global, new Map()); builders.set(alias, builders.get(global)!); }
// Page code that asks for the descriptor of such a property gets its value, as in browsers (v8-sandbox.ts)
const lazyGetters = new WeakSet<Function>();
export const isLazy = (getter: Function): boolean => lazyGetters.has(getter);
const sharedAccessors = new Map<string, PropertyDescriptor>();
const lazyAccessor = (name: string, listed: boolean): PropertyDescriptor => {
  const key = listed ? `+${name}` : name;
  let d = sharedAccessors.get(key);
  if (!d) {
    const settle = (on: any, value: any) => { Object.defineProperty(on, name, { value, writable: true, configurable: true, enumerable: listed }); return value; };
    const made: PropertyDescriptor = {
      get(this: any) { const create = builders.get(this)?.get(name); return create && settle(this, create()); },
      set(this: any, value: any) { if (builders.has(this)) settle(this, value); },
      configurable: true, enumerable: listed,
    };
    lazyGetters.add(made.get!);
    sharedAccessors.set(key, (d = made));
  }
  return d;
};
export function defineLazy(target: object, entries: Record<string, () => any>, enumerable = true, shared = false): void {
  const descriptors: PropertyDescriptorMap = {};
  let own = builders.get(target);
  if (shared && !own) builders.set(target, (own = new Map()));
  for (const name in entries) {
    const create = entries[name];
    // Classes are not listed by for...in
    const first = name.charCodeAt(0);
    const listed = enumerable && !(first > 64 && first < 91);
    if (shared) { own!.set(name, create); descriptors[name] = lazyAccessor(name, listed); continue; }
    const settle = (value: any) => { Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: listed }); return value; };
    const get = () => settle(create());
    lazyGetters.add(get);
    descriptors[name] = { get, set: settle, configurable: true, enumerable: listed };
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
