import { kitOf } from './document-extras.js';
import { MemoraDocument, MemoraElement, REALM, bumpStyleSheetVersion, getAttr, hasAttr, make, setAttr } from './node.js';
import { currentSheet, setSheetState, sheetElements, type LoadedImport, type SheetState } from './style.js';
import { styleSelectors, type StyleSelector } from './fast-selector.js';
import { escapeIdent, formatNumber, isRule, parseBlock, parseDeclarations, parseRules, parseValues, quote, splitTokens, stripComments, trimTokens, type BlockItem, type DeclarationText, type RuleNode, type Token } from './css-syntax.js';
import { WIDE, matchAll, writeTokens } from './css-grammar.js';
import { SHORTHANDS, canonicalName, longhandNames, parseDeclaration, shorthandsOf, styleNames, type Setting } from './css-properties.js';
import { computedStyleOf, namespacesOf, pseudoName, readImport, registerProperty, supportsCondition, supportsDeclaration, type Declared, type ElementStyle } from './computed.js';

// The CSS object model of pages: CSSStyleDeclaration (element.style, rule.style, getComputedStyle()), stylesheets, rules
// and media lists. Rules stay plain parsed text (css-syntax.ts); an object is made when a page asks for it, and a change
// to it becomes text again, which is what the cascade reads.

// Missing indexes are looked up here, at the end of the prototype chain: list[0] without a property for every entry
function indexed(Class: Function): void {
  const { item } = Class.prototype;
  const at = (list: any, i: number) => { const v = item.call(list, i); return v === null || v === '' ? undefined : v; };
  Object.setPrototypeOf(Class.prototype, new Proxy(Object.create(Object.getPrototypeOf(Class.prototype)), {
    get(target, key, receiver) { return typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) ? at(receiver, Number(key)) : Reflect.get(target, key, receiver); },
    // The receiver is not known here: Array.prototype methods ask only for indexes below the length
    has: (target, key) => (typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)) || Reflect.has(target, key),
    ownKeys: () => [],
  }));
}
function* each(list: { length: number; item(i: number): any }): IterableIterator<any> { for (let i = 0; i < list.length; i++) yield list.item(i); }
const say = (Class: string, how: string, text: string, kind: string) => new DOMException(`Failed to ${how} on '${Class}': ${text}`, kind);

// ---- Declarations
const FONT_FACE: Record<string, string> = {
  'font-family': '<string> | <custom-ident>+', src: '*', 'font-style': 'auto | normal | italic | oblique <angle>{0,2}', 'font-weight': 'auto | [ normal | bold | <font-number> ]{1,2}', 'font-stretch': 'auto | [ normal | ultra-condensed | extra-condensed | condensed | semi-condensed | semi-expanded | expanded | extra-expanded | ultra-expanded | <percentage+> ]{1,2}',
  'unicode-range': '*', 'font-variant': '*', 'font-feature-settings': 'normal | [ <string> [ <integer> | on | off ]? ]#', 'font-variation-settings': 'normal | [ <string> <number> ]#', 'font-display': 'auto | block | swap | fallback | optional',
  'ascent-override': 'normal | <percentage+>', 'descent-override': 'normal | <percentage+>', 'line-gap-override': 'normal | <percentage+>', 'size-adjust': '<percentage+>',
};
const PAGE: Record<string, string> = { size: '<length+>{1,2} | auto | [ a5 | a4 | a3 | b5 | b4 | jis-b5 | jis-b4 | letter | legal | ledger ] || [ portrait | landscape ]', 'page-orientation': 'upright | rotate-left | rotate-right' };
type Block = Map<string, Declared>;
// Where the declarations of a CSSStyleDeclaration are kept
interface Backing {
  read(): Block;
  write(block: Block, text: string): void;
  rule: PageRule | null;
  // Descriptors of @font-face and @page: names and the syntax of their values
  descriptors?: Record<string, string>;
}
// Properties a keyframe cannot set
const KEYFRAME = { '\0keyframe': '' };
const NOT_IN_KEYFRAMES = /^animation($|-(?!timing-function|composition))/;

export function readBlock(items: DeclarationText[], descriptors?: Record<string, string>): Block {
  const out: Block = new Map();
  for (const d of items) {
    const settings = settingsOf(d.name, d.value, descriptors);
    if (!settings) continue;
    for (const s of settings) {
      const before = out.get(s.name);
      if (before?.important && !d.important) continue;
      // The later one takes its place at the end
      out.delete(s.name);
      out.set(s.name, { ...s, important: d.important });
    }
  }
  return out;
}
function settingsOf(name: string, value: string, descriptors?: Record<string, string>): Setting[] | null {
  if (descriptors) {
    const syntax = Object.hasOwn(descriptors, name) ? descriptors[name] : undefined;
    if (syntax !== undefined) {
      const tokens = parseValues(value);
      if (!tokens?.length) return null;
      if (syntax === '*') return [{ name, value: writeTokens(tokens) }];
      const text = matchAll(syntax, tokens.filter(t => t.t !== 'ws'));
      return text === null ? null : [{ name, value: text }];
    }
    if (descriptors === KEYFRAME ? NOT_IN_KEYFRAMES.test(name) : !('size' in descriptors)) return null;
  }
  const own = canonicalName(name);
  return own ? parseDeclaration(own, value) : null;
}

function blockValue(block: Block, name: string): string {
  const own = block.get(name);
  if (own) return own.raw ? (own.raw.from === name ? own.raw.text : '') : own.value;
  const shorthand = SHORTHANDS.get(name);
  if (!shorthand) return '';
  const list: Declared[] = [];
  for (const n of shorthand.longhands) {
    const d = block.get(n);
    if (!d || (list.length && d.important !== list[0].important)) return '';
    list.push(d);
  }
  const [first] = list;
  if (first.raw) return first.raw.from === name && list.every(d => d.raw?.text === first.raw!.text && d.raw.from === name) ? first.raw.text : '';
  if (list.some(d => d.raw)) return '';
  if (list.some(d => WIDE.has(d.value))) return list.every(d => d.value === first.value) ? first.value : '';
  return name === 'all' ? '' : shorthand.write(list.map(d => d.value), false);
}

const declarationText = (name: string, value: string, important: boolean) => `${name.startsWith('--') ? escapeIdent(name) : name}: ${value}${important ? ' !important' : ''};`;
export function blockText(block: Block): string {
  const out: string[] = [];
  const done = new Set<string>();
  // Far more than anyone sets one by one
  const all = block.size > 300 ? blockValue(block, 'all') : '';
  for (const [name, d] of block) {
    if (done.has(name)) continue;
    if (all && name !== 'direction' && name !== 'unicode-bidi' && !name.startsWith('--')) { out.push(declarationText('all', all, d.important)); for (const n of SHORTHANDS.get('all')!.longhands) done.add(n); continue; }
    let written = false;
    for (const s of name.startsWith('--') ? [] : shorthandsOf(name)) {
      if (!s.longhands.every(n => block.has(n) && !done.has(n))) continue;
      const value = blockValue(block, s.name);
      if (!value) continue;
      out.push(declarationText(s.name, value, d.important));
      for (const n of s.longhands) done.add(n);
      written = true;
      break;
    }
    if (!written) out.push(declarationText(name, d.raw ? (d.raw.from === name ? d.raw.text : '') : d.value, d.important));
  }
  return out.join(' ');
}

const backings = new WeakMap<PageStyleDeclaration, Backing>();
interface Computed { el: MemoraElement; pseudo: string | null }
const computed = new WeakMap<PageStyleDeclaration, Computed>();
const computedNames = (c: Computed): string[] => { const s = styleNow(c); return s ? [...longhandNames(), ...s.customNames()] : []; };
const styleNow = (c: Computed): ElementStyle | null => (c.pseudo === null ? null : computedStyleOf(c.el, c.pseudo));

