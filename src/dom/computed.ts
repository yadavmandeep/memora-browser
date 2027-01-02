import { MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, domVersion, getAttr, styleSheetVersion } from './node.js';
import { appliedSheets, mediaEpochOf, type Applied, type LoadedImport } from './style.js';
import { assignedSlot, flatParent, treeRoot } from './flat-tree.js';
import { fastSelector, inTree, styleSelectors, type StyleSelector } from './fast-selector.js';
import { declarationOf, formatNumber, isRule, parseBlock, parseDeclarations, parseRules, parseValues, quote, type RuleNode, type Token } from './css-syntax.js';
import { WIDE, matchAll, writeTokens } from './css-grammar.js';
import { FONT_STRETCH, SHORTHANDS, canonicalName, longhandNames, parseDeclaration, propertyOf, topParts, topWords, type Setting } from './css-properties.js';
import { amountOf, isMath, kindOfUnit, parseMath, resolveMath, toCanonical, writeMath, writeUnit } from './css-math.js';
import { readColor, writeColor, type Color } from './css-color.js';
import { UA_STYLES, presentationHints } from './ua-styles.js';
import { transformMatrix } from './css-transform.js';
import { viewportOf } from './layout.js';

// Computed styles: the whole cascade, for what a page asks getComputedStyle(). What the engine itself needs to know
// (what is hidden) comes from style.ts, which is much cheaper; nothing here runs until a page asks.

export interface Declared extends Setting { important: boolean }

// ---- Rules of a stylesheet
interface FlatRule {
  selectors: StyleSelector[];
  // Longhands the rule sets, read when it first matches
  settings(): { normal: Setting[]; important: Setting[] };
  media: string[];
  layer: string[];
}
interface Flat { rules: FlatRule[]; layers: Array<{ path: string[]; media: string[] }>; properties: Array<{ node: RuleNode; media: string[] }> }

export function readSettings(items: Array<{ name: string; value: string; important: boolean }>): { normal: Setting[]; important: Setting[] } {
  const out = { normal: [] as Setting[], important: [] as Setting[] };
  for (const d of items) {
    const name = canonicalName(d.name);
    const settings = name && parseDeclaration(name, d.value);
    if (settings) out[d.important ? 'important' : 'normal'].push(...settings);
  }
  return out;
}

let anonymous = 0;
interface Around { media: string[]; layer: string[]; outer: StyleSelector[] | null; namespaces?: Map<string, string> }
const TOP: Around = { media: [], layer: [], outer: null };
function flatten(node: RuleNode, around: Around, out: Flat): void {
  const { media, layer, outer, namespaces } = around;
  const inside = (next: Around) => {
    // Inside of a style rule a group may hold declarations of its own
    if (outer) block(parseBlock(node.body!), outer, next, out); else for (const n of parseRules(node.body!, false)) flatten(n, next, out);
  };
  switch (node.at) {
    case '': {
      if (node.body === null) return;
      const selectors = styleSelectors(node.prelude, { outer, nested: !!outer, namespaces });
      if (!selectors) return;
      if (node.body.includes('{')) { block(parseBlock(node.body), selectors, { ...around, outer: selectors }, out); return; }
      const { body } = node;
      let read: ReturnType<typeof readSettings> | undefined;
      out.rules.push({ selectors, media, layer, settings: () => (read ??= readSettings(parseBlock(body).filter(i => !isRule(i)) as any)) });
      return;
    }
    case 'media': if (node.body !== null) inside({ ...around, media: [...media, node.prelude] }); return;
    case 'supports': if (node.body !== null && supportsCondition(node.prelude)) inside(around); return;
    case 'layer': {
      if (node.body === null) { for (const name of node.prelude.split(',')) out.layers.push({ path: [...layer, ...name.trim().split('.')], media }); return; }
      const path = [...layer, ...(node.prelude ? node.prelude.split('.') : [`(${++anonymous})`])];
      out.layers.push({ path, media });
      inside({ ...around, layer: path });
      return;
    }
    case 'property': if (node.body !== null) out.properties.push({ node, media });
    // @container and @starting-style depend on what Orbis does not know, @scope is not evaluated; the rest matches no element
  }
}
// Declarations between nested rules keep their place among them
function block(items: ReturnType<typeof parseBlock>, selectors: StyleSelector[], around: Around, out: Flat): void {
  let run: any[] = [];
  const flush = () => {
    if (!run.length) return;
    const own = run;
    run = [];
    let read: ReturnType<typeof readSettings> | undefined;
    out.rules.push({ selectors, media: around.media, layer: around.layer, settings: () => (read ??= readSettings(own)) });
  };
  for (const item of items) if (isRule(item)) { flush(); flatten(item, around, out); } else run.push(item);
  flush();
}

const flats = new WeakMap<RuleNode, Flat>();
function flatOf(node: RuleNode, around: Around): Flat {
  // Nodes stay the same objects while their sheet is edited: only what is new is read
  const plain = around === TOP;
  let flat = plain ? flats.get(node) : undefined;
  if (!flat) {
    flat = { rules: [], layers: [], properties: [] };
    flatten(node, around, flat);
    if (plain) flats.set(node, flat);
  }
  return flat;
}
const nodes = new Map<string, RuleNode[]>();
let nodeChars = 0;
function nodesOf(css: string): RuleNode[] {
  let list = nodes.get(css);
  if (!list) {
    if ((nodeChars += css.length) > 10_000_000) { nodes.clear(); nodeChars = css.length; }
    nodes.set(css, (list = parseRules(css)));
  }
  return list;
}

// ---- CSS.supports() and @supports
export function supportsDeclaration(name: string, value: string): boolean {
  const own = canonicalName(name.startsWith('--') ? name : name.toLowerCase());
  return !!own && !/!/.test(value) && parseDeclaration(own, value) !== null;
}
export function supportsCondition(text: string): boolean {
  const tokens = parseValues(text);
  return !!tokens && condition(tokens.filter(t => t.t !== 'ws'), text) === true;
}
// null: not a condition
function condition(tokens: Token[], text: string): boolean | null {
  if (!tokens.length) return null;
  const word = (t?: Token) => (t?.t === 'ident' ? t.v.toLowerCase() : '');
  if (word(tokens[0]) === 'not') { if (tokens.length !== 2) return null; const v = feature(tokens[1]); return v === null ? null : !v; }
  let result = feature(tokens[0]);
  if (result === null) return null;
  const joiner = word(tokens[1]);
  if (tokens.length % 2 === 0 || (tokens.length > 1 && joiner !== 'and' && joiner !== 'or')) return null;
  for (let i = 1; i < tokens.length; i += 2) {
    if (word(tokens[i]) !== joiner) return null;
    const v = feature(tokens[i + 1]);
    if (v === null) return null;
    result = joiner === 'and' ? result && v : result || v;
  }
  return result;
}
// States of media Orbis does not play
const UNKNOWABLE = /:(playing|seeking|buffering|stalled|muted|volume-locked)(?![\w-])/i;
function feature(t: Token): boolean | null {
  if (t.t === 'fn') {
    if (t.v === 'selector') return !UNKNOWABLE.test(writeSource(t.args!)) && !!styleSelectors(writeSource(t.args!), {}) && !hasForgiven(writeSource(t.args!));
    if (t.v === 'font-tech') return /^(color-colrv[01]|color-svg|variations|features-opentype|palettes|incremental)$/.test(writeSource(t.args!).trim());
    if (t.v === 'font-format') return /^(woff2?|truetype|opentype|collection)$/.test(writeSource(t.args!).trim());
    return false;
  }
  if (t.t !== 'block' || t.v !== '(') return null;
  const args = t.args!.filter(a => a.t !== 'ws');
  const d = declarationOf(writeSource(t.args!));
  if (args[0]?.t === 'ident' && args[1]?.t === 'delim' && args[1].v === ':' && d) return supportsDeclaration(d.name, d.value);
  return condition(args, '') ?? false;
}
const hasForgiven = (selector: string): boolean => {
  // What :is() leaves out counts as not supported
  const m = /:(?:is|where)\(/i.exec(selector);
  if (!m) return false;
  let depth = 0, from = m.index + m[0].length;
  for (let i = from; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '(') depth++;
    else if ((ch === ',' && !depth) || (ch === ')' && depth-- === 0)) { const part = selector.slice(from, i).trim(); if (!fastSelector(part) || hasForgiven(part)) return true; from = i + 1; if (ch === ')') return hasForgiven(selector.slice(i + 1)); }
  }
  return false;
};
// Tokens back as source text
const writeSource = (tokens: Token[]): string => writeTokens(tokens, t => (t.t === 'hash' ? `#${t.v}` : t.t === 'delim' && t.v === ':' ? ':' : t.t === 'num' && t.signed && t.n! >= 0 ? `+${t.n}` : null));

