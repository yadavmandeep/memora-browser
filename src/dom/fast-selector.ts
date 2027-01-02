import { HTML_NS } from './names.js';
import { isModal } from './modals.js';
import { isPopoverOpen } from './popover.js';
import { MemoraDocument, chosenOptions, domTreeVersion, focusedElement, quirksSeen, getAttr, hasAttr, textOf, type MemoraElement, type MemoraNode, type MemoraShadowRoot } from './node.js';
import { radioGroupOf } from './form-owner.js';
import { retarget } from './event-path.js';
import { isDefined, isFace, states } from './faces.js';
import { inRange, isValid, willValidate } from './form-controls.js';
import { escapeIdent, quote, stripComments } from './css-syntax.js';

// CSS selectors (Selectors Level 4), compiled to one function per selector. A selector this does not know is an error, as
// in browsers: libraries try a selector and use their own code when it throws.

export type Test = (el: MemoraElement) => boolean;

export class SelectorError extends Error {}

const cache = new Map<string, Test | null>();
// null: not a valid selector
export function fastSelector(css: string): Test | null {
  let test = cache.get(css);
  if (test === undefined) {
    if (cache.size > 50_000) cache.clear();
    try { test = new Parser(css).all(); } catch (err) { if (!(err instanceof SelectorError)) throw err; test = null; }
    cache.set(css, test);
  }
  return test;
}

// The node querySelector() was called on, for :scope
let scope: MemoraNode | null = null;
export function within<T>(root: MemoraNode, fn: () => T): T {
  const outer = scope;
  scope = root;
  try { return fn(); } finally { scope = outer; }
}

// ---- Trees
const isElement = (node: MemoraNode | null | undefined): node is MemoraElement => !!node && node.nodeType === 1;
const parentOf = (el: MemoraNode): MemoraElement | null => { const p = el.parentNode; return isElement(p) ? p : null; };
// The shadow tree whose stylesheet is matched: its host is the parent of its top elements
let tree: MemoraShadowRoot | null = null;
export function inTree<T>(root: MemoraNode | null, fn: () => T): T {
  const outer = tree;
  tree = root?.nodeType === 11 && (root as MemoraShadowRoot).host ? (root as MemoraShadowRoot) : null;
  try { return fn(); } finally { tree = outer; }
}
const above = (el: MemoraNode): MemoraElement | null => { const p = el.parentNode; return isElement(p) ? p : tree !== null && (p as unknown) === tree ? tree.host : null; };
// Index among the siblings. Elements are often asked for one after another: the last place saves the search
let lastKids: MemoraNode[] | null = null, lastAt = 0;
function placeOf(siblings: MemoraNode[], el: MemoraElement): number {
  if (siblings !== lastKids || siblings[lastAt] !== el) lastAt = siblings === lastKids && siblings[lastAt + 1] === el ? lastAt + 1 : siblings.indexOf(el);
  lastKids = siblings;
  return lastAt;
}
function beside(el: MemoraElement, step: 1 | -1): MemoraElement | null {
  const siblings = el.parentNode?._kids;
  if (!siblings) return null;
  for (let i = placeOf(siblings, el) + step; i >= 0 && i < siblings.length; i += step) { const s = siblings[i]; if (isElement(s)) return s; }
  return null;
}
const inside = (el: MemoraNode, test: Test): boolean => el._kids.some(k => isElement(k) && (test(k) || inside(k, test)));
// Below the host of the tree is what the tree holds
const below = (el: MemoraElement): MemoraNode => (tree !== null && el === tree.host ? tree : el);
const isHtml = (el: MemoraElement) => el._ns === undefined || el._ns === HTML_NS;
const docOf = (el: MemoraElement): MemoraDocument | null => el.ownerDocument as MemoraDocument | null;
// Whether classes and ids have no case. Asked for one element after another, mostly of the same parent
let askedFor: MemoraNode | null = null, askedAt = -1, answer = false;
function quirky(el: MemoraElement): boolean {
  if (!quirksSeen(el)) return false;
  const near = el.parentNode ?? el;
  if (near !== askedFor || askedAt !== domTreeVersion()) { askedFor = near; askedAt = domTreeVersion(); answer = !!docOf(el)?._quirks; }
  return answer;
}
// Names of HTML elements in HTML documents have no case
const folds = (el: MemoraElement) => isHtml(el) && !docOf(el)?._xml;
const lower = (s: string) => (/[A-Z]/.test(s) ? s.replace(/[A-Z]+/g, c => c.toLowerCase()) : s);

const SPACE = /[ \t\n\r\f]/;
function hasWord(list: string | null, word: string): boolean {
  if (!list || !word) return false;
  for (let i = list.indexOf(word); i >= 0; i = list.indexOf(word, i + 1)) {
    const end = i + word.length;
    if ((i === 0 || SPACE.test(list[i - 1])) && (end === list.length || SPACE.test(list[end]))) return true;
  }
  return false;
}

// Attributes of HTML whose values have no case
const FOLDED_VALUES = new Set(('accept accept-charset align alink axis bgcolor charset checked clear codetype color compact declare defer dir direction disabled enctype face frame hreflang '
  + 'http-equiv lang language link media method multiple nohref noresize noshade nowrap readonly rel rev rules scope scrolling selected shape target text type valign valuetype vlink').split(' '));

