import { compile } from 'css-select';
import { asked, MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, bumpStyleSheetVersion, domVersion, matchVersion, steadyVersion, getAttr, hasAttr, isElement, styleSheetVersion, textOf } from './node.js';
import { fastSelector, styleSelectors } from './fast-selector.js';
import { memoraAdapter } from './selector.js';
import { flatParent, treeRoot } from './flat-tree.js';
import type { RuleNode } from './css-syntax.js';
import { unescapeName } from './css-syntax.js';
import { isPopoverOpen } from './popover.js';

// What the page's stylesheets hide. Orbis does not render, so of all CSS only `display` and `visibility` are
// evaluated: with media queries, layers, specificity, !important, @import and shadow trees, for the page's
// current viewport and emulation. Everything else in a stylesheet is skipped.

type Property = 'display' | 'visibility';
interface Declaration { value: string; important: boolean }
interface Rule {
  selectors: string[];
  declarations: Partial<Record<Property, Declaration>>;
  // Media queries around the rule, outermost first
  media: string[];
  layer: string;
}
interface Import { url: string; media: string }
export interface ParsedSheet { rules: Rule[]; imports: Import[]; layers: string[] }

// ---- Parsing

const parsed = new Map<string, ParsedSheet>();
let parsedChars = 0;
const MAX_PARSED_CHARS = 20_000_000;

export function parseSheet(css: string): ParsedSheet {
  const known = parsed.get(css);
  if (known) return known;
  const sheet = new SheetParser(css).parse();
  if (parsedChars + css.length > MAX_PARSED_CHARS) { parsed.clear(); parsedChars = 0; }
  parsed.set(css, sheet);
  parsedChars += css.length;
  return sheet;
}

let anonymousLayer = 0;

class SheetParser {
  private pos = 0;
  private readonly out: ParsedSheet = { rules: [], imports: [], layers: [] };
  constructor(private readonly css: string) {}

  public parse(): ParsedSheet {
    this.block([], '', null);
    return this.out;
  }

  // Rules up to the closing brace. `outer`: selectors of the rule around it (CSS nesting)
  private block(media: string[], layer: string, outer: string[] | null): void {
    const { css } = this;
    while (this.pos < css.length) {
      const prelude = this.until();
      const end = css[this.pos++];
      if (end === undefined || end === '}') {
        if (outer && prelude) this.declare(outer, prelude, media, layer);
        return;
      }
      if (end === ';') {
        if (prelude.startsWith('@')) this.statement(prelude, media, layer);
        else if (outer) this.declare(outer, prelude, media, layer);
        continue;
      }
      if (prelude.startsWith('@')) this.atRule(prelude, media, layer, outer);
      else this.styleRule(prelude, media, layer, outer);
    }
  }

  // Text up to the next `{`, `}` or `;` outside strings, comments and brackets
  private until(): string {
    const { css } = this;
    let start = this.pos;
    let text = '';
    let depth = 0;
    for (;;) {
      const c = css.charCodeAt(this.pos);
      if (Number.isNaN(c)) break;
      if (c === 47 && css.charCodeAt(this.pos + 1) === 42) {
        text += css.slice(start, this.pos) + ' ';
        const close = css.indexOf('*/', this.pos + 2);
        this.pos = start = close < 0 ? css.length : close + 2;
        continue;
      }
      if (c === 92) { this.pos += 2; continue; }
      if (c === 34 || c === 39) { this.string(c); continue; }
      if (c === 40 || c === 91) depth++;
      else if (c === 41 || c === 93) depth = Math.max(0, depth - 1);
      else if (c === 123 || c === 125 || (c === 59 && !depth)) break;
      this.pos++;
    }
    return (text + css.slice(start, Math.min(this.pos, css.length))).replace(/<!--|-->/g, '').trim();
  }