// ---- Cascade
interface Entry { selector: StyleSelector; rule: FlatRule; path: string[]; order: number; base?: string }
type Keyed = Map<string, Entry[]>;
interface Registered { syntax: string; inherits: boolean; initial: string | null }
const UNLAYERED = 1e6, INLINE = 2e6;

// The rules of one stylesheet, found by what their selectors end in
class Part {
  public readonly elements: Keyed = new Map();
  public readonly pseudos = new Map<string, Keyed>();
  public readonly host: Entry[] = [];
  public readonly slotted: Entry[] = [];
  public readonly parts: Entry[] = [];
  public readonly properties = new Map<string, Registered>();
  // Layers in the order they are first named
  public readonly layers: string[][] = [];
  private order = 0;
  constructor(public readonly sheet: Applied, matchMedia: (q: string) => boolean, public readonly doc: MemoraDocument | null = null, public readonly media = 0) {
    const known = new Map<string, boolean>();
    const applies = (q: string) => { let v = known.get(q); if (v === undefined) known.set(q, (v = !q.trim() || matchMedia(q))); return v; };
    const declare = (path: string[]) => { this.layers.push(path); };
    const add = (list: RuleNode[], imports: LoadedImport[], base: string | undefined, layer: string[], depth: number) => {
      const wanted = list.filter(n => n.at === 'import' && n.body === null);
      const named = list.some(n => n.at === 'namespace') ? namespacesOf(list) : undefined;
      let k = 0;
      // Imports that failed to load are missing from the list
      const exact = wanted.length === imports.length;
      if (!exact && depth < 10) for (const i of imports) if (applies(i.media)) add(nodesOf(i.sheet.css), i.sheet.imports, undefined, layer, depth + 1);
      for (const node of list) {
        if (node.at === 'import' && node.body === null) {
          const loaded = exact ? imports[k++] : undefined;
          const about = readImport(node.prelude);
          if (about?.layer !== undefined) declare([...layer, ...(about.layer ? about.layer.split('.') : [])]);
          if (!loaded || depth >= 10 || !about || !applies(loaded.media) || (about.supports !== undefined && !supportsCondition(`(${about.supports})`) && !supportsCondition(about.supports))) continue;
          const path = about.layer === undefined ? layer : [...layer, ...(about.layer ? about.layer.split('.') : [`(${++anonymous})`])];
          if (about.layer === '') declare(path);
          let url: string | undefined;
          try { url = new URL(about.url, base).href; } catch { /* unknown */ }
          add(nodesOf(loaded.sheet.css), loaded.sheet.imports, url, path, depth + 1);
          continue;
        }
        const flat = flatOf(node, named ? { ...TOP, namespaces: named } : TOP);
        for (const l of flat.layers) if (l.media.every(applies)) declare([...layer, ...l.path]);
        for (const rule of flat.rules) if (rule.media.every(applies)) { this.order++; const path = layer.length ? [...layer, ...rule.layer] : rule.layer; for (const selector of rule.selectors) this.put({ selector, rule, path, order: this.order, base }); }
        for (const p of flat.properties) if (p.media.every(applies)) { const r = registration(p.node); if (r) this.properties.set(p.node.prelude, r); }
      }
    };
    const s = sheet;
    if (applies(s.media)) add(s.nodes ?? nodesOf(s.css), s.imports, s.base, [], 0);
  }
  private put(entry: Entry): void {
    const { selector } = entry;
    const [first, second] = selector.pseudos;
    if (first?.name === 'slotted') this.slotted.push(entry);
    else if (first?.name === 'part') this.parts.push(entry);
    else {
      if (selector.host) this.host.push(entry);
      let map = this.elements;
      if (first) { const name = pseudoKey([first, second]); const own = this.pseudos.get(name); if (own) map = own; else this.pseudos.set(name, (map = new Map())); }
      for (const key of selector.keys) { const list = map.get(key); if (list) list.push(entry); else map.set(key, [entry]); }
    }
  }
}
interface LayerNode { kids: Map<string, LayerNode>; rank: number }
// The stylesheets of a document or shadow tree. A change to one leaves the others as they are
class Index {
  private readonly ranks = new Map<string, number>();
  constructor(public readonly parts: Part[]) {
    const layers: LayerNode = { kids: new Map(), rank: UNLAYERED };
    for (const p of parts) for (const path of p.layers) { let at = layers; for (const name of path) { let kid = at.kids.get(name); if (!kid) at.kids.set(name, (kid = { kids: new Map(), rank: 0 })); at = kid; } }
    let rank = 0;
    const number = (node: LayerNode, path: string) => { for (const [name, kid] of node.kids) { number(kid, `${path}.${name}`); this.ranks.set(`${path}.${name}`, rank++); } };
    number(layers, '');
  }
  public rank(path: string[]): number { return path.length ? this.ranks.get(`.${path.join('.')}`) ?? UNLAYERED : UNLAYERED; }
  public property(name: string): Registered | undefined { let out: Registered | undefined; for (const p of this.parts) out = p.properties.get(name) ?? out; return out; }
}
const built = new WeakMap<RuleNode[], Part>();
function partOf(sheet: Applied, doc: MemoraDocument | null, media: number, matchMedia: (q: string) => boolean): Part {
  const key = sheet.nodes ?? nodesOf(sheet.css);
  let part = built.get(key);
  if (!part || part.doc !== doc || part.media !== media || part.sheet.media !== sheet.media || (part.sheet.imports !== sheet.imports && part.sheet.imports.length + sheet.imports.length > 0) || part.sheet.base !== sheet.base) built.set(key, (part = new Part({ ...sheet, nodes: key }, matchMedia, doc, media)));
  return part;
}
const pseudoKey = (list: Array<{ name: string; args: string[] } | undefined>): string => list.filter(p => !!p).map(p => (p.args.length ? `${p.name}(${p.args.join(' ')})` : p.name)).join('::');