// ---- State of elements
const type = (el: MemoraElement) => (getAttr(el, 'type') ?? '').toLowerCase();
const CONTROLS = new Set(['button', 'input', 'select', 'textarea', 'optgroup', 'option', 'fieldset']);
function disabled(el: MemoraElement): boolean {
  if (!isHtml(el) || !(CONTROLS.has(el.localName) || isFace(el))) return false;
  if (hasAttr(el, 'disabled')) return true;
  const parent = parentOf(el);
  // Options and their groups with the group or list they are in
  if (el.localName === 'option' || el.localName === 'optgroup') return !!parent && /^(optgroup|select)$/.test(parent.localName) && disabled(parent);
  for (let child: MemoraElement = el, p = parent; p; child = p, p = parentOf(p)) {
    // The first legend of a disabled fieldset stays usable
    if (p.localName === 'fieldset' && hasAttr(p, 'disabled') && !(child.localName === 'legend' && p._kids.find(k => isElement(k) && k.localName === 'legend') === child)) return true;
  }
  return false;
}
function up(el: MemoraElement, test: Test): MemoraElement | null {
  for (let p = parentOf(el); p; p = parentOf(p)) if (test(p)) return p;
  return null;
}
function optionsOf(select: MemoraNode, out: MemoraElement[] = []): MemoraElement[] {
  for (const k of select._kids) if (isElement(k)) { if (k.localName === 'option') out.push(k); else optionsOf(k, out); }
  return out;
}
function checked(el: MemoraElement): boolean {
  if (!isHtml(el)) return false;
  if (el.localName === 'input') return hasAttr(el, 'checked') && /^(checkbox|radio)$/.test(type(el));
  if (el.localName !== 'option') return false;
  const select = up(el, e => e.localName === 'select');
  return select ? chosenOptions(select).includes(el) : hasAttr(el, 'selected');
}
function indeterminate(el: MemoraElement): boolean {
  if (!isHtml(el)) return false;
  if (el.localName === 'progress') return !hasAttr(el, 'value');
  if (el.localName !== 'input') return false;
  if (type(el) === 'checkbox') return hasAttr(el, 'data-memora-indeterminate');
  const name = getAttr(el, 'name');
  return type(el) === 'radio' && !hasAttr(el, 'checked') && (!name || !radioGroupOf(el).some(e => hasAttr(e, 'checked')));
}
const submits = (el: MemoraElement) => (el.localName === 'button' && !/^(reset|button)$/.test(type(el))) || (el.localName === 'input' && /^(submit|image)$/.test(type(el)));
function byDefault(el: MemoraElement): boolean {
  if (el.localName === 'option') return hasAttr(el, 'selected');
  if (el.localName === 'input' && /^(checkbox|radio)$/.test(type(el))) return hasAttr(el, 'checked');
  if (!submits(el)) return false;
  const form = up(el, e => e.localName === 'form');
  let first: MemoraElement | null = null;
  if (form) inside(form, e => submits(e) && ((first = e), true));
  return first === el;
}
const NO_REQUIRED = /^(hidden|range|color|submit|image|reset|button)$/;
const requirable = (el: MemoraElement) => isHtml(el) && (el.localName === 'select' || el.localName === 'textarea' || (el.localName === 'input'));
const required = (el: MemoraElement) => requirable(el) && hasAttr(el, 'required') && !(el.localName === 'input' && NO_REQUIRED.test(type(el)));
const NOT_TYPED = /^(hidden|range|color|checkbox|radio|file|submit|image|reset|button)$/;
function editable(el: MemoraElement): boolean {
  if (!isHtml(el)) return false;
  if (el.localName === 'textarea' || (el.localName === 'input' && !NOT_TYPED.test(type(el)))) return !hasAttr(el, 'readonly') && !disabled(el);
  for (let e: MemoraElement | null = el; e; e = parentOf(e)) { const v = getAttr(e, 'contenteditable'); if (v !== null) return v.toLowerCase() !== 'false'; }
  return false;
}
const LISTED = 'button, input, select, textarea';
const invalid = (el: MemoraElement): boolean => (el.localName === 'form' || el.localName === 'fieldset' ? ((el as any).elements ?? el.querySelectorAll(LISTED)).some((c: MemoraElement) => willValidate(c) && !isValid(c)) : !isValid(el));
const judged = (el: MemoraElement) => isHtml(el) && (el.localName === 'form' || el.localName === 'fieldset' || willValidate(el));

const active = (el: MemoraElement): MemoraElement | null => { const doc = docOf(el); return doc ? ((doc as any).__memoraActive ? shown(focusedElement(doc), doc) : null) : null; };
// <body> stands for no element, unless it got the focus itself
const shown = (el: MemoraElement | null, doc: MemoraDocument) => (el === doc.body && (doc as any).__memoraActive !== el ? null : el);
const holds = (el: MemoraElement, inner: MemoraNode | null) => {
  for (let n: any = inner; n; n = n.parentNode ?? (n as MemoraShadowRoot).host) if (n === el) return true;
  return false;
};
// Inputs whose text decides with dir=auto
const AUTO_DIR = /^(|text|search|tel|url|email|password|submit|reset|button|hidden)$/;
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const LETTER = /\p{L}/u;
function firstStrong(text: string): 'ltr' | 'rtl' | null {
  for (const ch of text) if (LETTER.test(ch)) return RTL.test(ch) ? 'rtl' : 'ltr';
  return null;
}
function autoText(el: MemoraNode): 'ltr' | 'rtl' | null {
  for (const k of el._kids) {
    if (k.nodeType === 3) { const d = firstStrong(textOf(k)); if (d) return d; }
    if (!isElement(k) || /^(bdi|script|style|textarea|input)$/.test(k.localName) || /^(ltr|rtl|auto)$/i.test(getAttr(k, 'dir') ?? '')) continue;
    const d = autoText(k);
    if (d) return d;
  }
  return null;
}
export function directionOf(el: MemoraElement): 'ltr' | 'rtl' {
  for (let e: MemoraElement | null = el; e; e = parentOf(e) ?? ((e.parentNode as any)?.host as MemoraElement | undefined) ?? null) {
    const v = isHtml(e) ? getAttr(e, 'dir')?.toLowerCase() : undefined;
    if (v === 'ltr' || v === 'rtl') return v;
    if (v === 'auto' || (e.localName === 'bdi' && isHtml(e))) return (e.localName === 'input' && !AUTO_DIR.test(type(e)) ? null : /^(input|textarea)$/.test(e.localName) ? firstStrong(e.value) : autoText(e)) ?? 'ltr';
    if (e.localName === 'input' && type(e) === 'tel') return 'ltr';
  }
  return 'ltr';
}
function languageOf(el: MemoraElement): string {
  for (let e: MemoraElement | null = el; e; e = parentOf(e) ?? ((e.parentNode as any)?.host as MemoraElement | undefined) ?? null) {
    const v = getAttr(e, 'xml:lang') ?? (isHtml(e) ? getAttr(e, 'lang') : null);
    if (v !== null) return v;
  }
  let meta = '';
  const doc = docOf(el);
  if (doc) inside(doc, e => { if (e.localName === 'meta' && getAttr(e, 'http-equiv')?.toLowerCase() === 'content-language') { const v = getAttr(e, 'content') ?? ''; if (!v.includes(',')) meta = v.trim().split(/\s/)[0]; } return false; });
  return meta;
}
// Extended filtering of RFC 4647
function speaks(range: string, language: string): boolean {
  if (!language || !range) return !language && !range;
  const want = range.toLowerCase().split('-'), have = language.toLowerCase().split('-');
  if (want[0] !== '*' && want[0] !== have[0]) return false;
  let at = 1;
  for (let i = 1; i < want.length; i++) {
    if (want[i] === '*') continue;
    while (at < have.length && have[at] !== want[i]) { if (have[at].length === 1) return false; at++; }
    if (at++ >= have.length) return false;
  }
  return true;
}
// Set by the custom elements