  private string(quote: number): void {
    const { css } = this;
    for (this.pos++; this.pos < css.length; this.pos++) {
      const c = css.charCodeAt(this.pos);
      if (c === 92) this.pos++;
      else if (c === quote) { this.pos++; return; }
      // An unclosed string ends with its line
      else if (c === 10) return;
    }
  }

  private skipBlock(): void {
    for (let depth = 1; depth && this.pos < this.css.length;) {
      this.until();
      const end = this.css[this.pos++];
      if (end === '{') depth++;
      else if (end === '}') depth--;
    }
  }

  private statement(prelude: string, media: string[], layer: string): void {
    const imported = /^@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s)"';]+))\s*\)?\s*([\s\S]*)$/i.exec(prelude);
    if (imported) {
      const condition = imported[4].replace(/\blayer(\([^)]*\))?/i, '').replace(/\bsupports\((?:[^()]|\([^()]*\))*\)/i, '').trim();
      this.out.imports.push({ url: imported[1] ?? imported[2] ?? imported[3], media: condition });
      return;
    }
    const layers = /^@layer\s+([\s\S]+)$/i.exec(prelude);
    if (layers && !media.length) for (const name of layers[1].split(',')) this.out.layers.push(layerName(layer, name.trim()));
  }

  private atRule(prelude: string, media: string[], layer: string, outer: string[] | null): void {
    const [, name, rest] = /^@([\w-]+)\s*([\s\S]*)$/.exec(prelude) ?? [];
    switch (name?.toLowerCase()) {
      case 'media': return this.block([...media, rest], layer, outer);
      // Written for current browsers: the features asked about are supported, except in `not (...)`
      case 'supports': return /^\s*not\b/i.test(rest) ? this.skipBlock() : this.block(media, layer, outer);
      case 'layer': {
        const inner = layerName(layer, rest || `(anonymous ${++anonymousLayer})`);
        this.out.layers.push(inner);
        return this.block(media, inner, outer);
      }
      case 'scope': case 'starting-style': case 'container':
        // Depends on layout or on a scope Orbis does not evaluate
        return this.skipBlock();
      default: return this.skipBlock();
    }
  }

  private styleRule(prelude: string, media: string[], layer: string, outer: string[] | null): void {
    const { css } = this;
    // Most rules have neither property nor nested rules: look at the plain text of the block first
    const close = css.indexOf('}', this.pos);
    if (close >= 0) {
      const body = css.slice(this.pos, close);
      if (!body.includes('{') && !/display|visibility/i.test(body) && !body.includes('/*') && !body.includes('"') && !body.includes("'")) { this.pos = close + 1; return; }
    }
    let selectors = splitTopLevel(prelude);
    if (outer) selectors = selectors.flatMap(s => outer.map(o => (s.includes('&') ? s.replaceAll('&', o.includes(' ') ? `:is(${o})` : o) : `${o} ${s}`)));
    this.block(media, layer, selectors);
  }

  private declare(selectors: string[], text: string, media: string[], layer: string): void {
    const colon = text.indexOf(':');
    if (colon < 0) return;
    const name = text.slice(0, colon).trim().toLowerCase();
    if (name !== 'display' && name !== 'visibility') return;
    const declaration = parseValue(name, text.slice(colon + 1));
    if (!declaration) return;
    const { rules } = this.out;
    const last = rules[rules.length - 1];
    if (last && last.selectors === selectors && last.media === media) {
      const before = last.declarations[name];
      if (!before?.important || declaration.important) last.declarations[name] = declaration;
      return;
    }
    rules.push({ selectors, declarations: { [name]: declaration }, media, layer });
  }
}

const layerName = (outer: string, name: string) => (outer ? `${outer}.${name}` : name);