export class PageStyleDeclaration {
  constructor(from: Backing | Computed) { if ('el' in from) computed.set(this, from); else backings.set(this, from); }
  get cssText(): string { const b = backings.get(this); return b ? blockText(b.read()) : ''; }
  set cssText(text: string) {
    const b = this.#writable("set the 'cssText' property");
    const block = readBlock(parseDeclarations(text === null ? '' : `${text}`), b.descriptors);
    b.write(block, blockText(block));
  }
  get length(): number { const c = computed.get(this); return c ? computedNames(c).length : backings.get(this)!.read().size; }
  item(index: number): string {
    const i = Number(index) >>> 0;
    const c = computed.get(this);
    return (c ? longhandNames()[i] !== undefined && styleNow(c) ? longhandNames()[i] : computedNames(c)[i] : [...backings.get(this)!.read().keys()][i]) ?? '';
  }
  [Symbol.iterator](): IterableIterator<string> { const c = computed.get(this); return (c ? computedNames(c) : [...backings.get(this)!.read().keys()])[Symbol.iterator](); }
  getPropertyValue(property: string): string { return valueOf(this, String(property)); }
  getPropertyPriority(property: string): string {
    const b = backings.get(this);
    if (!b) return '';
    const block = b.read(), name = nameFor(String(property), b);
    const s = name ? SHORTHANDS.get(name) : undefined;
    return name && (s ? s.longhands.length > 0 && s.longhands.every(n => block.get(n)?.important) : block.get(name)?.important) ? 'important' : '';
  }
  setProperty(property: string, value: string, priority: string = ''): void {
    if (arguments.length < 2) throw new TypeError(`Failed to execute 'setProperty' on 'CSSStyleDeclaration': 2 arguments required, but only ${arguments.length} present.`);
    this.#writable("execute 'setProperty'", String(property));
    const important = priority === null ? '' : String(priority);
    if (important && important.toLowerCase() !== 'important') return;
    change(this, String(property), value === null ? '' : `${value}`, !!important);
  }
  removeProperty(property: string): string {
    this.#writable("execute 'removeProperty'", String(property));
    const old = valueOf(this, String(property));
    change(this, String(property), '', false);
    return old;
  }
  get parentRule(): PageRule | null { return backings.get(this)?.rule ?? null; }
  get cssFloat(): string { return valueOf(this, 'float'); }
  set cssFloat(value: string) { assign(this, 'float', value); }
  #writable(how: string, name = ''): Backing {
    const b = backings.get(this);
    if (!b) throw say('CSSStyleDeclaration', how, `These styles are computed, and therefore ${name ? `the '${name}' property is ` : ''}read-only.`, 'NoModificationAllowedError');
    return b;
  }
}
indexed(PageStyleDeclaration);

const nameFor = (property: string, b?: Backing): string | undefined => {
  const name = property.startsWith('--') ? property : property.toLowerCase();
  return b?.descriptors && Object.hasOwn(b.descriptors, name) ? name : canonicalName(name);
};
function valueOf(style: PageStyleDeclaration, property: string): string {
  const c = computed.get(style);
  if (c) {
    const name = canonicalName(property.startsWith('--') ? property : property.toLowerCase());
    if (!name) return '';
    // element.animate()
    const moving = c.pseudo === '' ? kitOf(c.el)?.styled(c.el) : null;
    return (moving && moving[name.replace(/^-(?!-)/, '').replace(name.startsWith('--') ? /(?!)/ : /-([a-z])/g, (_m, ch) => ch.toUpperCase())]) ?? styleNow(c)?.text(name) ?? '';
  }
  const b = backings.get(style);
  if (!b) throw new TypeError('Illegal invocation');
  const name = nameFor(property, b);
  return name ? blockValue(b.read(), name) : '';
}
function assign(style: PageStyleDeclaration, name: string, value: unknown): void {
  if (computed.has(style)) throw say('CSSStyleDeclaration', `set a named property '${name}'`, `These styles are computed, and therefore the '${name}' property is read-only.`, 'NoModificationAllowedError');
  // A symbol is an error here, as in browsers
  change(style, name, value === null ? '' : `${value}`, false);
}
function change(style: PageStyleDeclaration, property: string, value: string, important: boolean): void {
  const b = backings.get(style)!;
  const name = nameFor(property, b);
  if (!name) return;
  const block = b.read();
  const names = SHORTHANDS.get(name)?.longhands ?? [name];
  let next: Block;
  if (!value.trim() && !(name.startsWith('--') && value)) {
    if (!names.some(n => block.has(n))) return;
    next = new Map(block);
    for (const n of names) next.delete(n);
  } else {
    const settings = settingsOf(name, value, b.descriptors);
    if (!settings) return;
    // Behind its counterpart (margin-left and margin-inline-start) it has to come last to count
    const order = [...block.keys()];
    const early = (n: string) => SIDED.test(n) && block.has(n) && order.slice(order.indexOf(n) + 1).some(x => family(x) === family(n) && logical(x) !== logical(n));
    if (settings.every(s => { const d = block.get(s.name); return d && d.value === s.value && d.important === important && d.raw?.text === s.raw?.text && d.raw?.from === s.raw?.from && !early(s.name); })) return;
    next = new Map(block);
    for (const s of settings) {
      if (early(s.name)) next.delete(s.name);
      next.set(s.name, { ...s, important });
    }
  }
  b.write(next, blockText(next));
}
const SIDED = /-(block|inline)-|^inset|^(margin|padding|border|scroll|overflow|overscroll)-|^(top|right|bottom|left|(min-|max-)?(width|height|block-size|inline-size))$/;
const logical = (n: string) => /(^|-)(block|inline)(-|$)/.test(n);
const family = (n: string) => (/^(top|right|bottom|left|inset-.*)$/.test(n) ? 'inset' : /^(min-|max-)?(width|height|block-size|inline-size)$/.test(n) ? `${/^m\w+-/.exec(n)?.[0] ?? ''}size` : n.replace(/-(block|inline)-(start|end)|-(top|right|bottom|left)|-(x|y|block|inline)$/, ''));

{
  // style.marginTop, style['margin-top'], style.webkitTransform and style.WebkitTransform
  const camel = (name: string) => name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase());
  const members: PropertyDescriptorMap = {};
  // Descriptors too, as in Chrome: rule.style.src
  for (const name of [...styleNames(), ...Object.keys(FONT_FACE), ...Object.keys(PAGE)]) {
    if (members[name]) continue;
    const accessor = { get(this: PageStyleDeclaration) { return valueOf(this, name); }, set(this: PageStyleDeclaration, v: unknown) { assign(this, name, v); }, enumerable: true, configurable: true };
    members[name] = accessor;
    if (!name.includes('-')) continue;
    if (name[0] !== '-') { members[camel(name)] = accessor; continue; }
    const own = camel(name);
    members[own] = accessor;
    if (name.startsWith('-webkit-')) members[own[0].toLowerCase() + own.slice(1)] = accessor;
  }
  Object.defineProperties(PageStyleDeclaration.prototype, members);
}

// ---- element.style
const inline = new WeakMap<MemoraElement, PageStyleDeclaration>();
export function inlineStyleOf(el: MemoraElement): PageStyleDeclaration {
  let own = inline.get(el);
  if (!own) {
    let text: string | null = null, block: Block = new Map();
    own = make(el, PageStyleDeclaration as any, {
      rule: null,
      read() {
        const now = getAttr(el, 'style') ?? '';
        if (now !== text) { text = now; block = now ? readBlock(parseDeclarations(now)) : new Map(); }
        return block;
      },
      write(next, css) { text = css; block = next; setAttr(el, 'style', css); },
    } satisfies Backing) as PageStyleDeclaration;
    inline.set(el, own);
  }
  return own;
}

export function computedDeclaration(owner: MemoraDocument, el: MemoraElement, pseudo?: string | null): PageStyleDeclaration {
  return make(owner, PageStyleDeclaration as any, { el, pseudo: pseudoName(pseudo) } satisfies Computed) as PageStyleDeclaration;
}