const isLink = (el: MemoraElement) => (isHtml(el) ? el.localName === 'a' || el.localName === 'area' : el.localName === 'a') && (hasAttr(el, 'href') || (!isHtml(el) && hasAttr(el, 'xlink:href')));
const isRoot = (el: MemoraElement) => el.parentNode?.nodeType === 9;
const never: Test = () => false;
const sameKind = (el: MemoraElement): Test => e => e.localName === el.localName && (e._ns ?? HTML_NS) === (el._ns ?? HTML_NS);

const headingLevel = (el: MemoraElement): number => {
  const own = isHtml(el) ? /^h([1-6])$/.exec(el.localName) : null;
  if (!own) return 0;
  let level = Number(own[1]);
  for (let p: MemoraElement | null = el; p; p = parentOf(p) ?? ((p.parentNode as any)?.host as MemoraElement | undefined) ?? null) {
    const offset = /^\s*\+?(\d+)/.exec(getAttr(p, 'headingoffset') ?? '');
    if (offset) level += Number(offset[1]);
    if (hasAttr(p, 'headingreset')) break;
  }
  return Math.min(level, 9);
};

const PSEUDO: Record<string, Test> = {
  root: isRoot,
  scope: el => (scope && scope.nodeType !== 9 && scope.nodeType !== 11 ? el === scope : isRoot(el)),
  empty: el => !el._kids.some(k => k.nodeType === 1 || ((k.nodeType === 3 || k.nodeType === 4) && textOf(k) !== '')),
  'first-child': el => !beside(el, -1), 'last-child': el => !beside(el, 1), 'only-child': el => !beside(el, -1) && !beside(el, 1),
  'first-of-type': el => position(el, sameKind(el), 1) === 1, 'last-of-type': el => position(el, sameKind(el), -1) === 1,
  'only-of-type': el => position(el, sameKind(el), 1) === 1 && position(el, sameKind(el), -1) === 1,
  link: isLink, 'any-link': isLink, '-webkit-any-link': isLink, visited: never, hover: el => { const at = (docOf(el) as any)?.__memoraHover; return !!at?.isConnected && holds(el, at); }, active: never,
  focus: el => { const now = active(el); return now === el || (!!el._shadow && retarget(now, el) === el); }, 'focus-visible': el => active(el) === el && (!(docOf(el) as any).__memoraQuietFocus || editable(el)), 'focus-within': el => holds(el, active(el)),
  target: el => {
    const hash = /#(.+)$/.exec(docOf(el)?.URL ?? '')?.[1];
    if (!hash) return false;
    let id = hash;
    try { id = decodeURIComponent(hash); } catch { /* as it is */ }
    return getAttr(el, 'id') === id || (el.localName === 'a' && getAttr(el, 'name') === id);
  },
  enabled: el => isHtml(el) && (CONTROLS.has(el.localName) || isFace(el)) && !disabled(el), disabled,
  checked, indeterminate, default: byDefault, required, optional: el => requirable(el) && !required(el),
  'read-write': editable, 'read-only': el => !editable(el),
  'placeholder-shown': el => (el.localName === 'input' || el.localName === 'textarea') && hasAttr(el, 'placeholder') && !el.value,
  valid: el => judged(el) && !invalid(el), invalid: el => judged(el) && invalid(el), 'user-valid': never, 'user-invalid': never, 'in-range': el => inRange(el) === true, 'out-of-range': el => inRange(el) === false,
  defined: el => isDefined(el, isHtml(el)), modal: isModal, open: el => (el.localName === 'dialog' || el.localName === 'details') && hasAttr(el, 'open'),
  // Of shadow trees, which only their own stylesheets reach
  host: el => tree !== null && el === tree.host,
  heading: el => headingLevel(el) > 0,
  fullscreen: never, 'popover-open': isPopoverOpen, 'picture-in-picture': never, autofill: never, '-webkit-autofill': never, '-webkit-full-screen': never, playing: never,
  paused: el => el.localName === 'video' || el.localName === 'audio', seeking: never, buffering: never, stalled: never, muted: never, 'volume-locked': never,
  'active-view-transition': never, 'target-current': never, 'xr-overlay': never,
};
const PSEUDO_ELEMENTS = new Set(('before after first-line first-letter marker placeholder selection backdrop file-selector-button cue target-text spelling-error grammar-error details-content '
  + 'view-transition scroll-marker scroll-marker-group column checkmark picker-icon search-text').split(' '));
const PSEUDO_ELEMENT_CALLS = new Set('slotted part cue highlight picker view-transition-group view-transition-image-pair view-transition-old view-transition-new scroll-button'.split(' '));

// Place among the siblings a test accepts, from 1; `step`: counted from the start or the end
function position(el: MemoraElement, test: Test, step: 1 | -1): number {
  const siblings = el.parentNode?._kids;
  if (!siblings) return 1;
  let n = 0;
  for (let i = step === 1 ? 0 : siblings.length - 1; i >= 0 && i < siblings.length; i += step) {
    const s = siblings[i];
    if (!isElement(s)) continue;
    if (test(s)) n++;
    if (s === el) return n;
  }
  return n;
}
const any: Test = () => true;
const nth = (a: number, b: number, step: 1 | -1, of: (el: MemoraElement) => Test): Test => el => {
  const test = of(el);
  if (!test(el)) return false;
  const n = position(el, test, step) - b;
  return a === 0 ? n === 0 : n % a === 0 && n / a >= 0;
};