export function namespacesOf(list: RuleNode[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of list) {
    if (n.at !== 'namespace' || n.body !== null) continue;
    const words = parseValues(n.prelude)?.filter(t => t.t !== 'ws') ?? [];
    const last = words[words.length - 1];
    if (last && (last.t === 'str' || last.t === 'url') && words.length <= 2) out.set(words.length === 2 ? words[0].v : '', last.v);
  }
  return out;
}
// @import "url" layer(name) supports(...) media
export function readImport(prelude: string): { url: string; layer?: string; supports?: string; media: string } | null {
  const words = parseValues(prelude);
  const first = words?.[0];
  if (!words || (first?.t !== 'str' && first?.t !== 'url')) return null;
  const rest = words.slice(1);
  const out: { url: string; layer?: string; supports?: string; media: string } = { url: first.v, media: '' };
  const next = () => { while (rest[0]?.t === 'ws') rest.shift(); return rest[0]; };
  let t = next();
  if (t?.t === 'ident' && t.v.toLowerCase() === 'layer') { out.layer = ''; rest.shift(); }
  else if (t?.t === 'fn' && t.v === 'layer' && /^\s*[\w-]+(\.[\w-]+)*\s*$/.test(writeSource(t.args!))) { out.layer = writeSource(t.args!).trim(); rest.shift(); }
  t = next();
  if (t?.t === 'fn' && t.v === 'supports') { out.supports = writeSource(t.args!).trim(); rest.shift(); }
  next();
  out.media = writeSource(rest).trim();
  return out;
}

function registration(node: RuleNode): Registered | null {
  if (!node.prelude.startsWith('--')) return null;
  const d = new Map(parseBlock(node.body!).flatMap(i => (isRule(i) ? [] : [[i.name, i.value] as const])));
  const syntax = parseValues(d.get('syntax') ?? '')?.[0], inherits = d.get('inherits');
  if (syntax?.t !== 'str' || (inherits !== 'true' && inherits !== 'false')) return null;
  const initial = d.get('initial-value') ?? null;
  if (syntax.v.trim() !== '*' && initial === null) return null;
  return { syntax: syntax.v.trim(), inherits: inherits === 'true', initial };
}
// CSS.registerProperty()
const registered = new WeakMap<MemoraNode, Map<string, Registered>>();
export function registerProperty(doc: MemoraDocument, d: { name?: any; syntax?: any; inherits?: any; initialValue?: any }): void {
  const say = (text: string, kind: string) => { throw new DOMException(`Failed to execute 'registerProperty' on 'CSS': ${text}`, kind); };
  if (d === null || typeof d !== 'object' || d.name === undefined || d.inherits === undefined) throw new TypeError("Failed to execute 'registerProperty' on 'CSS': Failed to read the 'name' property from 'PropertyDefinition': Required member is undefined.");
  const name = String(d.name), syntax = d.syntax === undefined ? '*' : String(d.syntax).trim();
  if (!name.startsWith('--') || name.length < 3) say('Custom property names must start with \'--\'.', 'SyntaxError');
  let own = registered.get(doc);
  if (!own) registered.set(doc, (own = new Map()));
  if (own.has(name)) say('The name provided has already been registered.', 'InvalidModificationError');
  const initial = d.initialValue === undefined ? null : String(d.initialValue).trim();
  if (syntax !== '*' && initial === null) say('An initial value must be provided if the syntax is not \'*\'', 'SyntaxError');
  if (initial !== null && syntax !== '*' && typed(syntax, initial) === null) say('The initial value provided does not parse for the given syntax.', 'SyntaxError');
  own.set(name, { syntax, inherits: !!d.inherits, initial });
}
const TYPE_NAMES: Record<string, string> = { '<transform-function>': '<transform>', '<transform-list>': '<transform>+' };
function typed(syntax: string, value: string): string | null {
  const tokens = parseValues(value)?.filter(t => t.t !== 'ws');
  if (!tokens?.length) return null;
  try { return matchAll(syntax.replace(/<[\w-]+>/g, m => TYPE_NAMES[m] ?? m), tokens); } catch { return null; }
}

interface Scope { version: number; media: number; index: Index | null }
const scopes = new WeakMap<MemoraNode, Scope>();
function indexOf(root: MemoraNode): Index | null {
  const version = styleSheetVersion();
  let scope = scopes.get(root);
  if (scope?.version === version) return scope.index;
  const doc = (root instanceof MemoraDocument ? root : root.ownerDocument) as MemoraDocument | null;
  const media = doc ? mediaEpochOf(doc) : 0;
  const sheets = appliedSheets(root);
  const matches = doc?._matchMedia ?? ((q: string) => /^\s*(all|screen|only screen)\s*$/i.test(q));
  const parts = sheets.map(s => partOf(s, doc, media, matches));
  const old = scope?.index;
  scope = { version, media, index: !parts.length ? null : old && old.parts.length === parts.length && parts.every((p, i) => p === old.parts[i]) ? old : new Index(parts) };
  scopes.set(root, scope);
  return scope.index;
}
let ua: Index | undefined;
const uaIndex = () => (ua ??= new Index([new Part({ css: UA_STYLES, media: '', imports: [] }, () => true)]));

interface Winner extends Setting { origin: number; layer: number; context: number; base?: string }
interface Matched { settings: Setting[]; level: number; context: number; layer: number; specificity: number; order: number; base?: string }

const readInline = (css: string) => readSettings(parseDeclarations(css));
const inline = new Map<string, ReturnType<typeof readSettings>>();
function textSettings(css: string): ReturnType<typeof readSettings> {
  let known = inline.get(css);
  if (!known) { if (inline.size > 5000) inline.clear(); inline.set(css, (known = readInline(css))); }
  return known;
}

// A page often hides everything until its scripts or fonts are ready. As in style.ts, its content counts as visible
const veils = (el: MemoraElement, s: Setting) => (el.localName === 'body' || el.localName === 'html') && ((s.name === 'display' && s.value === 'none') || (s.name === 'visibility' && s.value === 'hidden'));