// ---- Media lists
function mediaQuery(tokens: Token[]): string {
  const words = tokens.filter(t => t.t !== 'ws');
  if (!words.length) return 'not all';
  const word = (t?: Token) => (t?.t === 'ident' ? t.v.toLowerCase() : '');
  const feature = (t: Token): string | null => {
    if (t.t === 'fn') return writeTokens([t]);
    if (t.t !== 'block' || t.v !== '(') return null;
    const args = trimTokens(t.args!);
    if (!args.length) return null;
    if (args[0].t === 'block' || /^not$/.test(word(args[0]))) { const inner = conditions(args.filter(a => a.t !== 'ws')); return inner === null ? null : `(${inner})`; }
    const colon = args.findIndex(a => a.t === 'delim' && a.v === ':');
    const lower = (list: Token[]) => writeTokens(trimTokens(list).map(a => (a.t === 'ident' ? { ...a, v: a.v.toLowerCase() } : a))).replace(/\s*([<>]=?|=)\s*/g, ' $1 ').replace(/([<>])\s+=/g, '$1=');
    if (colon < 0) return args.length > 1 && !args.some(a => a.t === 'delim' && /[<>=]/.test(a.v)) ? null : `(${lower(args)})`;
    const name = trimTokens(args.slice(0, colon)), value = trimTokens(args.slice(colon + 1));
    return name.length === 1 && name[0].t === 'ident' && value.length && !value.some(v => v.t === 'delim' && v.v !== '/' && v.v !== '.') ? `(${name[0].v.toLowerCase()}: ${lower(value)})` : null;
  };
  const conditions = (list: Token[]): string | null => {
    if (word(list[0]) === 'not') { const f = list.length === 2 ? feature(list[1]) : null; return f && `not ${f}`; }
    const out: string[] = [];
    const joiner = word(list[1]);
    for (let i = 0; i < list.length; i++) {
      if (i % 2) { if (word(list[i]) !== joiner || (joiner !== 'and' && joiner !== 'or') || i === list.length - 1) return null; out.push(joiner); continue; }
      const f = feature(list[i]);
      if (f === null) return null;
      out.push(f);
    }
    return out.join(' ');
  };
  let i = 0;
  let prefix = '';
  if (/^(not|only)$/.test(word(words[0])) && words[1]?.t === 'ident') { prefix = `${word(words[0])} `; i++; }
  if (words[i]?.t !== 'ident' || word(words[i]) === 'not') return (prefix ? null : conditions(words)) ?? 'not all';
  const type = word(words[i]);
  if (/^(and|or|not|only|layer)$/.test(type)) return 'not all';
  i++;
  if (i === words.length) return prefix + escapeIdent(type);
  if (word(words[i]) !== 'and') return 'not all';
  const rest = words.slice(i + 1);
  const more = rest.some(t => word(t) === 'or') ? null : conditions(rest);
  if (more === null) return 'not all';
  return !prefix && type === 'all' ? more : `${prefix}${escapeIdent(type)} and ${more}`;
}
export function mediaQueries(text: string): string[] {
  if (!text.trim()) return [];
  const tokens = parseValues(text);
  if (!tokens) return text.split(',').map(() => 'not all');
  return tokens.length ? splitTokens(tokens).map(mediaQuery) : [];
}

const lists = new WeakMap<PageMediaList, { items: string[]; changed: () => void }>();
export class PageMediaList {
  constructor(text: string, changed: () => void) { lists.set(this, { items: mediaQueries(text), changed }); }
  get mediaText(): string { return lists.get(this)!.items.join(', '); }
  set mediaText(text: string) { const l = lists.get(this)!; l.items = mediaQueries(text === null ? '' : String(text)); l.changed(); }
  get length(): number { return lists.get(this)!.items.length; }
  item(index: number): string | null { return lists.get(this)!.items[Number(index) >>> 0] ?? null; }
  appendMedium(medium: string): void { const l = lists.get(this)!; const [m] = mediaQueries(String(medium)); if (m === undefined || mediaQueries(String(medium)).length !== 1 || l.items.includes(m)) return; l.items.push(m); l.changed(); }
  deleteMedium(medium: string): void {
    const l = lists.get(this)!;
    const own = mediaQueries(String(medium));
    if (own.length !== 1) return;
    const left = l.items.filter(m => m !== own[0]);
    if (left.length === l.items.length) throw say('MediaList', "execute 'deleteMedium'", `Failed to delete '${medium}'.`, 'NotFoundError');
    l.items = left;
    l.changed();
  }
  toString(): string { return this.mediaText; }
  [Symbol.iterator](): IterableIterator<string> { return each(this); }
}
indexed(PageMediaList);

// More behind the brace that closes a rule
const TRAILING = /\}[^{}"']*[^\s{}"'][^{}"']*$/;

// ---- Rule lists
interface Item { node: RuleNode; rule?: PageRule }
// The rules of a stylesheet or of a rule. Not seen by pages
class Holder {
  public items: Item[];
  private view?: PageRuleList;
  constructor(public readonly owner: object, nodes: RuleNode[], public readonly sheet: () => PageStyleSheet | null, public readonly parent: PageRule | null, private readonly onChange: () => void) {
    this.items = nodes.filter(n => valid(n, this)).map(node => ({ node }));
  }
  public get list(): PageRuleList { return (this.view ??= make(this.owner as any, PageRuleList as any, this) as PageRuleList); }
  public changed(): void { this.plain = undefined; this.onChange(); bumpStyleSheetVersion(); }
  private plain?: RuleNode[];
  public get nodes(): RuleNode[] { return (this.plain ??= this.items.map(i => i.node)); }
  // Selectors of the style rule around, for `&`
  public get outer(): StyleSelector[] | null { for (let r = this.parent; r; r = r.parentRule) if (r instanceof PageStyleRule) return selectorsOf(r); return null; }
  public get namespaces(): Map<string, string> | undefined { const s = this.sheet(); const top = s && holders.get(s); return top && top.items.some(i => i.node.at === 'namespace') ? namespacesOf(top.items.map(i => i.node)) : undefined; }
  public rule(i: number): PageRule | null {
    const item = this.items[i];
    if (!item) return null;
    if (!item.rule) {
      item.rule = make(this.owner as any, classFor(item.node, this) as any, this, item) as PageRule;
    }
    return item.rule;
  }
  public insert(Class: string, text: string, index: number): number {
    const how = "execute 'insertRule'";
    index = Number(index) >>> 0;
    if (index > this.items.length) throw say(Class, how, `The index provided (${index}) is larger than the maximum index (${this.items.length}).`, 'IndexSizeError');
    const bad = () => say(Class, how, `Failed to parse the rule '${text}'.`, 'SyntaxError');
    let nodes = parseRules(text, false);
    // Declarations alone, in a rule inside of a style rule
    if (nodes.length === 1 && this.outer && (!text.includes('{') || nodes[0].body === null) && nodes[0].at === '') nodes = [];
    if (!nodes.length && this.outer && parseBlock(text).some(i => !isRule(i) && settingsOf(i.name, i.value))) nodes = [{ at: 'nested-declarations', prelude: '', body: text }];
    if (this.parent && nodes.length === 1 && nodes[0].body === null && (nodes[0].at === 'import' || nodes[0].at === 'namespace')) throw say(Class, how, 'Failed to insert the rule.', 'HierarchyRequestError');
    if (nodes.length !== 1 || TRAILING.test(stripComments(text)) || (nodes[0].body === null && nodes[0].at === '') || !valid(nodes[0], this) || /^\s*}/.test(text)) throw bad();
    const [node] = nodes;
    if (!this.parent) {
      const lead = (n: RuleNode) => (n.body === null && n.at === 'layer') || n.at === 'import', first = this.items.slice(0, index), later = this.items.slice(index);
      if (node.at === 'import') {
        if (isConstructed(this.owner)) throw say(Class, how, "Can't insert @import rules into a constructed stylesheet.", 'SyntaxError');
        if (first.some(i => !lead(i.node))) throw say(Class, how, 'Failed to insert the rule.', 'HierarchyRequestError');
      } else if (node.at === 'namespace') {
        if (this.items.some(i => !lead(i.node) && i.node.at !== 'namespace')) throw say(Class, how, 'Failed to insert the rule', 'InvalidStateError');
        if (later.some(i => i.node.at === 'import') || first.some(i => !lead(i.node) && i.node.at !== 'namespace')) throw say(Class, how, 'Failed to insert the rule.', 'HierarchyRequestError');
      } else if (later.some(i => i.node.at === 'import' || i.node.at === 'namespace') && !(lead(node) && !later.some(i => i.node.at === 'namespace' && first.length > 0))) throw say(Class, how, 'Failed to insert the rule.', 'HierarchyRequestError');
    }
    this.items.splice(index, 0, { node });
    this.changed();
    return index;
  }
  public remove(Class: string, index: number): void {
    index = Number(index) >>> 0;
    const item = this.items[index];
    if (!item) throw say(Class, "execute 'deleteRule'", `The index provided (${index}) is larger than the maximum index (${this.items.length - 1}).`, 'IndexSizeError');
    if (item.node.at === 'namespace' && this.items.some(i => i.node.at !== 'namespace' && i.node.at !== 'import' && !(i.node.at === 'layer' && i.node.body === null))) throw say(Class, "execute 'deleteRule'", 'Failed to delete rule', 'InvalidStateError');
    this.items.splice(index, 1);
    detach(item);
    this.changed();
  }
  public replace(nodes: RuleNode[]): void {
    for (const i of this.items) detach(i);
    this.items = nodes.filter(n => valid(n, this)).map(node => ({ node }));
    this.changed();
  }
}
const detach = (item: Item) => { const s = item.rule && rules.get(item.rule); if (s) s.home = null; };