// ---- What is above an element
// Most rules of a page fail because an ancestor they need is not there at all. The ids, classes and names above an element
// are kept as a set of 512 bits: a name whose bit is missing is certainly not there, and nobody has to climb to find out
const WORDS = 16;
const hashes = new Map<string, number>();
function hashOf(key: string): number {
  let h = hashes.get(key);
  if (h === undefined) {
    h = 0;
    // Quirks mode knows no case
    for (const ch of lower(key)) h = (Math.imul(h, 31) + ch.codePointAt(0)!) | 0;
    h = ((h ^ (h >>> 15)) >>> 0) % (WORDS * 32);
    if (hashes.size > 50_000) hashes.clear();
    hashes.set(key, h);
  }
  return h;
}
let aboveVersion = -1;
let sets = new WeakMap<MemoraNode, Uint32Array>();
let lastParent: MemoraNode | null = null, lastSet: Uint32Array;
function namesUpTo(node: MemoraNode): Uint32Array {
  let set = sets.get(node);
  if (!set) {
    const parent = node.parentNode;
    set = parent ? namesUpTo(parent).slice() : new Uint32Array(WORDS);
    if (isElement(node)) {
      const add = (key: string) => { const h = hashOf(key); set![h >>> 5] |= 1 << (h & 31); };
      const id = getAttr(node, 'id'), own = getAttr(node, 'class');
      add(node.localName);
      if (id) add(`#${id}`);
      if (own) for (const c of own.split(/[ \t\n\r\f]+/)) if (c) add(`.${c}`);
    }
    sets.set(node, set);
  }
  return set;
}
function mayBeAbove(el: MemoraElement, hash: number): boolean {
  const parent = el.parentNode;
  // The host above a shadow tree is not part of the set
  if (tree !== null || !parent) return true;
  if (aboveVersion !== domTreeVersion()) { aboveVersion = domTreeVersion(); sets = new WeakMap(); lastParent = null; }
  if (parent !== lastParent) { lastSet = namesUpTo(parent); lastParent = parent; }
  return (lastSet[hash >>> 5] & (1 << (hash & 31))) !== 0;
}

function combine(combinator: string, left: Test): Test {
  switch (combinator) {
    case '>': return el => { const p = above(el); return !!p && left(p); };
    case '+': return el => { const p = beside(el, -1); return !!p && left(p); };
    case '~': return el => {
      const siblings = el.parentNode?._kids;
      if (!siblings) return false;
      for (const s of siblings) {
        if (s === el) return false;
        if (isElement(s) && left(s)) return true;
      }
      return false;
    };
    default: return el => {
      for (let p = above(el); p; p = p !== tree?.host ? above(p) : null) if (left(p)) return true;
      return false;
    };
  }
}
const both = (a: Test, b: Test): Test => el => b(el) && a(el);
const every = (tests: Test[]): Test => {
  if (tests.length === 1) return tests[0];
  if (tests.length === 2) { const [a, b] = tests; return el => a(el) && b(el); }
  return el => { for (const t of tests) if (!t(el)) return false; return true; };
};
const some = (tests: Test[]): Test => (tests.length === 1 ? tests[0] : el => tests.some(t => t(el)));

const START = /[a-zA-Z_\u0080-\uffff]/;
const IDENT = /[\w\u0080-\uffff-]+/y;

// Of a stylesheet's selector
export interface StyleSelector {
  // Matches the element; with a pseudo-element, the element it belongs to
  test: Test;
  // ids * 2^20 + classes * 2^10 + names
  specificity: number;
  // As browsers write it
  text: string;
  // Pseudo-elements at its end, outermost first. `inner`: what a slotted element must match
  pseudos: Array<{ name: string; args: string[]; inner?: Test }>;
  // Id, class or name the matching element must have ('' when it is not that simple)
  key: string;
  // The matching element has one of these: its key, or those of an `:is(.a, .b)`
  keys: string[];
  // May match the host of its shadow tree
  host: boolean;
}
export interface SelectorContext {
  // Selectors of the rule around a nested one, for `&`
  outer?: StyleSelector[] | null;
  nested?: boolean;
  // Prefixes of @namespace; '' is the default one
  namespaces?: Map<string, string>;
}
// null: not a valid list of selectors
export function styleSelectors(css: string, context: SelectorContext = {}): StyleSelector[] | null {
  try { return new Parser(css, false, context).selectors(); } catch (err) { if (!(err instanceof SelectorError)) throw err; return null; }
}

const A = 1048576, B = 1024;
// Counts stay below the next column
const plus = (x: number, y: number) => Math.min(Math.floor(x / A) + Math.floor(y / A), 1023) * A + Math.min((Math.floor(x / B) % B) + (Math.floor(y / B) % B), 1023) * B + Math.min((x % B) + (y % B), 1023);
// Whether a featureless host matches: null when it is asked for something it does not have
type OnHost = (host: MemoraElement) => boolean | null;
interface List { test: Test; keys: string[] | null; texts: string[]; weight: number; onHost: OnHost; hostish: boolean }
const nothing: OnHost = () => null;
// Pseudo-classes a pseudo-element can be in
const ON_PSEUDO = /^(hover|active|focus|focus-visible|focus-within|enabled|disabled|horizontal|vertical|decrement|increment|start|end|double-button|single-button|no-button|corner-present|window-inactive)$/;
const STRUCTURAL = /^(root|empty|scope|(first|last|only)-(child|of-type)|nth-.*|has|host|host-context)$/;

class Parser {
  private at = 0;
  private readonly css: string;
  // What was read so far, as browsers write it, and its specificity
  private out = '';
  private weight = 0;
  private key = '';
  private keys: string[] = [];
  // Hashes of the names that have to be above the element
  private over: number[] = [];
  private pseudos: StyleSelector['pseudos'] = [];
  private onHost: OnHost = nothing;
  private hostish = false;
  private nesting = false;
  // Pseudo-element whose pseudo-classes are read
  private on = '';
  constructor(css: string, private readonly inHas = false, private readonly sheet?: SelectorContext) {
    this.css = stripComments(css).replace(/\0/g, '\ufffd');
  }
  private fail(): never { throw new SelectorError(this.css); }
  private space(): boolean { const from = this.at; while (this.at < this.css.length && SPACE.test(this.css[this.at])) this.at++; return this.at > from; }
  private take(text: string): boolean { if (!this.css.startsWith(text, this.at)) return false; this.at += text.length; return true; }

  all(): Test {
    const { test } = this.list(false);
    if (this.at < this.css.length) this.fail();
    return test;
  }

  selectors(): StyleSelector[] {
    return splitList(this.css).map(part => {
      const nested = this.sheet!.nested;
      let p = new Parser(nested && /^[ \t\r\n\f]*[>+~]/.test(part) ? `& ${part}` : part, false, this.sheet);
      let test = p.complex();
      if (nested && !p.nesting) { p = new Parser(`& ${part}`, false, this.sheet); test = p.complex(); }
      if (p.at < p.css.length) p.fail();
      return { test, specificity: p.weight, text: p.out, pseudos: p.pseudos, key: p.hostish ? '' : p.key, keys: p.hostish || !p.keys.length ? [''] : p.keys, host: p.hostish };
    });
  }