// The declaration, or null for a value browsers would ignore
function parseValue(name: Property, raw: string): Declaration | null {
  const important = /!\s*important\s*$/i.test(raw);
  let value = raw.replace(/!\s*important\s*$/i, '').trim().toLowerCase();
  // Custom properties are not evaluated: the fallback counts, else the element is taken as visible
  const variable = /^var\(\s*--[^,)]+(?:,\s*([\w-]+)\s*)?\)$/.exec(value);
  if (variable) value = variable[1] ?? (name === 'display' ? 'block' : 'visible');
  if (!/^[a-z][a-z-]*( [a-z-]+)*$/.test(value) && !/^-webkit-(inline-)?(box|flex)$/.test(value)) return null;
  if (name === 'visibility' && !/^(visible|hidden|collapse|inherit|initial|unset|revert|revert-layer)$/.test(value)) return null;
  if (value === 'initial') value = name === 'display' ? 'inline' : 'visible';
  if (value === 'unset') value = name === 'display' ? 'inline' : 'inherit';
  return { value, important };
}

export function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && !depth) { parts.push(text.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

// ---- Selectors

interface Selector {
  test: (el: MemoraElement) => boolean;
  // a * 2^20 + b * 2^10 + c
  specificity: number;
  // What the matching element itself must have, to find candidate rules by
  key: string;
  // The same where it may be one of several
  keys: string[];
  // Matches the shadow host instead of an element of the tree
  host: boolean;
}

// States nobody is in while the page is read: a rule needing one does not apply
const STATES = '(?:hover|active|focus(?:-within|-visible)?|target|visited|fullscreen|modal|autofill|-webkit-autofill|placeholder-shown|user-invalid|user-valid)';
const NOT_STATE = new RegExp(`:not\\(\\s*:${STATES}(?:\\s*,\\s*:${STATES})*\\s*\\)`, 'gi');
const NEEDS_STATE = new RegExp(`:${STATES}(?![\\w-])`, 'i');
const PSEUDO_ELEMENT = /::|:(?:before|after|first-line|first-letter)(?![\w-])/i;

const selectors = new Map<string, Selector | null>();
function compileSelector(source: string): Selector | null {
  let known = selectors.get(source);
  if (known === undefined) {
    if (selectors.size > 50_000) selectors.clear();
    try { known = buildSelector(source); } catch { known = null; }
    selectors.set(source, known);
  }
  return known;
}

function buildSelector(source: string): Selector | null {
  if (PSEUDO_ELEMENT.test(source)) return null;
  let css = source.replace(NOT_STATE, '');
  if (NEEDS_STATE.test(css)) return null;
  if (!css.trim() || /[>+~]\s*$/.test(css)) css += '*';
  let host = false;
  const shadowHost = /^:host(?:\(((?:[^()]|\([^()]*\))*)\))?/i.exec(css);
  if (shadowHost) {
    const rest = css.slice(shadowHost[0].length).trim();
    // Rules below the host apply to the whole shadow tree
    if (rest) css = rest.replace(/^>\s*/, '');
    else { host = true; css = shadowHost[1] || '*'; }
  } else if (/:host/i.test(css)) return null;
  const { specificity, key } = analyse(css);
  const simple = /^\.(-?[_a-zA-Z][\w-]*)$/.exec(css);
  let test: ((el: MemoraElement) => boolean) | undefined;
  // `.name` alone is found through its key already
  if (simple) return { test: () => true, specificity, key, keys: [key], host };
  return {
    specificity: specificity + (shadowHost ? 1024 : 0), key: host ? '' : key, host,
    keys: host ? [''] : key || !/:(?:is|where)\(/i.test(css) ? [key] : styleSelectors(css)?.[0]?.keys ?? [''],
    test: el => {
      if (!test) {
        try { test = fastSelector(css) ?? compile(css, { adapter: memoraAdapter }) as unknown as (el: MemoraElement) => boolean; } catch { test = () => false; }
      }
      return test(el);
    },
  };
}

const NAME = /(?:\\[0-9a-fA-F]{1,6}\s?|\\.|[\w-]|[^\x00-\x7f])+/y;
const unescape = (name: string) => name.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_m, hex, ch) => (hex ? String.fromCodePoint(parseInt(hex, 16) || 0xfffd) : ch));

// Specificity, and the most selective part of the last compound
function analyse(css: string): { specificity: number; key: string } {
  let a = 0, b = 0, c = 0;
  let id = '', cls = '', tag = '', attr = '';
  const name = (at: number) => { NAME.lastIndex = at; return NAME.exec(css)?.[0] ?? ''; };
  for (let i = 0; i < css.length;) {
    const ch = css[i];
    if (ch === '#') { const n = name(i + 1); a++; id = unescape(n); i += n.length + 1; }
    else if (ch === '.') { const n = name(i + 1); b++; cls = unescape(n); i += n.length + 1; }
    else if (ch === '[') { b++; attr = /^\[\s*([\w-]+)\s*[\]~|^$*=]/.exec(css.slice(i, i + 80))?.[1].toLowerCase() ?? attr; i = closing(css, i) + 1; }
    else if (ch === ':') {
      const n = name(i + 1).toLowerCase();
      i += n.length + 1;
      if (css[i] === '(') {
        const end = closing(css, i);
        if (n === 'not' || n === 'is' || n === 'has' || n === 'matches' || n === '-webkit-any' || n === '-moz-any') {
          const most = Math.max(0, ...splitTopLevel(css.slice(i + 1, end)).map(s => analyse(s).specificity));
          a += Math.floor(most / 1048576); b += Math.floor(most / 1024) % 1024; c += most % 1024;
        } else if (n !== 'where') b++;
        i = end + 1;
      } else b++;
    }
    else if (ch === '*') i++;
    else if (/[\s>+~]/.test(ch)) { id = cls = tag = attr = ''; i++; }
    else { const n = name(i); if (!n) throw new SyntaxError(css); c++; tag = n.toLowerCase(); i += n.length; }
  }
  return { specificity: Math.min(a, 1023) * 1048576 + Math.min(b, 1023) * 1024 + Math.min(c, 1023), key: id ? `#${id}` : cls ? `.${cls}` : attr ? `[${attr}` : tag };
}

function closing(css: string, open: number): number {
  let depth = 0;
  let quote = '';
  for (let i = open; i < css.length; i++) {
    const c = css[i];
    if (c === '\\') i++;
    else if (quote) { if (c === quote) quote = ''; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[') depth++;
    else if ((c === ')' || c === ']') && --depth === 0) return i;
  }
  return css.length;
}

// ---- Stylesheets of a document or shadow root

export interface LoadedImport { media: string; sheet: LoadedSheet }
export interface LoadedSheet { css: string; imports: LoadedImport[] }
// Downloaded stylesheets of <link> elements
const loaded = new WeakMap<MemoraElement, { href: string; sheet: LoadedSheet }>();
export function setLinkedSheet(link: MemoraElement, href: string, sheet: LoadedSheet): void {
  loaded.set(link, { href, sheet });
  bumpStyleSheetVersion();
}
// @import rules of <style> elements, by the element's text
const inlineImports = new WeakMap<MemoraElement, { css: string; imports: LoadedImport[] }>();
export function setInlineImports(style: MemoraElement, css: string, imports: LoadedImport[]): void {
  inlineImports.set(style, { css, imports });
  bumpStyleSheetVersion();
}

// What a CSSOM object (cssom.ts) makes of a stylesheet: its rules as text, and as parsed rules for computed styles
export interface SheetState {
  // Relative addresses in it, for sheets without an element
  base?: string;
  // The element's text the object was made from
  source: string;
  css(): string;
  nodes(): RuleNode[];
  disabled: boolean;
  // undefined: that of the element
  media?: string;
  // Imported sheets, as far as they are still there and with the changes made to them
  imports(loaded: LoadedImport[]): LoadedImport[];
}
const states = new WeakMap<object, SheetState>();
export function setSheetState(sheet: object, state: SheetState): void { states.set(sheet, state); }

const objects = new WeakMap<MemoraElement, object>();
const stateOf = (el: MemoraElement): SheetState | undefined => { const own = objects.get(el); return own && states.get(own); };
export const currentSheet = (el: MemoraElement): object | null => sheetOf(el, () => ({}) as never, false);
// element.sheet: null while the stylesheet is not loaded
export function sheetOf<T extends object>(el: MemoraElement, create: (el: MemoraElement, css: string, href: string | null, imports: LoadedImport[]) => T, fresh = true): T | null {
  const link = el.localName === 'link' ? loaded.get(el) : undefined;
  if (!el.isConnected || (el.localName !== 'style' && !link)) return null;
  if (el.localName === 'style' && !/^\s*(text\/css\s*)?$/i.test(getAttr(el, 'type') ?? '')) return null;
  const css = link ? link.sheet.css : textOf(el);
  if (stateOf(el)?.source !== css) if (!fresh) return null; else objects.set(el, create(el, css, link?.href ?? null, link ? link.sheet.imports : inlineImports.get(el)?.css === css ? inlineImports.get(el)!.imports : []));
  return objects.get(el) as T;
}

export const isStylesheetLink = (el: MemoraElement): boolean =>
  el.localName === 'link' && /(^|\s)stylesheet(\s|$)/i.test(getAttr(el, 'rel') ?? '') && !/(^|\s)alternate(\s|$)/i.test(getAttr(el, 'rel') ?? '') && !hasAttr(el, 'disabled');

// <style> and <link> elements of a tree, in order
export function sheetElements(root: MemoraNode): MemoraElement[] {
  const out: MemoraElement[] = [];
  const walk = (n: MemoraNode) => {
    for (const kid of n._kids) {
      if (!kid._hasSheet) continue;
      const el = kid as MemoraElement;
      if (el.localName === 'style' || el.localName === 'link') out.push(el);
      else walk(kid);
    }
  };
  if (root._hasSheet) walk(root);
  return out;
}

// `nodes`: the rules when a page may have changed them; `base`: the address of the file
export interface Applied { css: string; media: string; imports: LoadedImport[]; nodes?: RuleNode[]; base?: string }
export function appliedSheets(root: MemoraNode): Applied[] {
  const out: Applied[] = [];
  const put = (own: SheetState | undefined, source: string, media: string, imports: LoadedImport[], base?: string) => {
    if (own?.source !== source) own = undefined;
    const css = own ? own.css() : source;
    if (css) out.push({ css, media: own?.media ?? media, imports: own ? own.imports(imports) : imports, nodes: own?.nodes(), base });
  };
  for (const el of sheetElements(root)) {
    const media = getAttr(el, 'media') ?? '';
    const own = stateOf(el);
    if (own?.disabled) continue;
    if (el.localName === 'style') {
      const text = textOf(el);
      put(own, text, media, inlineImports.get(el)?.css === text ? inlineImports.get(el)!.imports : []);
    } else if (isStylesheetLink(el)) {
      const sheet = loaded.get(el);
      if (sheet) put(own, sheet.sheet.css, media, sheet.sheet.imports, sheet.href);
    }
  }
  const adopted: unknown = (root as any)._adopted;
  if (Array.isArray(adopted)) for (const s of adopted) { const own = states.get(s); if (own && !own.disabled) put(own, own.source, '', [], own.base); }
  return out;
}

// ---- Cascade

interface IndexedRule { selector: Selector; declarations: Rule['declarations']; layer: string; order: number }
const covers = (later: Rule['declarations'], earlier: Rule['declarations']) => (['display', 'visibility'] as const).every(name => !earlier[name] || (later[name] && (later[name].important || !earlier[name].important)));
// Rules by what the element must have: its id, class, name ('' for any), or an attribute
class RuleTable {
  public readonly byKey = new Map<string, IndexedRule[]>();
  public readonly byAttribute = new Map<string, IndexedRule[]>();
  public add(entry: IndexedRule): void {
    for (const k of entry.selector.keys) {
      const [map, key] = k[0] === '[' ? [this.byAttribute, k.slice(1)] : [this.byKey, k];
      const list = map.get(key);
      if (list) list.push(entry); else map.set(key, [entry]);
    }
  }
}
// Best declaration of each property so far, and why it won
interface Best { won: Declarations; rank: Partial<Record<Property, Rank>> }
// A selector that looks only at the element and what it is in: new nodes beside or inside do not change its answer
const ABOVE_ONLY = /^(?:not|is|where|matches|-webkit-any|root|link|any-link)$/i;
function looksUp(source: string): boolean {
  const bare = source.replace(/\\[^]|"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'/g, '').replace(/\[[^\]]*\]/g, '');
  return !/[+~]/.test(bare) && [...bare.matchAll(/:([\w-]+)/g)].every(m => ABOVE_ONLY.test(m[1]));
}
class RuleIndex {
  private readonly steady = new RuleTable();
  private readonly other = new RuleTable();
  // Answers of the steady rules for elements of the document
  private found = new WeakMap<MemoraElement, Best>();
  private foundAt = -1;
  private readonly hostRules: IndexedRule[] = [];
  private readonly layers = new Map<string, number>();
  private count = 0;

  constructor(public readonly sheets: Applied[], matchMedia: (query: string) => boolean) {
    const media = new Map<string, boolean>();
    const applies = (query: string) => {
      let v = media.get(query);
      if (v === undefined) media.set(query, (v = !query.trim() || matchMedia(query)));
      return v;
    };
    const latest = new Map<string, Map<Selector, IndexedRule>>();
    const add = (css: string, imports: LoadedImport[], depth: number) => {
      if (depth < 10) for (const i of imports) if (applies(i.media)) add(i.sheet.css, i.sheet.imports, depth + 1);
      const sheet = parseSheet(css);
      for (const name of sheet.layers) if (!this.layers.has(name)) this.layers.set(name, this.layers.size);
      for (const rule of sheet.rules) {
        if (!rule.media.every(applies)) continue;
        this.count++;
        for (const source of rule.selectors) {
          const selector = compileSelector(source);
          if (!selector) continue;
          const entry: IndexedRule = { selector, declarations: rule.declarations, layer: rule.layer, order: this.count };
          noteAttributes(source);
          if (selector.host) { this.hostRules.push(entry); continue; }
          // Large sites ship the same rules over and over: one that a later copy overrides decides nothing
          const same = latest.get(rule.layer)?.get(selector);
          if (same && covers(entry.declarations, same.declarations)) Object.assign(same, entry);
          else {
            let of = latest.get(rule.layer);
            if (!of) latest.set(rule.layer, (of = new Map()));
            of.set(selector, entry);
            (looksUp(source) ? this.steady : this.other).add(entry);
          }
        }
      }
    };
    for (const s of sheets) if (applies(s.media)) add(s.css, s.imports, 0);
  }

  public get empty(): boolean { return !this.count; }

  // Best declaration of each property for an element
  public match(el: MemoraElement): Declarations {
    if (this.foundAt !== steadyVersion()) { this.foundAt = steadyVersion(); this.found = new WeakMap(); }
    let best = this.found.get(el);
    if (!best) {
      best = this.best(el, this.steady, { won: {}, rank: {} });
      // One that is not in the document yet gets other ancestors without a trace
      if (el.isConnected) this.found.set(el, best);
    }
    return this.best(el, this.other, { won: { ...best.won }, rank: { ...best.rank } }).won;
  }
  public matchHost(el: MemoraElement): Declarations { return this.best(el, null, { won: {}, rank: {} }).won; }
  private best(el: MemoraElement, table: RuleTable | null, out: Best): Best {
    const { won, rank } = out;
    const consider = (rules: IndexedRule[] | undefined) => {
      if (!rules) return;
      for (const r of rules) {
        let hit: boolean | undefined;
        for (const name of ['display', 'visibility'] as const) {
          const d = r.declarations[name];
          if (!d) continue;
          // Later layers win over earlier ones and rules outside layers over all; the reverse for !important
          const layer = r.layer ? this.layers.get(r.layer) ?? 0 : Infinity;
          const important = d.important ? 1 : 0;
          const level = important ? -layer : layer;
          const best = rank[name];
          if (best && ((important - best.important) || (level === best.level ? 0 : level - best.level) || (r.selector.specificity - best.specificity) || (r.order - best.order)) < 0) continue;
          if (!(hit ??= r.selector.test(el))) break;
          rank[name] = { important, level, specificity: r.selector.specificity, order: r.order };
          won[name] = d;
        }
      }
    };
    if (!table) { consider(this.hostRules); return out; }
    const { byKey, byAttribute } = table;
    const id = getAttr(el, 'id');
    if (id) consider(byKey.get(`#${id}`));
    const cls = getAttr(el, 'class');
    if (cls) for (const c of cls.split(/\s+/)) if (c) consider(byKey.get(`.${c}`));
    if (byAttribute.size && el._attrs) for (const name of el._attrs.keys()) consider(byAttribute.get(name) ?? byAttribute.get(name.toLowerCase()));
    consider(byKey.get(el.localName));
    consider(byKey.get(''));
    return out;
  }
}

interface Rank { important: number; level: number; specificity: number; order: number }

interface Scope { version: number; index: RuleIndex | null; media: number | undefined }
const scopes = new WeakMap<MemoraNode, Scope>();

function scopeOf(root: MemoraNode): Scope {
  let scope = scopes.get(root);
  const version = styleSheetVersion();
  if (!scope || scope.version !== version) {
    const sheets = appliedSheets(root);
    const old = scope?.index;
    let index: RuleIndex | null = null;
    if (sheets.length) {
      // The version also moves for other documents of the process: keep the index when nothing changed here
      const same = old && old.sheets.length === sheets.length && sheets.every((s, i) => s.css === old.sheets[i].css && s.media === old.sheets[i].media && s.imports === old.sheets[i].imports);
      const doc = root instanceof MemoraDocument ? root : root.ownerDocument;
      const media = mediaEpoch.get(doc!);
      index = same && media === scope!.media ? old : new RuleIndex(sheets, doc?._matchMedia ?? (q => /^\s*(all|screen|only screen)\s*$/i.test(q)));
      scope = { version, index, media };
    } else scope = { version, index: null, media: undefined };
    scopes.set(root, scope);
  }
  return scope;
}

// Viewport or media emulation changed
const mediaEpoch = new WeakMap<MemoraNode, number>();
export function mediaChanged(doc: MemoraDocument): void {
  mediaEpoch.set(doc, (mediaEpoch.get(doc) ?? 0) + 1);
  bumpStyleSheetVersion();
}

export const mediaEpochOf = (doc: MemoraDocument): number => mediaEpoch.get(doc) ?? 0;

type Declarations = Partial<Record<Property, Declaration>>;
const NONE: Declarations = {};
// What was found for each element, until any document changes
let memoVersion = -1, matchedVersion = -1, matchedSheets = -1;
// Remembers what a selector asks of attributes. Where it cannot be told, every write counts
const ASKS = /(\[(?:"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|[^\]"'])*\])|([.#])((?:\\[\da-f]{1,6}\s?|\\[^]|[^\s.#:[\]()>+~,*|\\"'])+)|\\[^]|"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'/gi;
function noteAttributes(selector: string): void {
  if (asked.all) return;
  for (const [, source, sign, name] of selector.matchAll(ASKS)) {
    if (sign) asked.classes.add((sign === '#' ? sign : '') + unescapeName(name).toLowerCase());
    if (!source) continue;
    const key = /^\[\s*(?:[\w*-]*\|)?([\w-]+)\s*[\]~|^$*=]/.exec(source)?.[1].toLowerCase();
    const test = key ? fastSelector(source) : null;
    if (!test) { asked.all = true; return; }
    let of = asked.tests.get(key!);
    if (!of) asked.tests.set(key!, (of = new Map()));
    of.set(source, test);
    if (of.size > 500) asked.all = true;
  }
}
let matched = new WeakMap<MemoraElement, Declarations>();
let visibilities = new WeakMap<MemoraElement, string>();
function checkMemo(): void {
  if (memoVersion === domVersion()) return;
  memoVersion = domVersion();
  visibilities = new WeakMap();
  const version = matchVersion(), sheets = styleSheetVersion();
  if (version !== matchedVersion || sheets !== matchedSheets) { matchedVersion = version; matchedSheets = sheets; matched = new WeakMap(); }
}
function sheetDeclarations(el: MemoraElement): Declarations {
  if (!styleSheetVersion()) return NONE;
  checkMemo();
  let found = matched.get(el);
  if (!found) {
    const { index } = scopeOf(treeRoot(el));
    const shadow = el._shadow && scopeOf(el._shadow).index;
    // A page often hides everything until its scripts or fonts are ready. Nobody is meant to see an empty page
    found = !index || index.empty || el.localName === 'html' || el.localName === 'body' ? NONE : index.match(el);
    if (shadow && !shadow.empty) found = { ...shadow.matchHost(el), ...found };
    matched.set(el, found);
  }
  return found;
}

// Inline style, stylesheets and !important combined; undefined when nothing is declared
function declared(el: MemoraElement, name: Property): string | undefined {
  const css = getAttr(el, 'style');
  let inline: Declaration | null = null;
  if (css && css.toLowerCase().includes(name)) {
    for (const part of css.split(';')) {
      const colon = part.indexOf(':');
      if (colon < 0 || part.slice(0, colon).trim().toLowerCase() !== name) continue;
      const d = parseValue(name, part.slice(colon + 1));
      if (d && (!inline?.important || d.important)) inline = d;
    }
  }
  const sheet = sheetDeclarations(el)[name];
  const value = inline && (inline.important || !sheet?.important) ? inline.value : sheet?.value;
  return value === 'revert' || value === 'revert-layer' ? undefined : value;
}

// `display` from the page's CSS; undefined: the element's default applies. [hidden] is itself such a default
export function declaredDisplay(el: MemoraElement): string | undefined {
  const value = declared(el, 'display');
  if (value === 'inherit') {
    const parent = flatParent(el);
    return (parent && isElement(parent) && declaredDisplay(parent)) || 'inline';
  }
  if (value !== undefined) return value;
  // A closed popover is not shown, nor a closed dialog
  const popover = hasAttr(el, 'popover');
  if (popover && isPopoverOpen(el)) return hasAttr(el, 'hidden') ? 'none' : undefined;
  return hasAttr(el, 'hidden') || ((popover || el.localName === 'dialog') && !(el.localName === 'dialog' && hasAttr(el, 'open'))) ? 'none' : undefined;
}

export function visibilityOf(el: MemoraElement): string {
  checkMemo();
  let value = visibilities.get(el);
  if (value === undefined) {
    const own = declared(el, 'visibility');
    const parent = own && own !== 'inherit' ? null : flatParent(el);
    value = parent && parent.nodeType === 1 ? visibilityOf(parent) : own && own !== 'inherit' ? own : 'visible';
    visibilities.set(el, value);
  }
  return value;
}

export const isDisplayNone = (el: MemoraElement): boolean => declaredDisplay(el) === 'none';