const holderOf = new WeakMap<PageRuleList, Holder>();
export class PageRuleList {
  constructor(holder: Holder) { holderOf.set(this, holder); }
  get length(): number { return holderOf.get(this)!.items.length; }
  item(index: number): PageRule | null { return holderOf.get(this)!.rule(Number(index) >>> 0); }
  [Symbol.iterator](): IterableIterator<PageRule> { return each(this); }
}
indexed(PageRuleList);

// ---- Rules
const nodeText = (n: RuleNode): string => `${n.at === 'nested-declarations' ? '' : n.at ? `@${n.at} ${n.prelude}` : n.prelude}${n.body === null ? ';' : n.at === 'nested-declarations' ? n.body : ` { ${n.body} }`}`;

interface RuleState { home: Holder | null; item: Item; sheet: PageStyleSheet | null; parent: PageRule | null; kids?: Holder; style?: PageStyleDeclaration; media?: PageMediaList; selectors?: StyleSelector[]; imported?: PageStyleSheet | null }
const rules = new WeakMap<PageRule, RuleState>();
const stateFor = (r: PageRule): RuleState => { const s = rules.get(r); if (!s) throw new TypeError('Illegal invocation'); return s; };
// New text of a rule, passed on to what it stands in
function rewrite(rule: PageRule, change: Partial<RuleNode>): void {
  const s = stateFor(rule);
  s.item.node = { ...s.item.node, ...change };
  if (s.home) s.home.changed();
}

const TYPES = { STYLE_RULE: 1, CHARSET_RULE: 2, IMPORT_RULE: 3, MEDIA_RULE: 4, FONT_FACE_RULE: 5, PAGE_RULE: 6, KEYFRAMES_RULE: 7, KEYFRAME_RULE: 8, MARGIN_RULE: 9, NAMESPACE_RULE: 10, COUNTER_STYLE_RULE: 11, SUPPORTS_RULE: 12, FONT_FEATURE_VALUES_RULE: 14 };
export class PageRule {
  constructor(home: Holder, item: Item) { rules.set(this, { home, item, sheet: null, parent: null }); }
  get type(): number { return 0; }
  get cssText(): string { return nodeText(stateFor(this).item.node); }
  set cssText(_text: string) { stateFor(this); }
  get parentRule(): PageRule | null { return stateFor(this).home?.parent ?? null; }
  get parentStyleSheet(): PageStyleSheet | null { return stateFor(this).home?.sheet() ?? null; }
}
for (const [name, value] of Object.entries(TYPES)) for (const on of [PageRule, PageRule.prototype]) Object.defineProperty(on, name, { value, enumerable: true });

// The declarations of a rule; what it nests stays behind them
function styleOfRule(rule: PageRule, descriptors?: Record<string, string>): PageStyleDeclaration {
  const s = stateFor(rule);
  if (!s.style) {
    let from: string | null = null, block: Block = new Map();
    s.style = make(rule as any, PageStyleDeclaration as any, {
      rule, descriptors,
      read() {
        const body = s.item.node.body ?? '';
        if (body !== from) { from = body; block = readBlock(leading(parseBlock(body)), descriptors); }
        return block;
      },
      write(next, css) {
        block = next;
        const rest = s.kids ? s.kids.items.map(i => nodeText(i.node)).join(' ') : nested(parseBlock(s.item.node.body ?? '')).map(nodeText).join(' ');
        from = [css, rest].filter(Boolean).join(' ');
        rewrite(rule, { body: from });
      },
    } satisfies Backing) as PageStyleDeclaration;
  }
  return s.style;
}
// Declarations before the first nested rule, and everything after them
function leading(items: BlockItem[]): DeclarationText[] { const end = items.findIndex(isRule); return (end < 0 ? items : items.slice(0, end)) as DeclarationText[]; }
function nested(items: BlockItem[]): RuleNode[] {
  const start = items.findIndex(isRule);
  if (start < 0) return [];
  const out: RuleNode[] = [];
  let run: DeclarationText[] = [];
  const flush = () => { if (run.length) out.push({ at: 'nested-declarations', prelude: '', body: run.map(d => `${d.name}: ${d.value}${d.important ? ' !important' : ''};`).join(' ') }); run = []; };
  for (const i of items.slice(start)) if (isRule(i)) { flush(); out.push(i); } else run.push(i);
  flush();
  return out;
}

export class PageGroupingRule extends PageRule {
  get cssRules(): PageRuleList { return kidsOf(this).list; }
  insertRule(rule: string, index = 0): number { return kidsOf(this).insert('CSSGroupingRule', String(rule), index); }
  deleteRule(index: number): void { kidsOf(this).remove('CSSGroupingRule', index); }
}
function kidsOf(rule: PageRule): Holder {
  const s = stateFor(rule);
  if (!s.kids) {
    const own = s.item.node.body ?? '';
    const inStyle = rule instanceof PageStyleRule || !!s.home?.outer;
    const nodes = rule instanceof PageStyleRule ? nested(parseBlock(own)) : inStyle ? all(parseBlock(own)) : parseRules(own, false);
    s.kids = new Holder(rule, nodes, () => stateFor(rule).home?.sheet() ?? null, rule, () => {
      const text = s.kids!.items.map(i => nodeText(i.node)).join(' ');
      rewrite(rule, { body: rule instanceof PageStyleRule ? [blockText(styleOfRule(rule) && backings.get(s.style!)!.read()), text].filter(Boolean).join(' ') : text });
    });
  }
  return s.kids;
}
// In a style rule, a group may hold declarations
const all = (items: BlockItem[]): RuleNode[] => (items.length && !isRule(items[0]) ? nested([{ at: '', prelude: '', body: '' }, ...items]).slice(1) : nested(items));

const lines = (rule: PageGroupingRule): string => { const own = [...rule.cssRules].map(r => `\n  ${r.cssText}`).join(''); return ` {${own}\n}`; };