function matchRules(el: MemoraElement, pseudo: string): Matched[] {
  const out: Matched[] = [];
  const push = (e: Entry, author: boolean, context: number, index: Index, at: number) => {
    const layer = index.rank(e.path), order = at * 1e7 + e.order;
    const { normal, important } = e.rule.settings();
    const { specificity } = e.selector;
    if (normal.length) out.push({ settings: normal, level: author ? 2 : 0, context, layer, specificity, order, base: e.base });
    if (important.length) out.push({ settings: important, level: author ? 3 : 4, context: -context, layer: -layer, specificity, order, base: e.base });
  };
  const id = getAttr(el, 'id'), cls = getAttr(el, 'class');
  const classes = cls ? new Set(cls.split(/[ \t\r\n\f]+/).filter(Boolean)) : [];
  const from = (index: Index | null, root: MemoraNode | null, author: boolean, context: number) => {
    if (index) inTree(root, () => index.parts.forEach((part, at) => {
      const map = pseudo ? part.pseudos.get(pseudo) : part.elements;
      if (!map) return;
      const look = (list: Entry[] | undefined) => { if (list) for (const e of list) if (e.selector.test(el)) push(e, author, context, index, at); };
      if (id) look(map.get(`#${id}`));
      for (const c of classes) look(map.get(`.${c}`));
      look(map.get(el.localName));
      look(map.get(''));
      if (quirks(el)) { if (id && id !== id.toLowerCase()) look(map.get(`#${id.toLowerCase()}`)); if (cls && cls !== cls.toLowerCase()) for (const c of new Set(cls.toLowerCase().split(/[ \t\r\n\f]+/))) if (c && !cls.split(/[ \t\r\n\f]+/).includes(c)) look(map.get(`.${c}`)); }
    }));
  };
  from(uaIndex(), null, false, 0);
  if (!pseudo) {
    const hints = presentationHints(el);
    if (hints) out.push({ settings: textSettings(hints).normal, level: 1, context: 0, layer: 0, specificity: 0, order: 0 });
  }
  const root = treeRoot(el);
  from(indexOf(root), root, true, 1);
  const matches = (e: Entry, at: MemoraElement, r: MemoraNode) => inTree(r, () => e.selector.test(at));
  const rest = (e: Entry) => pseudoKey(e.selector.pseudos.slice(1)) === pseudo;
  if (el._shadow) {
    const index = indexOf(el._shadow);
    index?.parts.forEach((part, at) => { for (const e of part.host) if (pseudoKey(e.selector.pseudos) === pseudo && matches(e, el, el._shadow!)) push(e, true, 0, index, at); });
  }
  // Rules of the shadow trees whose slots show the element
  let depth = 0;
  for (let slot = assignedSlot(el); slot; slot = assignedSlot(slot)) {
    const r = treeRoot(slot);
    const index = indexOf(r);
    depth--;
    const context = depth, shown = slot;
    index?.parts.forEach((part, at) => { for (const e of part.slotted) if (rest(e) && e.selector.pseudos[0].inner!(el) && matches(e, shown, r)) push(e, true, context, index, at); });
  }
  // ::part() rules of the trees around
  let names = (getAttr(el, 'part') ?? '').split(/\s+/).filter(Boolean);
  let context = 1;
  for (let r: MemoraNode = root; names.length && r instanceof MemoraShadowRoot;) {
    const { host }: { host: MemoraElement } = r;
    const outer = treeRoot(host);
    const index = indexOf(outer);
    context++;
    const own = names, level = context;
    index?.parts.forEach((part, at) => { for (const e of part.parts) if (rest(e) && e.selector.pseudos[0].args.every(a => own.includes(a)) && matches(e, host, outer)) push(e, true, level, index, at); });
    // Also the host's own sheet, for parts of hosts inside of it
    const exported = (getAttr(host, 'exportparts') ?? '').split(',').map(p => p.split(':').map(x => x.trim()));
    names = exported.flatMap(([a, b = a]) => (a && names.includes(a) ? [b] : []));
    r = outer;
  }
  if (!pseudo) {
    const css = getAttr(el, 'style');
    if (css) {
      const { normal, important } = textSettings(css);
      if (normal.length) out.push({ settings: normal, level: 2, context: 1, layer: INLINE, specificity: 0, order: 0 });
      if (important.length) out.push({ settings: important, level: 3, context: -1, layer: INLINE, specificity: 0, order: 0 });
    }
  }
  return out.sort((a, b) => a.level - b.level || a.context - b.context || a.layer - b.layer || a.specificity - b.specificity || a.order - b.order);
}
const quirks = (el: MemoraElement) => !!(el.ownerDocument as MemoraDocument | null)?._quirks;

// ---- Logical properties, by writing mode and direction
const EDGES: Record<string, [string, string, string, string]> = {
  // block-start, block-end, inline-start, inline-end
  'horizontal-tb': ['top', 'bottom', 'left', 'right'], 'vertical-rl': ['right', 'left', 'top', 'bottom'], 'vertical-lr': ['left', 'right', 'top', 'bottom'], 'sideways-rl': ['right', 'left', 'top', 'bottom'], 'sideways-lr': ['left', 'right', 'bottom', 'top'],
};
const LOGICAL = /(?:^|-)(?:block|inline)(?:-|$)|^border-(?:start|end)-/;
const mapped = new Map<string, string>();
function physical(name: string, mode: string, direction: string): string {
  if (!LOGICAL.test(name)) return name;
  const key = `${mode} ${direction} ${name}`;
  let own = mapped.get(key);
  if (own === undefined) {
    const [bs, be, s, e] = EDGES[mode] ?? EDGES['horizontal-tb'];
    const [is, ie] = direction === 'rtl' ? [e, s] : [s, e];
    const across = mode === 'horizontal-tb';
    const edge = (axis: string, end: string) => (axis === 'block' ? (end === 'start' ? bs : be) : end === 'start' ? is : ie);
    const corner = /^border-(start|end)-(start|end)-radius$/.exec(name);
    if (corner) { const two = [edge('block', corner[1]), edge('inline', corner[2])]; own = `border-${two.find(x => x === 'top' || x === 'bottom')}-${two.find(x => x === 'left' || x === 'right')}-radius`; }
    else {
      own = name.replace(/^inset-(block|inline)-(start|end)$/, (_m, a, b) => edge(a, b)).replace(/-(block|inline)-(start|end)/, (_m, a, b) => `-${edge(a, b)}`)
        .replace(/(^|-)(block|inline)-size$/, (_m, p, a) => p + ((a === 'inline') === across ? 'width' : 'height')).replace(/^(overflow|overscroll-behavior)-(block|inline)$/, (_m, p, a) => `${p}-${(a === 'inline') === across ? 'x' : 'y'}`);
      if (!propertyOf(own)) own = name;
    }
    mapped.set(key, own);
  }
  return own;
}

// ---- Values
const SIZES: Record<string, number> = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48 };
const WIDTHS: Record<string, string> = { thin: '1px', medium: '3px', thick: '5px' };
// Orbis runs no transitions and animations and fires none of their events: a page that sees a duration here would wait for
// an end that never comes
const NOT_RUN = new Set(['transition-duration', 'transition-delay', 'animation-duration', 'animation-delay', 'animation-name']);
const POSITIVE = /^(width|height|min-|max-|padding-|border-.*(width|radius)|outline-width|column-|row-gap|flex-|font-size|perspective$|line-height|tab-size|r$|rx$|ry$|stroke-width|opacity|shape-margin|border-spacing)/;
const REPLACED = /^(img|video|canvas|iframe|object|embed|audio|input|select|textarea|button|svg|meter|progress)$/;
const FLEX = /^(inline-)?(flex|grid)$/;

export class ElementStyle {
  private winners?: Map<string, Winner[]>;
  private readonly memo = new Map<string, string>();
  private readonly busy = new Set<string>();
  private readonly doc: MemoraDocument;
  constructor(public readonly el: MemoraElement, public readonly pseudo: string, private readonly parent: ElementStyle | null) { this.doc = el.ownerDocument as MemoraDocument; }