  private nested(css: string, inHas = this.inHas, implied = false): Parser { const p = new Parser(css, inHas, this.sheet); p.on = this.on; p.implied = implied; return p; }
  // The default namespace counts for compounds without a name too, except inside of :is() and its kind
  private implied = true;

  // Selectors up to the end or a closing parenthesis
  private list(relative: boolean): List {
    const { out, weight, onHost, hostish, over, keys } = this;
    const tests: Test[] = [], texts: string[] = [], hosts: OnHost[] = [];
    let most = 0, anyHost = false, of: string[] | null = [];
    do {
      this.out = ''; this.weight = 0; this.hostish = false; this.onHost = nothing;
      tests.push(relative ? this.relative() : this.complex());
      texts.push(this.out); hosts.push(this.onHost);
      most = Math.max(most, this.weight); anyHost ||= this.hostish;
      of = of && this.keys.length && !this.hostish ? [...new Set([...of, ...this.keys])] : null;
    } while (this.take(','));
    Object.assign(this, { out, weight, onHost, hostish, over, keys });
    return { test: some(tests), keys: of, texts, weight: most, onHost: anyOf(hosts), hostish: anyHost };
  }

  private complex(): Test {
    this.space();
    this.over = [];
    let test = this.compound();
    for (;;) {
      const gap = this.space();
      const ch = this.css[this.at];
      if (ch === undefined || ch === ',' || ch === ')') {
        const { over } = this;
        if (!over.length) return test;
        // Most elements are ruled out by what is above them, before any test is made
        const inner = test;
        return el => { for (const h of over) if (!mayBeAbove(el, h)) return false; return inner(el); };
      }
      test = this.next(test, ch, gap);
    }
  }
  private next(left: Test, ch: string, gap: boolean): Test {
    const combinator = ch === '>' || ch === '+' || ch === '~' ? ch : '';
    if (combinator) { this.at++; this.space(); } else if (!gap) this.fail();
    // Nothing is inside of a pseudo-element or beside it
    if (this.pseudos.length) this.fail();
    this.out += combinator ? ` ${combinator} ` : ' ';
    // Id, class or name of the left side
    const key = this.hostish ? '' : this.key;
    const right = this.compound();
    const { onHost } = this;
    // The host has no parent in its tree
    this.onHost = host => (onHost(host) === null ? null : false);
    if (key && combinator !== '+' && combinator !== '~') this.over.push(hashOf(key));
    return both(combine(combinator, left), right);
  }

  // Of :has(): the anchor is the element itself, so each step is looked for from there
  private relative(): Test {
    this.space();
    const first = /[>+~]/.test(this.css[this.at] ?? '') ? this.css[this.at++] : '';
    let anchor: MemoraElement | null = null;
    // Tests go from right to left and end at the anchor
    this.space();
    if (first) this.out = `${first} `;
    let test = both(combine(first, el => el === anchor), this.compound());
    for (;;) {
      const gap = this.space();
      const ch = this.css[this.at];
      if (ch === undefined || ch === ',' || ch === ')') break;
      test = this.next(test, ch, gap);
    }
    const deep = first === '' || first === '>';
    return el => {
      const before = anchor;
      anchor = el;
      try {
        if (deep) return inside(below(el), test);
        // Nothing is beside the host of the tree
        if (tree !== null && el === tree.host) return false;
        for (let s = beside(el, 1); s; s = beside(s, 1)) if (test(s) || inside(s, test)) return true;
        return false;
      } finally { anchor = before; }
    };
  }

  private escape(): string {
    this.at++;
    const m = /^[0-9a-fA-F]{1,6}/.exec(this.css.slice(this.at, this.at + 6));
    if (m) {
      this.at += m[0].length;
      if (this.take('\r\n')) { /* one space */ } else if (SPACE.test(this.css[this.at] ?? '')) this.at++;
      const code = parseInt(m[0], 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) ? '\ufffd' : String.fromCodePoint(code);
    }
    if (this.at >= this.css.length) return '\ufffd';
    if (/[\n\r\f]/.test(this.css[this.at])) this.fail();
    const ch = String.fromCodePoint(this.css.codePointAt(this.at)!);
    this.at += ch.length;
    return ch;
  }

  // `any`: also what an identifier may not start with (#1a)
  private ident(any = false): string | null {
    const c = this.css[this.at], next = this.css[this.at + 1] ?? '';
    if (!any && !(c !== undefined && (START.test(c) || (c === '\\' && !/[\n\r\f]/.test(next)) || (c === '-' && (START.test(next) || next === '-' || next === '\\'))))) return null;
    let out = '';
    for (;;) {
      IDENT.lastIndex = this.at;
      const m = IDENT.exec(this.css);
      if (m) { out += m[0]; this.at = IDENT.lastIndex; }
      if (this.css[this.at] === '\\' && !/[\n\r\f]/.test(this.css[this.at + 1] ?? '')) out += this.escape();
      else return out || null;
    }
  }

  private text(): string {
    const quote = this.css[this.at++];
    let out = '';
    for (;;) {
      const ch = this.css[this.at];
      if (ch === undefined) return out;
      if (ch === quote) { this.at++; return out; }
      if (/[\n\r\f]/.test(ch)) this.fail();
      if (ch !== '\\') { out += ch; this.at++; continue; }
      if (this.at + 1 >= this.css.length) { this.at++; return out; }
      if (/[\n\r\f]/.test(this.css[this.at + 1])) { this.at += this.css.startsWith('\r\n', this.at + 1) ? 3 : 2; continue; }
      out += this.escape();
    }
  }