const selectorsOf = (rule: PageStyleRule): StyleSelector[] => {
  const s = stateFor(rule);
  return (s.selectors ??= styleSelectors(s.item.node.prelude, { outer: s.home?.outer, nested: !!s.home?.outer, namespaces: s.home?.namespaces }) ?? []);
};
export class PageStyleRule extends PageGroupingRule {
  get type(): number { return 1; }
  get selectorText(): string { return selectorsOf(this).map(s => s.text).join(', '); }
  set selectorText(text: string) {
    const s = stateFor(this);
    const own = styleSelectors(String(text), { outer: s.home?.outer, nested: !!s.home?.outer, namespaces: s.home?.namespaces });
    if (!own) return;
    s.selectors = own;
    rewrite(this, { prelude: own.map(x => x.text).join(', ') });
  }
  get style(): PageStyleDeclaration { return styleOfRule(this); }
  set style(text: any) { styleOfRule(this).cssText = String(text); }
  get cssText(): string {
    const text = this.style.cssText;
    const { items } = kidsOf(this);
    return items.length ? `${this.selectorText} {${text ? `\n  ${text}` : ''}${[...this.cssRules].map(r => `\n  ${r.cssText}`).join('')}\n}` : `${this.selectorText} { ${text}${text ? ' ' : ''}}`;
  }
  set cssText(_text: string) { stateFor(this); }
}
export class PageNestedDeclarations extends PageRule {
  get style(): PageStyleDeclaration { return styleOfRule(this); }
  set style(text: any) { styleOfRule(this).cssText = String(text); }
  get cssText(): string { return this.style.cssText; }
  set cssText(_text: string) { stateFor(this); }
}
export class PageConditionRule extends PageGroupingRule {
  get conditionText(): string { return conditionOf(stateFor(this).item.node.prelude); }
}
const conditionOf = (prelude: string): string => { const tokens = parseValues(prelude); return tokens ? writeTokens(tokens) : prelude; };