  private get declared(): Map<string, Winner[]> {
    if (this.winners) return this.winners;
    const matched = matchRules(this.el, this.pseudo);
    const out = new Map<string, Winner[]>();
    this.winners = out;
    const put = (name: string, s: Setting, m: Matched) => {
      const w: Winner = { ...s, origin: m.level, layer: m.layer, context: m.context, base: m.base };
      const list = out.get(name);
      if (list) list.push(w); else out.set(name, [w]);
    };
    const flow = (s: Setting) => s.name === 'direction' || s.name === 'writing-mode';
    for (const m of matched) for (const s of m.settings) if (flow(s)) put(s.name, s, m);
    const mode = this.get('writing-mode'), direction = this.get('direction');
    for (const m of matched) for (const s of m.settings) if (!flow(s) && !(m.level === 2 && veils(this.el, s) && m.layer !== INLINE)) put(s.name[0] === '-' ? s.name : physical(s.name, mode, direction), s, m);
    return out;
  }

  // Names of custom properties set here or above
  public customNames(out = new Set<string>()): Set<string> {
    this.parent?.customNames(out);
    if (!this.parent) for (const map of [registered.get(this.doc), ...(indexOf(this.doc)?.parts.map(p => p.properties) ?? [])]) if (map) for (const [name, r] of map) if (r.initial !== null) out.add(name);
    for (const name of this.declared.keys()) if (name.startsWith('--')) out.add(name);
    return out;
  }