  // `name`, `*|name`, `|name`. Prefixes are declared by a stylesheet with @namespace; elsewhere they are an error
  private qualified(star: boolean): { any: boolean; none: boolean; name: string; ns?: string; prefix: string } | null {
    const from = this.at;
    const piped = (at: number) => this.css[at] === '|' && this.css[at + 1] !== '=';
    const local = () => (star && this.take('*') ? '*' : this.ident()) ?? this.fail();
    if (piped(this.at)) { this.at++; return { any: false, none: true, name: local(), prefix: '|' }; }
    if (this.css[this.at] === '*') {
      if (piped(this.at + 1)) { this.at += 2; return { any: true, none: false, name: local(), prefix: '*|' }; }
      if (!star) this.fail();
      this.at++;
      return { any: true, none: false, name: '*', prefix: '' };
    }
    const name = this.ident();
    if (name === null) { this.at = from; return null; }
    if (piped(this.at)) {
      const ns = this.sheet?.namespaces?.get(name) ?? this.fail();
      this.at++;
      return { any: false, none: false, name: local(), ns, prefix: `${escapeIdent(name)}|` };
    }
    return { any: true, none: false, name, prefix: '' };
  }

  private compound(): Test {
    const tests: Test[] = [];
    const from = this.at;
    const { out } = this;
    this.out = '';
    this.hostish = false;
    let rank = 0, best = '', either: string[] = [];
    const key = (r: number, text: string) => { if (r > rank) { rank = r; best = text; } };
    // On the host: `null` for what it does not have
    const hosts: OnHost[] = [];
    if (this.css[this.at] === '&') { tests.push(this.outer(hosts)); if (this.sheet?.outer?.length === 1) key(0.5, this.sheet.outer[0].key); }
    const tag = this.qualified(true);
    let first = '';
    if (tag) {
      const { name, none, prefix } = tag;
      const folded = lower(name);
      const ns = tag.ns ?? (prefix ? undefined : this.sheet?.namespaces?.get(''));
      if (none) tests.push(el => el._ns === null);
      else if (ns !== undefined) tests.push(el => (el._ns === undefined ? HTML_NS : el._ns ?? '') === ns);
      if (name !== '*') { tests.push(folded === name ? el => el.localName === name : el => el.localName === (folds(el) ? folded : name)); this.weight = plus(this.weight, 1); key(1, folded); } else if (!none) tests.push(any);
      // A prefix that changes nothing is left out
      const shown = prefix === '*|' && !this.sheet?.namespaces?.has('') ? '' : tag.ns !== undefined && tag.ns === this.sheet?.namespaces?.get('') ? '' : prefix;
      first = shown + (name === '*' ? '*' : escapeIdent(name));
      hosts.push(nothing);
    }
    let last = '', alone = !tag;
    const byDefault = this.implied && !tag ? this.sheet?.namespaces?.get('') : undefined;
    for (;;) {
      const ch = this.css[this.at];
      if (byDefault !== undefined && !last && ch !== undefined && !/^(?:[\s,)>+~&]|:host(?![\w-]))/i.test(this.css.slice(this.at, this.at + 6))) alone = false;
      if (ch === ':') {
        if (this.css[this.at + 1] === ':' || /^:(before|after|first-line|first-letter)(?![\w-])/i.test(this.css.slice(this.at, this.at + 14))) {
          this.at += this.css[this.at + 1] === ':' ? 2 : 1;
          last = this.pseudoElement(last);
          this.on = last;
          if (!this.sheet) tests.push(never);
        } else {
          this.at++;
          const before: boolean = this.hostish;
          this.onHost = nothing; this.hostish = false; this.keys = [];
          const test = this.pseudoClass(last);
          if (this.keys.length) either = this.keys;
          this.hostish ||= before;
          // Of ::part() the element itself is asked; no other pseudo-element is ever in a state
          if (last && this.sheet && last !== 'part') tests.push(never);
          else tests.push(test);
          hosts.push(this.onHost);
        }
        continue;
      }
      if (last) { if (ch === '.' || ch === '#' || ch === '[') this.fail(); break; }
      if (ch === '&') { tests.push(this.outer(hosts)); continue; }
      if (ch === '.') {
        this.at++;
        const name = this.ident() ?? this.fail();
        const folded = lower(name);
        tests.push(el => { const own = getAttr(el, 'class'); return own !== null && (hasWord(own, name) || (quirksSeen(el) && hasWord(lower(own), folded) && quirky(el))); });
        this.out += `.${escapeIdent(name)}`; this.weight = plus(this.weight, B); key(2, `.${name}`);
      } else if (ch === '#') {
        this.at++;
        const id = this.ident() ?? this.fail();
        const folded = lower(id);
        tests.push(el => { const own = getAttr(el, 'id'); return own !== null && (own === id || (quirksSeen(el) && lower(own) === folded && quirky(el))); });
        this.out += `#${escapeIdent(id)}`; this.weight = plus(this.weight, A); key(3, `#${id}`);
      } else if (ch === '[') { tests.push(this.attribute()); this.weight = plus(this.weight, B); }
      else break;
      hosts.push(nothing);
    }
    if (this.at === from) this.fail();
    if (byDefault !== undefined && !alone) { tests.push(el => (el._ns === undefined ? HTML_NS : el._ns ?? '') === byDefault); hosts.push(nothing); }
    this.on = '';
    this.key = best;
    this.keys = best ? [best] : either;
    const rest = this.out;
    this.out = out + (first === '*' && rest ? rest : first + rest);
    const test = every(tests);
    if (!this.sheet) return test;
    const { hostish } = this;
    const onHost: OnHost = host => { let all: boolean | null = true; for (const h of hosts) { const v = h(host); if (v === null) return null; all &&= v; } return hosts.length ? all : null; };
    this.onHost = onHost;
    return el => (tree !== null && el === tree.host ? hostish && onHost(el) === true : test(el));
  }

  // `&`: what the rule around matches; without one, what :scope does
  private outer(hosts: OnHost[]): Test {
    this.at++;
    this.out += '&';
    this.nesting = true;
    const around = this.sheet?.outer;
    if (!around?.length) { hosts.push(() => true); return PSEUDO.scope; }
    this.weight = plus(this.weight, Math.max(...around.map(s => s.specificity)));
    this.hostish ||= around.some(s => s.host);
    hosts.push(host => around.some(s => !s.pseudos.length && s.test(host)));
    return el => around.some(s => !s.pseudos.length && s.test(el));
  }

  private attribute(): Test {
    this.at++;
    this.space();
    const q = this.qualified(false) ?? this.fail();
    const { name } = q;
    const folded = lower(name);
    // With "*|", also attributes of a namespace
    const wide = q.any && q.prefix === '*|', inNs = q.ns !== undefined;
    // `folding`: values without case, which only attributes of HTML have on their own
    const has = (el: MemoraElement, check: ((v: string, folding: boolean) => boolean) | null): boolean => {
      const key = folded === name || folds(el) ? folded : name;
      if (!inNs && !el._attrNs?.has(key)) {
        const own = getAttr(el, key);
        if (own !== null && (!check || check(own, true))) return true;
      }
      if (!(wide || inNs) || !el._attrNs || !el._attrs) return false;
      for (const [k, own] of el._attrNs) if ((own.local === key || own.local === name) && (wide || own.ns === q.ns) && (!check || check(getAttr(el, k) ?? '', false))) return true;
      return false;
    };
    const shown = `[${q.prefix === '|' ? '' : q.prefix}${escapeIdent(name)}`;
    this.space();
    if (this.take(']') || this.at >= this.css.length) { this.out += `${shown}]`; return folded === name && !wide && !inNs ? el => hasAttr(el, name) && !el._attrNs?.has(name) : el => has(el, null); }
    const operator = /^[~|^$*]?=/.exec(this.css.slice(this.at, this.at + 2))?.[0] ?? this.fail();
    this.at += operator.length;
    this.space();
    const value = /["']/.test(this.css[this.at] ?? '') ? this.text() : this.ident() ?? this.fail();
    this.space();
    const flag = this.ident()?.toLowerCase();
    if (flag !== undefined && flag !== 'i' && flag !== 's') this.fail();
    this.space();
    if (!this.take(']') && this.at < this.css.length) this.fail();
    this.out += `${shown}${operator}${quote(value)}${flag ? ` ${flag}` : ''}]`;
    const check = comparison(operator, value);
    const foldable = flag === 'i' || (flag === undefined && FOLDED_VALUES.has(folded));
    if (!foldable) return el => has(el, check);
    const loose = comparison(operator, lower(value));
    return el => has(el, (v, folding) => (flag === 'i' || (folding && folds(el)) ? loose(lower(v)) : check(v)));
  }

  // `after`: the pseudo-element before this one
  private pseudoElement(after: string): string {
    const name = this.ident()?.toLowerCase() ?? this.fail();
    const args: string[] = [];
    let inner: Test | undefined;
    let shown = '';
    if (this.css[this.at] === '(') {
      if (!PSEUDO_ELEMENT_CALLS.has(name)) this.fail();
      this.at++;
      this.space();
      if (name === 'slotted') {
        const { out, weight, hostish } = this;
        this.out = ''; this.weight = 0;
        inner = this.compound();
        if (this.pseudos.length) this.fail();
        shown = this.out;
        Object.assign(this, { out, weight: plus(weight, this.weight), hostish });
      } else {
        const wild = name.startsWith('view-transition') || name === 'scroll-button';
        for (;;) {
          this.space();
          const word = wild && this.take('*') ? '*' : wild && this.take('.') ? `.${this.ident() ?? this.fail()}` : this.ident();
          if (word === null) break;
          args.push(word);
          if (!this.space() && this.css[this.at] !== '.') break;
        }
        if (!args.length || (name !== 'part' && !wild && args.length > 1)) this.fail();
        shown = args.map(a => (a === '*' || a[0] === '.' ? a : escapeIdent(a))).join(' ');
      }
      this.close();
      shown = `(${shown})`;
    } else if (!PSEUDO_ELEMENTS.has(name) && !/^-webkit-./.test(name) && name !== 'picker') this.fail();
    if (after === 'slotted' && !/^(before|after|marker|first-line|first-letter|placeholder|file-selector-button|details-content)$/.test(name)) this.fail();
    if (after && !/^(slotted|part|-webkit-.*)$/.test(after) && !(/^(before|after)$/.test(after) && name === 'marker') && !/^(details-content|picker|scroll-marker.*|column|view-transition.*|checkmark)$/.test(after)) this.fail();
    if (/^(slotted|part)$/.test(name) && after) this.fail();
    this.out += `::${escapeIdent(name)}${shown}`;
    this.weight = plus(this.weight, 1);
    this.pseudos.push({ name, args, inner });
    return name;
  }

  private close(): void { this.space(); if (!this.take(')') && this.at < this.css.length) this.fail(); }

  // Text up to the parenthesis that closes this one
  private argument(): string {
    const from = this.at;
    for (let depth = 0; this.at < this.css.length; this.at++) {
      const ch = this.css[this.at];
      if (ch === '\\') { this.at++; continue; }
      if (ch === '"' || ch === "'") { this.text(); this.at--; continue; }
      if (ch === '(' || ch === '[') depth++;
      else if ((ch === ')' || ch === ']') && depth-- === 0) break;
    }
    const out = this.css.slice(from, this.at);
    this.close();
    return out;
  }

  // `on`: the pseudo-element it follows
  private pseudoClass(on: string): Test {
    const name = this.ident()?.toLowerCase() ?? this.fail();
    if (on === 'slotted') this.fail();
    on ||= this.on;
    if (on === 'part' ? STRUCTURAL.test(name) : on && !ON_PSEUDO.test(name) && !/^(is|where|not)$/.test(name) && !on.startsWith('-webkit-')) this.fail();
    const { sheet } = this;
    if (this.css[this.at] !== '(') {
      if (!Object.hasOwn(PSEUDO, name)) { if (on.startsWith('-webkit-') && ON_PSEUDO.test(name)) { this.out += `:${name}`; this.weight = plus(this.weight, B); return never; } this.fail(); }
      this.out += `:${name}`;
      this.weight = plus(this.weight, B);
      if (name === 'host') { this.hostish = true; this.onHost = PSEUDO.host; }
      return PSEUDO[name];
    }
    this.at++;
    const put = (args: string) => { this.out += `:${name}(${args})`; };
    const joined = (l: List) => l.texts.join(', ');
    switch (name) {
      case 'not': {
        const { implied } = this;
        this.implied = false;
        const inner = this.list(false);
        this.implied = implied;
        this.close();
        if (this.pseudos.length && !on) this.fail();
        put(joined(inner));
        this.weight = plus(this.weight, inner.weight);
        this.hostish ||= inner.hostish;
        this.onHost = host => { const v = inner.onHost(host); return v === null ? null : !v; };
        const { test } = inner;
        return el => !test(el);
      }
      case 'is': case 'where': case '-webkit-any': case 'matches': {
        // What is unknown in the list is left out
        const tests: Test[] = [], texts: string[] = [], hosts: OnHost[] = [];
        let most = 0, keys: string[] | null = [];
        for (const part of splitList(this.argument())) {
          try {
            const p = this.nested(part);
            const l = p.list(false);
            if (p.at < p.css.length || p.pseudos.length) p.fail();
            tests.push(l.test); texts.push(l.texts[0]); hosts.push(l.onHost);
            most = Math.max(most, l.weight);
            this.hostish ||= l.hostish; this.nesting ||= p.nesting;
            keys = keys && l.keys ? [...new Set([...keys, ...l.keys])] : null;
          } catch (err) { if (!(err instanceof SelectorError) || name === '-webkit-any') throw err; if (part.trim()) texts.push(part.trim()); if (part.includes('&')) this.nesting = true; }
        }
        put(texts.join(', '));
        if (name !== 'where') this.weight = plus(this.weight, most);
        this.onHost = anyOf(hosts);
        this.keys = keys ?? [];
        return tests.length ? some(tests) : never;
      }
      case 'has': {
        if (this.inHas) this.fail();
        const inner = this.nested(this.argument(), true);
        const l = inner.list(true);
        if (inner.at < inner.css.length || inner.pseudos.length) this.fail();
        put(joined(l));
        this.nesting ||= inner.nesting;
        this.weight = plus(this.weight, l.weight);
        this.onHost = l.test;
        return l.test;
      }
      case 'nth-child': case 'nth-last-child': case 'nth-of-type': case 'nth-last-of-type': {
        const m = /^\s*(?:(even|odd)|([+-]?\d*)n(?:\s*([+-])\s*(\d+)|(-\d+))?|([+-]?\d+))(?:\s+of(?=[\s.#:[*&])([^]*))?\s*$/i.exec(this.argument()) ?? this.fail();
        const [, word, step, sign, plusB, minus, only, of] = m;
        const whole = (n: number) => Math.max(-2147483648, Math.min(2147483647, n));
        if (of !== undefined && name.endsWith('type')) this.fail();
        const a = word ? 2 : only !== undefined ? 0 : step === '' || step === '+' ? 1 : step === '-' ? -1 : whole(Number(step));
        const b = word ? (word.toLowerCase() === 'odd' ? 1 : 0) : whole(only !== undefined ? Number(only) : plusB !== undefined ? Number(sign + plusB) : Number(minus ?? 0));
        const inner = of === undefined ? null : this.nested(of);
        const l = inner?.list(false);
        if (inner && (inner.at < inner.css.length || inner.pseudos.length)) this.fail();
        const formula = a === 0 ? String(b) : `${a === 1 ? '' : a === -1 ? '-' : a}n${b > 0 ? `+${b}` : b < 0 ? b : ''}`;
        put(formula + (l ? ` of ${joined(l)}` : ''));
        this.weight = plus(this.weight, plus(B, l?.weight ?? 0));
        const wanted = l?.test ?? any;
        return nth(a, b, name.includes('last') ? -1 : 1, name.endsWith('type') ? sameKind : () => wanted);
      }
      case 'lang': {
        const ranges: string[] = [], texts: string[] = [];
        do {
          this.space();
          const quoted = /["']/.test(this.css[this.at] ?? '');
          const range = quoted ? this.text() : this.range();
          ranges.push(range); texts.push(quoted ? quote(range) : range[0] === '*' ? range : escapeIdent(range));
          this.space();
        } while (this.take(','));
        this.close();
        put(texts.join(', '));
        this.weight = plus(this.weight, B);
        return el => { const own = languageOf(el); return ranges.some(r => speaks(r, own)); };
      }
      case 'dir': {
        this.space();
        const wanted = this.ident()?.toLowerCase() ?? this.fail();
        this.close();
        put(wanted);
        this.weight = plus(this.weight, B);
        return wanted === 'ltr' || wanted === 'rtl' ? el => directionOf(el) === wanted : never;
      }
      case 'state': {
        this.space();
        const wanted = this.ident() ?? this.fail();
        this.space();
        this.close();
        put(escapeIdent(wanted));
        this.weight = plus(this.weight, B);
        return el => !!states.get(el)?.has(wanted);
      }
      case 'active-view-transition-type': {
        const words: string[] = [];
        do { this.space(); words.push(escapeIdent(this.ident() ?? this.fail())); this.space(); } while (this.take(','));
        this.close();
        put(words.join(', '));
        this.weight = plus(this.weight, B);
        return never;
      }
      case 'heading': {
        const levels = this.argument().split(',').map(w => (/^\s*[+-]?\d+\s*$/.test(w) ? Number(w) : this.fail()));
        put(levels.join(', '));
        this.weight = plus(this.weight, B);
        return el => { const level = headingLevel(el); return level > 0 && levels.includes(level); };
      }
      case 'host': case 'host-context': {
        this.space();
        const p = this.nested(this.argument(), this.inHas, true);
        p.space();
        const test = p.compound();
        p.space();
        if (p.at < p.css.length || p.pseudos.length) this.fail();
        put(p.out);
        this.weight = plus(this.weight, plus(B, p.weight));
        if (!sheet) return never;
        this.hostish = true;
        // The host is an ordinary element of the tree it stands in
        const own: Test = el => tree !== null && el === tree.host && inTree(null, () => {
          if (name === 'host') return test(el);
          for (let e: MemoraElement | null = el; e; e = parentOf(e) ?? ((e.parentNode as any)?.host as MemoraElement | undefined) ?? null) if (test(e)) return true;
          return false;
        });
        this.onHost = own;
        return own;
      }
      default: return this.fail();
    }
  }
  private range(): string { const star = this.take('*') ? '*' : ''; return star + (this.ident(!!star) ?? (star ? '' : this.fail())); }
}
const anyOf = (hosts: OnHost[]): OnHost => host => { let out: boolean | null = false; for (const h of hosts) { const v = h(host); if (v) return true; if (v === null) out = null; } return out; };

function comparison(operator: string, value: string): (v: string) => boolean {
  switch (operator) {
    case '=': return v => v === value;
    case '~=': return SPACE.test(value) ? () => false : v => hasWord(v, value);
    case '|=': return v => v === value || v.startsWith(`${value}-`);
    case '^=': return v => value !== '' && v.startsWith(value);
    case '$=': return v => value !== '' && v.endsWith(value);
    default: return v => value !== '' && v.includes(value);
  }
}

function splitList(text: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0, quote = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (quote) { if (ch === quote) quote = ''; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && !depth) { out.push(text.slice(from, i)); from = i + 1; }
  }
  out.push(text.slice(from));
  return out;
}