const mediaOf = (rule: PageRule, text: string, changed: (list: PageMediaList) => void): PageMediaList => {
  const s = stateFor(rule);
  return (s.media ??= make(rule as any, PageMediaList as any, text, () => changed(s.media!)) as PageMediaList);
};
export class PageMediaRule extends PageConditionRule {
  get type(): number { return 4; }
  get media(): PageMediaList { return mediaOf(this, stateFor(this).item.node.prelude, l => rewrite(this, { prelude: l.mediaText })); }
  set media(text: any) { this.media.mediaText = String(text); }
  get conditionText(): string { return this.media.mediaText; }
  get cssText(): string { return `@media ${this.conditionText}${lines(this)}`; }
  set cssText(_text: string) { stateFor(this); }
}
export class PageSupportsRule extends PageConditionRule {
  get type(): number { return 12; }
  get cssText(): string { return `@supports ${this.conditionText}${lines(this)}`; }
  set cssText(_text: string) { stateFor(this); }
}
export class PageContainerRule extends PageConditionRule {
  get containerName(): string { return /^(?!(?:not|and|or|none)\b)(-?[a-zA-Z_][\w-]*)(?![\w(-])/i.exec(stateFor(this).item.node.prelude)?.[1] ?? ''; }
  get containerQuery(): string { const text = conditionOf(stateFor(this).item.node.prelude); return this.containerName ? text.slice(this.containerName.length).trim() : text; }
  get cssText(): string { return `@container ${this.conditionText}${lines(this)}`; }
  set cssText(_text: string) { stateFor(this); }
}
export class PageScopeRule extends PageGroupingRule {
  get start(): string | null { return this.#edges()[0]; }
  get end(): string | null { return this.#edges()[1]; }
  #edges(): [string | null, string | null] {
    const m = /^(?:\(((?:[^()]|\([^()]*\))*)\))?\s*(?:to\s*\(((?:[^()]|\([^()]*\))*)\))?$/i.exec(stateFor(this).item.node.prelude);
    const text = (x?: string) => (x === undefined ? null : styleSelectors(x)?.map(s => s.text).join(', ') ?? null);
    return [text(m?.[1]), text(m?.[2])];
  }
  get cssText(): string { const { start, end } = this; return `@scope${start === null ? '' : ` (${start})`}${end === null ? '' : ` to (${end})`}${lines(this)}`; }
  set cssText(_text: string) { stateFor(this); }
}
export class PageStartingStyleRule extends PageGroupingRule {
  get cssText(): string { return `@starting-style${lines(this)}`; }
  set cssText(_text: string) { stateFor(this); }
}
const layerNames = (prelude: string) => prelude.split(',').map(n => n.trim()).filter(Boolean);
export class PageLayerBlockRule extends PageGroupingRule {
  get name(): string { return stateFor(this).item.node.prelude; }
  get cssText(): string { return `@layer${this.name ? ` ${this.name}` : ''}${lines(this)}`; }
  set cssText(_text: string) { stateFor(this); }
}
export class PageLayerStatementRule extends PageRule {
  get nameList(): string[] { return layerNames(stateFor(this).item.node.prelude); }
  get cssText(): string { return `@layer ${layerNames(stateFor(this).item.node.prelude).join(', ')};`; }
  set cssText(_text: string) { stateFor(this); }
}
export class PageImportRule extends PageRule {
  get type(): number { return 3; }
  get href(): string { return aboutImport(this).url; }
  get media(): PageMediaList { return mediaOf(this, aboutImport(this).media, l => { const a = aboutImport(this); rewrite(this, { prelude: importText({ ...a, media: l.mediaText }) }); }); }
  set media(text: any) { this.media.mediaText = String(text); }
  get layerName(): string | null { return aboutImport(this).layer ?? null; }
  get supportsText(): string | null { return aboutImport(this).supports ?? null; }
  get styleSheet(): PageStyleSheet | null {
    const s = stateFor(this);
    if (s.imported === undefined) {
      const sheet = s.home?.sheet();
      const { supports } = aboutImport(this);
      const loaded = sheet && (supports === undefined || supportsCondition(`(${supports})`)) ? importOf(sheet, s.item) : null;
      if (!loaded) return null;
      const options = sheets.get(sheet!)!;
      let href: string | null = null;
      try { href = new URL(this.href, options.href ?? options.owner?.ownerDocument?.URL ?? undefined).href; } catch { /* unknown */ }
      s.imported = make(this as any, PageStyleSheet as any, null, engineOnly({ css: loaded.sheet.css, href, imports: loaded.sheet.imports, rule: this, title: null })) as PageStyleSheet;
      options.changedImports ??= new Map();
      options.changedImports.set(loaded, s.imported);
    }
    return s.imported;
  }
  get cssText(): string { return `@import ${importText({ ...aboutImport(this), media: this.media.mediaText })};`; }
  set cssText(_text: string) { stateFor(this); }
}
const aboutImport = (rule: PageRule) => readImport(stateFor(rule).item.node.prelude)!;
const importText = (a: { url: string; layer?: string; supports?: string; media: string }) => [`url(${quote(a.url)})`, a.layer === undefined ? '' : a.layer ? `layer(${a.layer})` : 'layer', a.supports === undefined ? '' : `supports(${a.supports})`, a.media].filter(Boolean).join(' ');
export class PageNamespaceRule extends PageRule {
  get type(): number { return 10; }
  get namespaceURI(): string { return this.#read()[1]; }
  get prefix(): string { return this.#read()[0]; }
  #read(): [string, string] { return [...namespacesOf([stateFor(this).item.node])][0] ?? ['', '']; }
  get cssText(): string { const [prefix, uri] = this.#read(); return `@namespace ${prefix ? `${escapeIdent(prefix)} ` : ''}url(${quote(uri)});`; }
  set cssText(_text: string) { stateFor(this); }
}

export class PageFontFaceRule extends PageRule {
  get type(): number { return 5; }
  get style(): PageStyleDeclaration { return styleOfRule(this, FONT_FACE); }
  set style(text: any) { this.style.cssText = String(text); }
  get cssText(): string { const text = this.style.cssText; return `@font-face { ${text}${text ? ' ' : ''}}`; }
  set cssText(_text: string) { stateFor(this); }
}
const MARGINS = /^(top|bottom)-(left-corner|left|center|right|right-corner)$|^(left|right)-(top|middle|bottom)$/;
const pageSelectors = (text: string): string | null => {
  const parts = text.trim() ? text.split(',').map(p => /^\s*([\w-]+)?((?::(?:left|right|first|blank))*)\s*$/i.exec(p)) : [];
  return parts.some(p => !p || !p[0].trim()) ? null : parts.map(p => (p![1] ?? '') + p![2].toLowerCase()).join(', ');
};
export class PagePageRule extends PageGroupingRule {
  get type(): number { return 6; }
  get selectorText(): string { return pageSelectors(stateFor(this).item.node.prelude) ?? ''; }
  set selectorText(text: string) { const own = pageSelectors(String(text)); if (own !== null) rewrite(this, { prelude: own }); }
  get style(): PageStyleDeclaration { return styleOfRule(this, PAGE); }
  set style(text: any) { this.style.cssText = String(text); }
  get cssText(): string {
    const text = this.style.cssText, { selectorText } = this;
    const inner = [text, ...[...this.cssRules].map(r => r.cssText)].filter(Boolean).join(' ');
    return `@page${selectorText ? ` ${selectorText}` : ''} { ${inner}${inner ? ' ' : ''}}`;
  }
  set cssText(_text: string) { stateFor(this); }
}
export class PageMarginRule extends PageRule {
  get type(): number { return 9; }
  get name(): string { return stateFor(this).item.node.at; }
  get style(): PageStyleDeclaration { return styleOfRule(this); }
  set style(text: any) { this.style.cssText = String(text); }
  get cssText(): string { const text = this.style.cssText; return `@${this.name} { ${text}${text ? ' ' : ''}}`; }
  set cssText(_text: string) { stateFor(this); }
}
const keyframesName = (prelude: string): string | null => { const t = parseValues(prelude); return t?.length === 1 && (t[0].t === 'str' || (t[0].t === 'ident' && !WIDE.has(t[0].v.toLowerCase()) && t[0].v.toLowerCase() !== 'none')) ? t[0].v : null; };
const keySelector = (text: string): string | null => {
  const parts = text.split(',').map(p => { const w = p.trim().toLowerCase(); if (w === 'from') return '0%'; if (w === 'to') return '100%'; const m = /^\+?(\d+(?:\.\d+)?|\.\d+)(?:e\d+)?%$/.exec(w); return m && Number(w.slice(0, -1)) <= 100 ? `${formatNumber(Number(w.slice(0, -1)))}%` : null; });
  return parts.includes(null) ? null : parts.join(', ');
};
export class PageKeyframesRule extends PageRule {
  get type(): number { return 7; }
  get name(): string { return keyframesName(stateFor(this).item.node.prelude) ?? ''; }
  set name(name: string) { rewrite(this, { prelude: writeName(String(name)) }); }
  get cssRules(): PageRuleList { return kidsOf(this).list; }
  get length(): number { return kidsOf(this).items.length; }
  appendRule(rule: string): void {
    const own = parseRules(String(rule), false);
    if (own.length !== 1 || TRAILING.test(stripComments(String(rule))) || own[0].at || own[0].body === null || keySelector(own[0].prelude) === null) return;
    const kids = kidsOf(this);
    kids.items.push({ node: own[0] });
    kids.changed();
  }
  deleteRule(select: string): void { const i = findKey(this, String(select)); if (i < 0) return; const kids = kidsOf(this); detach(kids.items.splice(i, 1)[0]); kids.changed(); }
  findRule(select: string): PageRule | null { return kidsOf(this).rule(findKey(this, String(select))); }
  [Symbol.iterator](): IterableIterator<PageRule> { return each(this.cssRules); }
  item(index: number): PageRule | null { return kidsOf(this).rule(Number(index) >>> 0); }
  get cssText(): string { return `@keyframes ${writeName(this.name)} { ${[...this.cssRules].map(r => `\n  ${r.cssText}`).join('')}\n}`; }
  set cssText(_text: string) { stateFor(this); }
}
indexed(PageKeyframesRule);
const writeName = (name: string) => (WIDE.has(name.toLowerCase()) || name.toLowerCase() === 'none' || name === '' ? quote(name) : escapeIdent(name));
const findKey = (rule: PageKeyframesRule, select: string): number => { const key = keySelector(select); const { items } = kidsOf(rule); for (let i = items.length - 1; key !== null && i >= 0; i--) if (keySelector(items[i].node.prelude) === key) return i; return -1; };
export class PageKeyframeRule extends PageRule {
  get type(): number { return 8; }
  get keyText(): string { return keySelector(stateFor(this).item.node.prelude) ?? ''; }
  set keyText(text: string) { const own = keySelector(String(text)); if (own === null) throw new DOMException(`Failed to set the 'keyText' property on 'CSSKeyframeRule': The key '${text}' is invalid and cannot be parsed`, 'SyntaxError'); rewrite(this, { prelude: own }); }
  get style(): PageStyleDeclaration { return styleOfRule(this, KEYFRAME); }
  set style(text: any) { this.style.cssText = String(text); }
  get cssText(): string { const text = this.style.cssText; return `${this.keyText} { ${text}${text ? ' ' : ''}}`; }
  set cssText(_text: string) { stateFor(this); }
}
const descriptor = (rule: PageRule, name: string): string => { const own = parseBlock(stateFor(rule).item.node.body ?? '').filter((i): i is DeclarationText => !isRule(i) && i.name === name).pop(); const tokens = own && parseValues(own.value); return tokens ? writeTokens(tokens) : ''; };
export class PagePropertyRule extends PageRule {
  get name(): string { return stateFor(this).item.node.prelude; }
  get syntax(): string { return parseValues(descriptor(this, 'syntax'))?.[0]?.v ?? ''; }
  get inherits(): boolean { return descriptor(this, 'inherits') === 'true'; }
  get initialValue(): string | null { return descriptor(this, 'initial-value') || null; }
  get cssText(): string { const { initialValue } = this; return `@property ${this.name} { syntax: ${quote(this.syntax)}; inherits: ${this.inherits}; ${initialValue === null ? '' : `initial-value: ${initialValue}; `}}`; }
  set cssText(_text: string) { stateFor(this); }
}
const COUNTER = ['system', 'symbols', 'additive-symbols', 'negative', 'prefix', 'suffix', 'range', 'pad', 'speak-as', 'fallback'];
export class PageCounterStyleRule extends PageRule {
  get type(): number { return 11; }
  get name(): string { return stateFor(this).item.node.prelude; }
  set name(name: string) { if (/^-?[a-zA-Z_][\w-]*$/.test(String(name))) rewrite(this, { prelude: String(name) }); }
  get cssText(): string { return `@counter-style ${this.name} { ${COUNTER.map(n => [n, descriptor(this, n)]).filter(d => d[1]).map(d => `${d[0]}: ${d[1]}; `).join('')}}`; }
  set cssText(_text: string) { stateFor(this); }
}
for (const name of COUNTER) {
  Object.defineProperty(PageCounterStyleRule.prototype, name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase()), {
    get(this: PageRule) { return descriptor(this, name); },
    set(this: PageRule, value: unknown) {
      if (!parseValues(String(value))?.length) return;
      const items = parseBlock(stateFor(this).item.node.body ?? '').filter((i): i is DeclarationText => !isRule(i) && i.name !== name);
      rewrite(this, { body: [...items.map(d => `${d.name}: ${d.value};`), `${name}: ${value};`].join(' ') });
    },
    enumerable: true, configurable: true,
  });
}

const GROUPS: Record<string, typeof PageRule> = { media: PageMediaRule, supports: PageSupportsRule, layer: PageLayerBlockRule, container: PageContainerRule, scope: PageScopeRule, 'starting-style': PageStartingStyleRule };
const AT: Record<string, typeof PageRule> = {
  ...GROUPS, import: PageImportRule, namespace: PageNamespaceRule, 'font-face': PageFontFaceRule, page: PagePageRule, keyframes: PageKeyframesRule, '-webkit-keyframes': PageKeyframesRule, property: PagePropertyRule, 'counter-style': PageCounterStyleRule,
  'nested-declarations': PageNestedDeclarations,
};
function classFor(n: RuleNode, holder: Holder): typeof PageRule {
  if (n.at === 'layer' && n.body === null) return PageLayerStatementRule;
  if (n.at === '') return holder.parent instanceof PageKeyframesRule ? PageKeyframeRule : PageStyleRule;
  return holder.parent instanceof PagePageRule ? PageMarginRule : AT[n.at];
}
// Whether a browser would keep the rule
function valid(n: RuleNode, holder: Holder): boolean {
  if (holder.parent instanceof PageKeyframesRule) return !n.at && n.body !== null && keySelector(n.prelude) !== null;
  if (holder.parent instanceof PagePageRule) return n.body !== null && MARGINS.test(n.at);
  if (n.at === '') { const { outer } = holder; return n.body !== null && !!styleSelectors(n.prelude, { outer, nested: !!outer, namespaces: holder.namespaces }); }
  if (!Object.hasOwn(AT, n.at)) return false;
  if (n.at === 'import') return n.body === null && !holder.parent && !!readImport(n.prelude);
  if (n.at === 'namespace') return n.body === null && !holder.parent && namespacesOf([n]).size > 0;
  if (n.at === 'layer') { const names = layerNames(n.prelude); return names.every(x => /^-?[a-zA-Z_][\w-]*(\.-?[a-zA-Z_][\w-]*)*$/.test(x) && !WIDE.has(x)) && (n.body === null ? names.length > 0 : names.length < 2); }
  if (n.body === null) return false;
  if (holder.outer && !Object.hasOwn(GROUPS, n.at) && n.at !== 'nested-declarations') return false;
  if (n.at.endsWith('keyframes')) return keyframesName(n.prelude) !== null;
  if (n.at === 'page') return pageSelectors(n.prelude) !== null;
  if (n.at === 'supports') return n.prelude !== '';
  if (n.at === 'property') return n.prelude.startsWith('--') && /(^|[;\s])syntax\s*:/i.test(n.body) && /(^|[;\s])inherits\s*:/i.test(n.body);
  if (n.at === 'counter-style') return /^-?[a-zA-Z_][\w-]*$/.test(n.prelude) && !/^(none|decimal|disc)$/i.test(n.prelude);
  if (n.at === 'font-face' || n.at === 'starting-style') return n.prelude === '';
  return true;
}

// ---- Stylesheets
interface SheetInfo { base?: string; css: string; href: string | null; imports: LoadedImport[]; owner?: MemoraElement; rule?: PageRule; title: string | null; document?: MemoraDocument; media?: PageMediaList; disabled: boolean; constructed: boolean; edited: boolean; changedImports?: Map<LoadedImport, PageStyleSheet>; mediaAttr?: string }
const sheets = new WeakMap<PageStyleSheet, SheetInfo>();
const holders = new WeakMap<object, Holder>();
const isConstructed = (o: object) => !!sheets.get(o as PageStyleSheet)?.constructed;
// Document of a sheet made with `new CSSStyleSheet()`; null: of the page's markup, undefined: no sheet
export const constructedFor = (o: unknown): MemoraDocument | null | undefined => { const s = o && typeof o === 'object' ? sheets.get(o as PageStyleSheet) : undefined; return s ? (s.constructed ? s.document ?? null : null) : undefined; };

const topOf = (sheet: PageStyleSheet): Holder => {
  let own = holders.get(sheet);
  if (!own) {
    const info = sheets.get(sheet);
    if (!info) throw new TypeError('Illegal invocation');
    let nodes = parseRules(info.css);
    if (info.constructed) nodes = nodes.filter(n => n.at !== 'import');
    // What must come first is dropped elsewhere
    let phase = 0;
    nodes = nodes.filter(n => {
      if (n.at === 'charset') return false;
      if (n.at === 'import') return phase === 0;
      if (n.at === 'namespace') { if (phase > 1) return false; phase = 1; return true; }
      if (!(n.at === 'layer' && n.body === null)) phase = 2;
      return true;
    });
    // Prefixes are needed to read selectors: they are known only once the holder has its rules
    own = new Holder(sheet, [], () => sheet, null, () => { info.edited = true; });
    holders.set(sheet, own);
    own.items = nodes.filter(n => n.at === 'namespace' && namespacesOf([n]).size).map(node => ({ node }));
    const known = own.namespaces;
    own.items = nodes.filter(n => (known && n.at === '' ? n.body !== null && !!styleSelectors(n.prelude, { namespaces: known }) : valid(n, own!))).map(node => ({ node }));
  }
  return own;
};
// The loaded sheet of an @import rule
function importOf(sheet: PageStyleSheet, item: Item): LoadedImport | null {
  const { imports } = sheets.get(sheet)!;
  const wanted = originalImports(sheet);
  return wanted.length === imports.length ? imports[wanted.indexOf(item)] ?? null : null;
}
const firstImports = new WeakMap<PageStyleSheet, Item[]>();
const originalImports = (sheet: PageStyleSheet): Item[] => { let own = firstImports.get(sheet); if (!own) firstImports.set(sheet, (own = topOf(sheet).items.filter(i => i.node.at === 'import'))); return own; };

// Arguments of a constructor that only the engine may give
const internal = new WeakSet<object>();
const engineOnly = (info: Partial<SheetInfo>) => { internal.add(info); return info; };
export class PageBaseSheet {
  get type(): string { return 'text/css'; }
  get href(): string | null { return infoOf(this).href; }
  get ownerNode(): MemoraElement | null { const { owner } = infoOf(this); return owner && currentSheet(owner) === this ? owner : null; }
  get parentStyleSheet(): PageStyleSheet | null { return infoOf(this).rule?.parentStyleSheet ?? null; }
  get title(): string | null { const i = infoOf(this); return (i.owner ? getAttr(i.owner, 'title') : i.title) || null; }
  get media(): PageMediaList {
    const i = infoOf(this);
    if (i.rule instanceof PageImportRule) return i.rule.media;
    const attr = attrMedia(i);
    if (!i.media || (i.owner && attr !== i.mediaAttr)) { i.mediaAttr = attr; i.media = make(this as any, PageMediaList as any, attr, bumpStyleSheetVersion) as PageMediaList; }
    return i.media;
  }
  set media(text: any) { this.media.mediaText = String(text); }
  get disabled(): boolean { return infoOf(this).disabled; }
  set disabled(value: boolean) { const i = infoOf(this); if (i.disabled !== !!value) { i.disabled = !!value; bumpStyleSheetVersion(); } }
}
export class PageStyleSheet extends PageBaseSheet {
  constructor(options?: { media?: any; disabled?: boolean; baseURL?: string } | null, own?: Partial<SheetInfo>) {
    super();
    const mine = own && internal.has(own) ? own : undefined;
    const info: SheetInfo = { css: '', href: null, imports: [], title: null, disabled: false, constructed: !mine, edited: false, ...mine };
    if (!mine) {
      info.document = (this as any)[REALM]?.document;
      if (options != null && typeof options !== 'object') throw new TypeError("Failed to construct 'CSSStyleSheet': The provided value is not of type 'CSSStyleSheetInit'.");
      if (options?.baseURL !== undefined) { try { info.base = new URL(String(options.baseURL), info.document?.URL).href; } catch { throw new DOMException("Failed to construct 'CSSStyleSheet': Constructed style sheets must have a valid base URL", 'NotAllowedError'); } }
      info.disabled = !!options?.disabled;
      const media = options?.media;
      if (media !== undefined) info.media = new PageMediaList(typeof media === 'object' && media !== null ? String(media.mediaText ?? '') : String(media), bumpStyleSheetVersion);
    }
    sheets.set(this, info);
    const state: SheetState = {
      base: info.base,
      source: info.css,
      get disabled() { return info.disabled; },
      get media() { return attrMedia(info) === info.mediaAttr || !info.owner ? info.media?.mediaText : undefined; },
      css: () => (info.edited ? topOf(this).items.map(i => nodeText(i.node)).join('\n') : info.css),
      // The same array until something changes: its rules are indexed by it
      nodes: () => { const own = holders.get(this); return own ? (info.edited || own.items.length !== baseNodes(this).length ? own.nodes : baseNodes(this)) : baseNodes(this); },
      imports: loaded => {
        const own = holders.get(this);
        if (!own || loaded !== info.imports || !loaded.length) return loaded;
        const wanted = originalImports(this);
        if (wanted.length !== loaded.length) return loaded;
        const now = own.items.flatMap(i => {
          const l = loaded[wanted.indexOf(i)];
          if (!l) return [];
          const object = info.changedImports?.get(l);
          const about = i.node === wanted[wanted.indexOf(i)].node ? undefined : readImport(i.node.prelude);
          const edited = object && sheets.get(object)!.edited;
          return edited || (about && about.media !== l.media) ? [{ media: about ? about.media : l.media, sheet: edited ? { css: holders.get(object!)!.items.map(x => nodeText(x.node)).join('\n'), imports: l.sheet.imports } : l.sheet }] : [l];
        });
        return now.length === loaded.length && now.every((l, i) => l === loaded[i]) ? loaded : now;
      },
    };
    setSheetState(this, state);
  }
  get ownerRule(): PageRule | null { return infoOf(this).rule ?? null; }
  get cssRules(): PageRuleList { return openTo(this, "read the 'cssRules' property").list; }
  get rules(): PageRuleList { return openTo(this, "read the 'rules' property").list; }
  insertRule(rule: string, index = 0): number {
    return openTo(this, "execute 'insertRule'").insert('CSSStyleSheet', String(rule), index);
  }
  deleteRule(index: number): void { openTo(this, "execute 'deleteRule'").remove('CSSStyleSheet', index); }
  addRule(selector = 'undefined', style = 'undefined', index?: number): number { const top = openTo(this, "execute 'addRule'"); top.insert('CSSStyleSheet', `${selector} { ${style} }`, index ?? top.items.length); return -1; }
  removeRule(index = 0): void { openTo(this, "execute 'removeRule'").remove('CSSStyleSheet', index); }
  replaceSync(css: string): void {
    const i = infoOf(this);
    if (!i.constructed) throw say('CSSStyleSheet', "execute 'replaceSync'", "Can't call replaceSync on non-constructed CSSStyleSheets.", 'NotAllowedError');
    replaceAll(this, String(css));
  }
  replace(css: string): Promise<this> {
    if (!infoOf(this).constructed) return Promise.reject(say('CSSStyleSheet', "execute 'replace'", "Can't call replace on non-constructed CSSStyleSheets.", 'NotAllowedError'));
    replaceAll(this, String(css));
    return Promise.resolve(this);
  }
}
// Rules of another site stay closed, unless it was asked for with crossorigin and so let the page read it
function openTo(sheet: PageStyleSheet, how: string): Holder {
  const { href, owner } = infoOf(sheet);
  if (href && owner && !hasAttr(owner, 'crossorigin') && !/^(data|blob):/i.test(href)) {
    let same = true;
    try { same = new URL(href).origin === new URL(owner.ownerDocument!.URL).origin; } catch { /* about:blank and the like */ }
    if (!same) throw say('CSSStyleSheet', how, 'Cannot access rules', 'SecurityError');
  }
  return topOf(sheet);
}
// For the engine itself, which uses the rules of every stylesheet
export const ruleTexts = (sheet: PageStyleSheet): string[] => [...topOf(sheet).list].map((r: any) => r.cssText as string);
const infoOf = (s: PageBaseSheet): SheetInfo => { const i = sheets.get(s as PageStyleSheet); if (!i) throw new TypeError('Illegal invocation'); return i; };
const attrMedia = (i: SheetInfo) => (i.owner ? getAttr(i.owner, 'media') ?? '' : '');
const read = new WeakMap<PageStyleSheet, RuleNode[]>();
const baseNodes = (s: PageStyleSheet): RuleNode[] => { let own = read.get(s); if (!own) read.set(s, (own = parseRules(sheets.get(s)!.css))); return own; };
function replaceAll(sheet: PageStyleSheet, css: string): void {
  const own = topOf(sheet);
  own.replace(parseRules(css).filter(n => n.at !== 'import' && n.at !== 'charset'));
}
export function sheetFor(el: MemoraElement, css: string, href: string | null, imports: LoadedImport[]): PageStyleSheet {
  return make(el, PageStyleSheet as any, null, engineOnly({ css, href, imports, owner: el, title: null, document: el.ownerDocument as MemoraDocument })) as PageStyleSheet;
}

// ---- document.styleSheets
const roots = new WeakMap<PageStyleSheetList, any>();
const sheetsIn = (list: PageStyleSheetList): PageStyleSheet[] => sheetElements(roots.get(list)).map((el: any) => el.sheet).filter(Boolean);
export class PageStyleSheetList {
  constructor(root: any) { roots.set(this, root); }
  get length(): number { return sheetsIn(this).length; }
  item(index: number): PageStyleSheet | null { return sheetsIn(this)[Number(index) >>> 0] ?? null; }
  [Symbol.iterator](): IterableIterator<PageStyleSheet> { return each(this); }
}
indexed(PageStyleSheetList);
const sheetLists = new WeakMap<object, PageStyleSheetList>();
export function sheetListOf(root: any): PageStyleSheetList {
  let own = sheetLists.get(root);
  if (!own) sheetLists.set(root, (own = make(root, PageStyleSheetList as any, root) as PageStyleSheetList));
  return own;
}

// ---- The CSS object
const need = (args: unknown[], name: string) => { if (!args.length) throw new TypeError(`Failed to execute '${name}' on 'CSS': 1 argument required, but only 0 present.`); };
export const cssFunctions = (doc: MemoraDocument) => ({
  escape(...args: unknown[]): string { need(args, 'escape'); return escapeIdent(`${args[0]}`); },
  supports(...args: unknown[]): boolean {
    need(args, 'supports');
    const text = `${args[0]}`;
    if (args.length > 1) return supportsDeclaration(text, `${args[1]}`);
    // A declaration works without its parentheses
    return supportsCondition(text) || supportsCondition(`(${text})`);
  },
  registerProperty(...args: unknown[]): void { need(args, 'registerProperty'); registerProperty(doc, args[0] as any); },
});

export const CSSOM_CLASSES: Record<string, Function> = {
  CSSStyleDeclaration: PageStyleDeclaration, StyleSheet: PageBaseSheet, CSSStyleSheet: PageStyleSheet, StyleSheetList: PageStyleSheetList, MediaList: PageMediaList, CSSRuleList: PageRuleList,
  CSSRule: PageRule, CSSGroupingRule: PageGroupingRule, CSSConditionRule: PageConditionRule, CSSStyleRule: PageStyleRule, CSSMediaRule: PageMediaRule, CSSSupportsRule: PageSupportsRule, CSSContainerRule: PageContainerRule,
  CSSImportRule: PageImportRule, CSSNamespaceRule: PageNamespaceRule, CSSFontFaceRule: PageFontFaceRule, CSSPageRule: PagePageRule, CSSMarginRule: PageMarginRule, CSSKeyframesRule: PageKeyframesRule, CSSKeyframeRule: PageKeyframeRule,
  CSSLayerBlockRule: PageLayerBlockRule, CSSLayerStatementRule: PageLayerStatementRule, CSSPropertyRule: PagePropertyRule, CSSCounterStyleRule: PageCounterStyleRule, CSSNestedDeclarations: PageNestedDeclarations, CSSScopeRule: PageScopeRule, CSSStartingStyleRule: PageStartingStyleRule,
};
// Arguments that must be there
const NEEDED: Record<string, number> = { getPropertyValue: 1, getPropertyPriority: 1, removeProperty: 1, item: 1, appendMedium: 1, deleteMedium: 1, insertRule: 1, deleteRule: 1, appendRule: 1, findRule: 1, replace: 1, replaceSync: 1 };
for (const [name, Class] of Object.entries(CSSOM_CLASSES)) {
  if (Class !== PageStyleSheet) Object.defineProperty(Class, 'length', { value: 0, configurable: true });
  for (const [key, d] of Object.entries(Object.getOwnPropertyDescriptors(Class.prototype))) {
    if (key === 'constructor') continue;
    const n = NEEDED[key], fn = d.value;
    if (n && typeof fn === 'function') d.value = Object.defineProperties(function (this: unknown, ...args: unknown[]) {
      if (args.length < n) throw new TypeError(`Failed to execute '${key}' on '${name}': ${n} argument required, but only ${args.length} present.`);
      return fn.apply(this, args);
    }, { name: { value: key }, length: { value: n } });
    Object.defineProperty(Class.prototype, key, { ...d, enumerable: true });
  }
  Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: name, configurable: true });
}