  // The value that won, before inheritance: undefined when there is none
  private specified(name: string): { value: string; base?: string } | undefined {
    const list = this.declared.get(name);
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const w = list[i];
      let { value } = w;
      if (w.raw) {
        const text = this.substitute(w.raw.text);
        if (text === null) return { value: 'unset' };
        if (name.startsWith('--')) value = WIDE.has(text.trim().toLowerCase()) ? text.trim().toLowerCase() : text.trim();
        else { const settings = parseDeclaration(w.raw.from, text); const own = settings?.find(s => s.name === w.name); if (!own || (own.raw && !own.value)) return { value: 'unset' }; value = own.value; }
      }
      // To what holds without the styles of the page, or without this layer
      if (value === 'revert') { const author = w.origin === 2 || w.origin === 3; let k = i; while (k > 0 && (author ? list[k - 1].origin >= 1 : true)) k--; i = k; if (!author) return undefined; continue; }
      if (value === 'revert-layer') { let k = i; while (k > 0 && list[k - 1].layer === w.layer && list[k - 1].context === w.context && list[k - 1].origin === w.origin) k--; i = k; continue; }
      return { value, base: w.base };
    }
    return undefined;
  }

  // Computed value
  public get(name: string): string {
    let value = this.memo.get(name);
    if (value !== undefined) return value;
    if (name.startsWith('--')) return this.custom(name) ?? '';
    const p = propertyOf(name)!;
    const own = this.specified(name);
    let text = own?.value;
    if (text === undefined || text === 'unset') text = p.inherited ? 'inherit' : 'initial';
    if (text === 'inherit') value = this.parent ? this.parent.get(name) : this.compute(name, p.initial);
    else value = this.compute(name, text === 'initial' ? p.initial : text, own?.base);
    this.memo.set(name, value);
    return value;
  }

  // null: no value (which is not the same as an empty one)
  public custom(name: string): string | null {
    const known = this.memo.get(name);
    if (known !== undefined) return known === '\0' ? null : known;
    if (this.busy.has(name)) { this.busy.add('\0'); return null; }
    const reg = registered.get(this.doc)?.get(name) ?? indexOf(this.doc)?.property(name);
    this.busy.add(name);
    let value: string | null | undefined;
    const own = this.specified(name)?.value;
    this.busy.delete(name);
    const initial = () => reg?.initial ?? null;
    if (own === undefined || own === 'unset') value = !reg || reg.inherits ? (this.parent ? this.parent.custom(name) : initial()) : initial();
    else if (own === 'inherit') value = this.parent ? this.parent.custom(name) : initial();
    else if (own === 'initial') value = initial();
    else value = own;
    if (reg && reg.syntax !== '*' && value !== null) {
      const ok = typed(reg.syntax, value);
      value = ok !== null ? this.convert(ok, true, false) : reg.inherits && this.parent ? this.parent.custom(name) : initial() === null ? null : this.convert(typed(reg.syntax, initial()!) ?? initial()!, true, false);
    }
    this.memo.set(name, value ?? '\0');
    return value;
  }

  // var() and env() replaced; null: the value cannot be used
  private substitute(text: string, depth = 0): string | null {
    const call = /(^|[^\w-])(var|env|attr)\(/i;
    let out = '', rest = text;
    for (;;) {
      const m = call.exec(maskStrings(rest));
      if (!m) return out + rest;
      const start = m.index + m[1].length;
      let i = m.index + m[0].length, level = 0, comma = -1;
      const masked = maskStrings(rest);
      for (; i < rest.length; i++) { const ch = masked[i]; if (ch === '(' || ch === '[' || ch === '{') level++; else if (ch === ')' || ch === ']' || ch === '}') { if (!level--) break; } else if (ch === ',' && !level && comma < 0) comma = i; }
      const name = rest.slice(m.index + m[0].length, comma < 0 ? i : comma).trim();
      const fallback = comma < 0 ? null : rest.slice(comma + 1, i);
      const kind = m[2].toLowerCase();
      let value: string | null = kind === 'var' ? this.custom(name) : kind === 'attr' ? this.attribute(name, fallback !== null) : /^safe-area-inset-/.test(name) ? '0px' : null;
      if (value === null) value = fallback === null || depth > 50 ? null : this.substitute(fallback, depth + 1);
      if (value === null) return null;
      out += rest.slice(0, start) + (/[\w%-]$/.test(rest.slice(0, start)) ? '/**/' : '') + value.trim();
      rest = rest.slice(i + 1);
      if (/^[\w%(-]/.test(rest)) out += '/**/';
      // Values that double with every step
      if (out.length > 200_000) return null;
    }
  }

  // attr(name), attr(name px), attr(name type(<color>))
  private attribute(text: string, fallback: boolean): string | null {
    const m = /^(?:[\w-]*\|\s*)?([\w-]+|\S+?)(?:\s+(type\(([^]*)\)|[\w-]+|%))?$/.exec(text);
    const value = m && getAttr(this.el, m[1].toLowerCase());
    const [, , kind, syntax] = m ?? [];
    if (value === null) return !fallback && (!kind || kind === 'raw-string' || kind === 'string') ? '""' : null;
    if (!kind || kind === 'raw-string' || kind === 'string') return quote(value);
    if (syntax !== undefined) return syntax.trim() === '*' ? value : typed(syntax.trim(), value);
    return /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(value) ? value.trim() + (kind === 'number' ? '' : kind) : null;
  }

  private px(name: string): number { return parseFloat(this.get(name)) || 0; }
  public get fontSize(): number { return this.px('font-size'); }
  private get rootStyle(): ElementStyle { const root = this.doc.documentElement; return !root || root === this.el && !this.pseudo ? this : styleOf(root)!; }
  private get dark(): boolean {
    const scheme = this.get('color-scheme');
    if (!/\bdark\b/.test(scheme)) return false;
    return !/\blight\b/.test(scheme) || !!this.doc._matchMedia?.('(prefers-color-scheme: dark)');
  }

  // A length in pixels. `font`: for font-size, where em is the size around it
  private length(n: number, unit: string, font: boolean): number | null {
    const size = () => (font ? this.parent?.fontSize ?? 16 : this.fontSize);
    const root = () => (font && this.el === this.doc.documentElement ? 16 : this.rootStyle.fontSize);
    const height = (style: ElementStyle | null) => { const h = style?.get('line-height') ?? 'normal'; return h === 'normal' ? (style?.fontSize ?? 16) * 1.15 : /px$/.test(h) ? parseFloat(h) : parseFloat(h) * style!.fontSize; };
    switch (unit) {
      case 'px': return n;
      case 'em': case 'ic': return n * size();
      case 'rem': case 'ric': return n * root();
      case 'ex': case 'ch': return n * size() * 0.5;
      case 'rex': case 'rch': return n * root() * 0.5;
      case 'cap': return n * size() * 0.7;
      case 'rcap': return n * root() * 0.7;
      case 'lh': return n * height(font ? this.parent : this);
      case 'rlh': return n * height(this.rootStyle);
    }
    const m = /^(?:[sld]?v|cq)(w|h|i|b|min|max)$/.exec(unit);
    if (!m) return null;
    const { width, height: h } = viewportOf(this.doc);
    const across = m[1] === 'w' || m[1] === 'i', down = m[1] === 'h' || m[1] === 'b';
    return (n * (across ? width : down ? h : m[1] === 'min' ? Math.min(width, h) : Math.max(width, h))) / 100;
  }

  // The value with absolute units, numbers and colours
  private convert(text: string, colors: boolean, font: boolean, base?: string, name = ''): string {
    if (/^-?\d+(\.\d+)?(px|%)?$/.test(text)) return text;
    if (!colors && /^[a-z-]+$/i.test(text)) return text;
    const tokens = parseValues(text);
    if (!tokens) return text;
    const hook = (t: Token): string | null => {
      switch (t.t) {
        case 'dim': {
          const kind = kindOfUnit(t.unit!);
          if (kind === 'length') { const [n, u] = toCanonical(t.n!, t.unit!); const v = this.length(n, u, font); return v === null ? null : `${formatNumber(v)}px`; }
          const [n, u] = toCanonical(t.n!, t.unit!);
          return kind ? writeUnit(n, u) : null;
        }
        case 'url': return base === undefined && !this.doc.URL ? null : `url("${this.resolveUrl(t.v, base).replace(/["\\]/g, '\\$&')}")`;
        case 'hash': return colors ? this.color(t) : null;
        case 'ident': return colors ? this.color(t) : null;
        case 'fn': {
          if (isMath(t)) {
            const m = parseMath(t);
            if (!m) return null;
            const done = resolveMath(m, (n, u) => { if (u === '' || u === '%') return null; const [a, b] = toCanonical(n, u); if (kindOfUnit(b) !== 'length') return [a, b]; const v = this.length(a, b, font); return v === null ? null : [v, 'px']; });
            const one = amountOf(done);
            if (!one) return writeMath(done);
            let [n] = one;
            if (Number.isNaN(n)) n = 0;
            if (!Number.isFinite(n)) n = Math.sign(n) * 33554400;
            if (n < 0 && POSITIVE.test(name)) n = 0;
            return writeUnit(/^(z-index|order|font-weight|column-count|orphans|widows)$/.test(name) ? Math.round(n) : n, one[1]);
          }
          return colors ? this.color(t) : null;
        }
      }
      return null;
    };
    return writeTokens(tokens, hook);
  }
  private resolveUrl(url: string, base?: string): string {
    if (!url || url[0] === '#' || /^data:/i.test(url)) return url;
    try { return new URL(url, base ?? (this.doc as any).baseURI ?? this.doc.URL).href; } catch { return url; }
  }
  private color(t: Token): string | null {
    const color = readColor(t, { current: () => this.current(), dark: this.dark });
    return color ? writeColor(color) : null;
  }
  // The `color` of the element; while that is worked out, the one around it
  private current(): Color {
    const style = this.memo.has('color') || !this.coloring ? this : this.parent;
    const tokens = parseValues(style?.get('color') ?? 'rgb(0, 0, 0)');
    return readColor(tokens![0]) as Color;
  }
  private coloring = false;

  private compute(name: string, text: string, base?: string): string {
    const p = propertyOf(name)!;
    switch (name) {
      case 'color': {
        this.coloring = true;
        try { return this.convert(text, true, false); } finally { this.coloring = false; }
      }
      case 'font-size': {
        const around = this.parent?.fontSize ?? 16;
        if (SIZES[text]) return `${SIZES[text]}px`;
        if (text === 'larger' || text === 'smaller') return `${formatNumber(text === 'larger' ? around * 1.2 : around / 1.2)}px`;
        const v = this.convert(text, false, true, undefined, name);
        const m = /^(-?[\d.e+-]+)%$/.exec(v);
        if (m) return `${formatNumber((parseFloat(m[1]) * around) / 100)}px`;
        // A sum with a percentage
        const t = parseValues(v)?.[0];
        if (t && isMath(t)) { const sum = amountOf(resolveMath(parseMath(t)!, (n, u) => (u === '%' ? [(n * around) / 100, 'px'] : null))); if (sum) return `${formatNumber(Math.max(0, sum[0]))}px`; }
        return /px$/.test(v) ? v : `${around}px`;
      }
      case 'font-weight': {
        if (text === 'normal') return '400';
        if (text === 'bold') return '700';
        if (text !== 'bolder' && text !== 'lighter') return this.convert(text, false, false, undefined, name);
        const w = Number(this.parent?.get('font-weight') ?? 400);
        return String(text === 'bolder' ? (w < 350 ? 400 : w < 550 ? 700 : w < 900 ? 900 : w) : w < 100 ? w : w < 550 ? 100 : w < 750 ? 400 : 700);
      }
      case 'font-stretch': return Object.keys(FONT_STRETCH).find(k => FONT_STRETCH[k] === text) ?? text;
      case 'line-height': {
        const v = this.convert(text, false, false, undefined, name);
        return /%$/.test(v) ? `${formatNumber((parseFloat(v) * this.fontSize) / 100)}px` : v;
      }
      case 'opacity': case 'fill-opacity': case 'stroke-opacity': case 'stop-opacity': case 'flood-opacity': case 'shape-image-threshold': {
        const v = this.convert(text, false, false);
        const n = parseFloat(v) / (v.endsWith('%') ? 100 : 1);
        return Number.isNaN(n) ? v : formatNumber(Math.min(1, Math.max(0, n)));
      }
      case 'word-spacing': return text === 'normal' ? '0px' : this.convert(text, false, false);
      case 'letter-spacing': { const v = this.convert(text, false, false); return v === '0px' ? 'normal' : v; }
      case 'text-align': {
        if (text !== 'match-parent' && text !== '-webkit-match-parent') return text;
        const v = this.parent?.get('text-align') ?? 'start';
        return v === 'start' || v === 'end' ? ((this.parent?.get('direction') ?? 'ltr') === 'ltr') === (v === 'start') ? 'left' : 'right' : v;
      }
      case 'display': return this.outer(text);
      case 'float': return /^(absolute|fixed)$/.test(this.get('position')) ? 'none' : text;
      case 'overflow-x': case 'overflow-y': {
        const other = this.specified(name === 'overflow-x' ? 'overflow-y' : 'overflow-x')?.value ?? 'visible';
        const scrolls = (v: string) => /^(hidden|scroll|auto)$/.test(v);
        return scrolls(other) ? (text === 'visible' ? 'auto' : text === 'clip' ? 'hidden' : text) : text;
      }
      case 'transform-origin': case 'perspective-origin': case 'object-position': return this.convert(topWords(text).map((w, i) => (w === 'center' ? '50%' : w === (i ? 'top' : 'left') ? '0%' : w === (i ? 'bottom' : 'right') ? '100%' : w)).join(' '), false, false);
      case 'background-position-x': case 'background-position-y': case 'mask-position-x': case 'mask-position-y': return this.convert(topParts(text).map(side).join(', '), false, false);
      case 'content': if (text === 'normal' && /^(before|after)$/.test(this.pseudo)) return 'none'; break;
      case 'box-shadow': case 'text-shadow': return text === 'none' ? text : topParts(this.convert(text, true, false)).map(s => shadow(s, name === 'box-shadow' ? 4 : 3)).join(', ');
      case 'zoom': return text === 'normal' || text === 'reset' ? '1' : text.endsWith('%') ? formatNumber(parseFloat(text) / 100) : text;
      case 'border-spacing': { const w = topWords(this.convert(text, false, false)); return `${w[0]} ${w[1] ?? w[0]}`; }
      case 'align-self': case 'justify-self': return text === 'auto' && this.pseudo === '' && /^(absolute|fixed)$/.test(this.get('position')) ? 'auto' : text;
      case 'tab-size': return this.convert(text, false, false);
      case 'text-indent': case 'vertical-align': return this.convert(text, false, false);
    }
    if (NOT_RUN.has(name)) return p.initial;
    if (WIDTHS[text] && /-width$/.test(name)) return WIDTHS[text];
    return this.convert(text, p.colors, false, base, name);
  }

  // Boxes that stand on their own are blocks
  private outer(text: string): string {
    const root = this.el === this.doc.documentElement && !this.pseudo;
    if (text === 'none' || text === 'contents') return root && text === 'contents' ? 'block' : text;
    const around = this.parent?.boxParent();
    if (!root && !/^(absolute|fixed)$/.test(this.get('position')) && !/^(left|right|inline-start|inline-end)$/.test(this.specified('float')?.value ?? 'none') && !(around && FLEX.test(around.get('display')))) return text;
    if (/^inline-(block|table|flex|grid)$/.test(text)) return text === 'inline-block' ? 'block' : text.slice(7);
    return text === 'inline' || (/^(table-|ruby)/.test(text)) ? 'block' : text === '-webkit-inline-box' ? '-webkit-box' : text;
  }
  // The element whose box holds this one's children
  private boxParent(): ElementStyle | null { return this.get('display') === 'contents' ? this.parent?.boxParent() ?? null : this; }

  // Value getComputedStyle() reports, which for some properties is the used one
  public resolved(name: string): string {
    const value = this.get(name);
    switch (name) {
      case 'line-height': return /^[\d.]+$/.test(value) ? `${formatNumber(Number(value) * this.fontSize)}px` : value;
      case 'border-top-width': case 'border-right-width': case 'border-bottom-width': case 'border-left-width': case 'outline-width': case 'column-rule-width': {
        const style = this.get(name.replace('width', 'style'));
        if (style === 'none' || style === 'hidden') return '0px';
        const n = parseFloat(value);
        return /px$/.test(value) ? `${n > 0 && n < 1 ? 1 : Math.floor(n)}px` : value;
      }
      case 'transform': return transformMatrix(value, this.resolved('width'), this.resolved('height')) ?? value;
      case 'min-width': case 'min-height': return value === 'auto' && !(this.shown && this.parent && FLEX.test(this.parent.get('display'))) ? '0px' : value;
      case 'outline-color': return value === 'auto' ? this.get('color') : value;
      case 'top': case 'right': case 'bottom': case 'left': return this.inset(name, value);
      case 'width': case 'height': {
        if (value !== 'auto' && !value.includes('%')) return value;
        const n = this.shown ? this.size(name) : null;
        return n === null ? value : `${formatNumber(n)}px`;
      }
      case 'margin-left': case 'margin-right': if (value === 'auto' && this.shown) { const n = this.autoMargin(name); return n === null ? value : `${formatNumber(n)}px`; } // falls through
      case 'margin-top': case 'margin-bottom': case 'padding-top': case 'padding-right': case 'padding-bottom': case 'padding-left': {
        if (!value.includes('%') || !this.shown) return value;
        const n = this.amount(name);
        return n === null ? value : `${formatNumber(n)}px`;
      }
    }
    return value;
  }

  // ---- Sizes that follow from the declarations alone, without the content: null for all others
  // A length or percentage in pixels; `of`: what the percentage is of, by default the width of the containing block
  private amount(name: string, of: () => number | null = () => this.container()?.width() ?? null): number | null {
    const value = this.get(name);
    if (/^-?[\d.]+(e-?\d+)?px$/.test(value)) return parseFloat(value);
    if (!value.includes('%')) return null;
    const whole = of();
    if (whole === null) return null;
    if (/^-?[\d.]+%$/.test(value)) return (parseFloat(value) * whole) / 100;
    const t = parseValues(value)?.[0], m = t && isMath(t) ? parseMath(t) : null;
    return m ? amountOf(resolveMath(m, (n, u) => (u === '%' ? [(n * whole) / 100, 'px'] : null)))?.[0] ?? null : null;
  }
  // The box percentages refer to
  private container(): { width(): number | null; height(): number | null } | null {
    const position = this.get('position');
    const view = viewportOf(this.doc);
    const screen = { width: () => view.width, height: () => view.height };
    if (position !== 'absolute' && position !== 'fixed') {
      const p = this.parent?.boxParent();
      return !p ? screen : { width: () => p.size('width', true), height: () => p.size('height', true) };
    }
    for (let p = this.parent; p; p = p.parent) {
      const box = p;
      if ((position === 'absolute' && p.get('position') !== 'static') || p.get('transform') !== 'none') {
        const padded = (side: 'width' | 'height', a: string, b: string) => { const n = box.size(side, true), x = box.amount(`padding-${a}`), y = box.amount(`padding-${b}`); return n === null || x === null || y === null ? null : n + x + y; };
        return { width: () => padded('width', 'left', 'right'), height: () => padded('height', 'top', 'bottom') };
      }
    }
    return screen;
  }
  private edges(side: 'width' | 'height'): number | null {
    const [a, b] = side === 'width' ? ['left', 'right'] : ['top', 'bottom'];
    const x = this.amount(`padding-${a}`), y = this.amount(`padding-${b}`);
    return x === null || y === null ? null : x + y + parseFloat(this.resolved(`border-${a}-width`)) + parseFloat(this.resolved(`border-${b}-width`));
  }
  // A block that fills the width it is given
  private get fills(): boolean {
    return /^(block|flow-root|flex|grid|list-item)$/.test(this.get('display')) && this.get('float') === 'none' && !/^(absolute|fixed)$/.test(this.get('position'))
      && !REPLACED.test(this.pseudo ? '' : this.el.localName) && this.get('writing-mode') === 'horizontal-tb' && !(this.parent && !/^(block|flow-root|list-item|inline-block)$/.test(this.parent.boxParent()?.get('display') ?? 'block'));
  }
  private size(side: 'width' | 'height', content = false): number | null {
    const key = `\0${side}`;
    let own = this.sizes.get(key);
    if (own === undefined) this.sizes.set(key, (own = this.measure(side)));
    if (own === null) return null;
    // What `width` says includes the edges with border-box
    if (!content || this.get('box-sizing') !== 'border-box') return own;
    const edges = this.edges(side);
    return edges === null ? null : Math.max(0, own - edges);
  }
  private readonly sizes = new Map<string, number | null>();
  private measure(side: 'width' | 'height'): number | null {
    if (/^(inline|contents|none|table.*|inline-table)$/.test(this.get('display')) && !REPLACED.test(this.el.localName)) return null;
    const of = () => this.container()?.[side]() ?? null;
    let n = this.amount(side, of);
    if (n === null && side === 'width' && this.get(side) === 'auto' && this.fills) {
      const room = of(), edges = this.edges(side);
      const margin = (name: string) => (this.get(name) === 'auto' ? 0 : this.amount(name));
      const a = margin('margin-left'), b = margin('margin-right');
      if (room === null || edges === null || a === null || b === null) return null;
      n = Math.max(0, room - a - b - (this.get('box-sizing') === 'border-box' ? 0 : edges));
    }
    if (n === null) return null;
    for (const [name, pick] of [[`max-${side}`, Math.min], [`min-${side}`, Math.max]] as const) {
      const limit = this.get(name);
      if (limit === 'none' || limit === 'auto' || limit === '0px') continue;
      const v = this.amount(name, of);
      if (v === null) return null;
      n = pick(n, v);
    }
    return n;
  }
  private autoMargin(name: string): number | null {
    if (!this.fills) return null;
    const width = this.size('width', true), edges = this.edges('width'), room = this.container()?.width() ?? null;
    if (width === null || edges === null || room === null) return null;
    const other = name === 'margin-left' ? 'margin-right' : 'margin-left', both = this.get(other) === 'auto';
    const rest = Math.max(0, room - width - edges - (both ? 0 : this.amount(other) ?? 0));
    return both ? rest / 2 : rest;
  }

  private inset(name: string, value: string): string {
    const position = this.get('position');
    if (position === 'static') return value;
    if (value.includes('%') && this.shown) { const n = this.amount(name, () => this.container()?.[name === 'left' || name === 'right' ? 'width' : 'height']() ?? null); return n === null ? value : `${formatNumber(n)}px`; }
    if (position === 'relative' && value === 'auto' && this.shown) {
      const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[name]!;
      const other = this.get(opposite).includes('%') ? this.inset(opposite, this.get(opposite)) : this.get(opposite);
      if (other === 'auto') return '0px';
      if (/^-?[\d.]+px$/.test(other)) return `${formatNumber(-parseFloat(other))}px`;
    }
    return value;
  }
  // Whether it has a box
  private get shown(): boolean { for (let s: ElementStyle | null = this; s; s = s.parent) if (s.get('display') === 'none') return false; return this.get('display') !== 'contents'; }

  public text(name: string): string {
    if (name.startsWith('--')) return this.custom(name) ?? '';
    const shorthand = SHORTHANDS.get(name);
    if (!shorthand) return this.resolved(physical(name, this.get('writing-mode'), this.get('direction')));
    if (name === 'all') return '';
    return shorthand.write(shorthand.longhands.map(n => this.text(n)), true);
  }
}
const side = (text: string): string => {
  const w = topWords(text);
  const at: Record<string, string> = { left: '0%', top: '0%', center: '50%', right: '100%', bottom: '100%' };
  if (w.length === 1) return at[w[0]] ?? w[0];
  return at[w[0]] === '0%' ? w[1] : /%$/.test(w[1]) && !w[1].includes('(') ? `${100 - parseFloat(w[1])}%` : `calc(100% - ${w[1].replace(/^calc(?=\()/, '')})`;
};
// Colour first, then every length
function shadow(text: string, lengths: number): string {
  const w = topWords(text);
  const numbers = w.filter(x => /^-?[\d.]/.test(x)), inset = w.includes('inset'), color = w.find(x => !/^-?[\d.]/.test(x) && x !== 'inset');
  while (numbers.length < lengths) numbers.push('0px');
  return `${color ?? 'rgb(0, 0, 0)'} ${numbers.join(' ')}${inset ? ' inset' : ''}`;
}
// The same length with strings and comments blanked out
const maskStrings = (text: string): string => (/["'\\]|\/\*/.test(text) ? text.replace(/"(?:[^"\\]|\\[^])*"|'(?:[^'\\]|\\[^])*'|\/\*[^]*?\*\/|\\[^]/g, m => ' '.repeat(m.length)) : text);

// ---- Styles of elements, until anything changes
let memoKey: unknown[] = [];
let styles = new WeakMap<MemoraElement, Map<string, ElementStyle>>();
function fresh(el: MemoraElement): void {
  const doc = el.ownerDocument as any;
  const { width, height } = viewportOf(doc);
  const key = [domVersion(), doc?.__memoraActive, doc?.__memoraHover, width, height, doc?.URL];
  if (key.every((k, i) => k === memoKey[i])) return;
  memoKey = key;
  styles = new WeakMap();
}

function styleOf(el: MemoraElement, pseudo = ''): ElementStyle | null {
  let own = styles.get(el);
  let style = own?.get(pseudo);
  if (style) return style;
  let parent: ElementStyle | null = null;
  if (pseudo) { const outer = pseudo.lastIndexOf('::'); parent = styleOf(el, outer > 0 ? pseudo.slice(0, outer) : ''); }
  else {
    const p = flatParent(el);
    // In no box tree: a child of a shadow host that no slot shows
    if (p === undefined) return null;
    if (p?.nodeType === 1) { parent = styleOf(p as MemoraElement); if (!parent) return null; }
  }
  style = new ElementStyle(el, pseudo, parent);
  own = styles.get(el);
  if (own) own.set(pseudo, style); else styles.set(el, new Map([[pseudo, style]]));
  return style;
}

// null: the element is not part of a page
export function computedStyleOf(el: MemoraElement, pseudo = ''): ElementStyle | null {
  if (!el.isConnected || !el.ownerDocument || !(el.ownerDocument as any).defaultView) return null;
  fresh(el);
  return styleOf(el, pseudo);
}

// The pseudo-element of getComputedStyle(el, '::before'), as the cascade calls it. '' for the element; null: unknown
export function pseudoName(text: string | null | undefined): string | null {
  if (text === null || text === undefined || !String(text).startsWith(':')) return '';
  const list = styleSelectors(String(text));
  if (list?.length !== 1 || !list[0].pseudos.length || list[0].text.replace(/^.*?(?=::)/, '') !== list[0].text) return null;
  const { pseudos } = list[0];
  if (/[\s\0]$/.test(String(text)) && !pseudos[pseudos.length - 1].args.length) return null;
  if (pseudos.some(p => p.args.some(a => a === '*' || a[0] === '.'))) return null;
  if (/^(slotted|part)$/.test(pseudos[0].name) || /:[a-z-]+$/.test(list[0].text.replace(/::[\w-]+(\([^)]*\))?/g, ''))) return null;
  return pseudoKey(pseudos);
}
export { longhandNames };
