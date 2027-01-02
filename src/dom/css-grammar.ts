import { escapeIdent, formatNumber, quote, splitTokens, type Token } from './css-syntax.js';
import { isColorName, specifiedColor } from './css-color.js';
import { isMath, kindOfUnit, parseMath, writeMath, writeUnit, type Kind } from './css-math.js';

// Value definition syntax of the CSS specifications ("<length> | auto"), compiled to a matcher that also writes the value
// the way browsers do.

type Node =
  | { k: 'word'; w: string } | { k: 'sign'; c: string } | { k: 'type'; name: string; positive: boolean }
  | { k: 'seq' | 'one' | 'all' | 'any'; items: Node[] } | { k: 'many'; item: Node; min: number; max: number; comma: boolean };

export const WIDE = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

// Functions whose arguments are colours, lengths and keywords, unlike var() or attr(), which keep them as written
const PLAIN_FUNCTIONS = /^(?:(?:-webkit-)?(?:repeating-)?(?:linear|radial|conic)-gradient|(?:-webkit-)?(?:image-set|cross-fade)|light-dark|color-mix|drop-shadow|rect|inset|xywh|circle|ellipse|polygon|minmax|repeat|fit-content|(?:matrix|translate|scale|rotate|skew)(?:3d|[xyz])?|matrix3d|perspective|blur|brightness|contrast|grayscale|hue-rotate|invert|opacity|saturate|sepia|cubic-bezier|steps|linear|ray|counters?|symbols|calc-size)$/;

export function writeToken(t: Token, hook?: (t: Token) => string | null, plain = true): string {
  const own = hook?.(t);
  if (own != null) return own;
  switch (t.t) {
    case 'ident': return plain ? escapeIdent(t.v) : escapeIdent(t.v);
    case 'hash': { const color = specifiedColor(t, writeToken); return color ?? `#${escapeIdent(t.v)}`; }
    case 'str': return quote(t.v);
    case 'url': return `url(${quote(t.v)})`;
    case 'num': return formatNumber(t.n!);
    case 'pct': return `${formatNumber(t.n!)}%`;
    case 'dim': return writeUnit(t.n!, t.unit!);
    case 'block': return `${t.v}${writeTokens(t.args!, hook)}${t.v === '(' ? ')' : t.v === '[' ? ']' : '}'}`;
    case 'fn': {
      if (isMath(t)) { const m = parseMath(t); if (m) return writeMath(m); }
      if (t.v !== 'color-mix' && t.v !== 'light-dark') { const color = specifiedColor(t, x => writeCall(x, hook)); if (color !== null) return color; }
      return writeCall(t, hook);
    }
    default: return t.v;
  }
}
function writeCall(t: Token, hook?: (t: Token) => string | null): string {
  return `${CASED[t.v] ?? t.v}(${writeTokens(t.args!, hook, PLAIN_FUNCTIONS.test(t.v))})`;
}
const CASED = Object.fromEntries(['translateX', 'translateY', 'translateZ', 'scaleX', 'scaleY', 'scaleZ', 'rotateX', 'rotateY', 'rotateZ', 'skewX', 'skewY'].map(n => [n.toLowerCase(), n]));
export function writeTokens(tokens: Token[], hook?: (t: Token) => string | null, lower = false): string {
  let out = '';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.t === 'delim' && t.v === ',') { out = `${out.trimEnd()}, `; if (tokens[i + 1]?.t === 'ws') i++; continue; }
    if (t.t === 'delim' && t.v === '/') { out = `${out.trimEnd()} / `; if (tokens[i + 1]?.t === 'ws') i++; continue; }
    out += t.t === 'ident' && lower && !hook?.(t) ? escapeIdent(t.v.toLowerCase()) : writeToken(t, hook);
  }
  return out;
}

// ---- Reading a definition
const defs = new Map<string, Node>();
function compile(text: string): Node {
  const words = text.match(/<[^>]+>|\|\||&&|\{\d+(?:,\d*)?\}|[|[\]*+?#/,]|[^\s|[\]*+?#{},/<>]+/g) ?? [];
  let i = 0;
  const unit = (): Node => {
    const w = words[i++];
    let node: Node;
    if (w === '[') { node = one(); i++; }
    else if (w[0] === '<') {
      const positive = w.endsWith('+>');
      const name = w.slice(1, positive ? -2 : -1);
      node = Object.hasOwn(DEFS, name) ? def(name) : { k: 'type', name, positive };
    } else if (w === '/' || w === ',') node = { k: 'sign', c: w };
    else node = { k: 'word', w: w.toLowerCase() };
    for (;;) {
      const m = words[i];
      if (m === '?') node = { k: 'many', item: node, min: 0, max: 1, comma: false };
      else if (m === '*') node = { k: 'many', item: node, min: 0, max: 99, comma: false };
      else if (m === '+') node = { k: 'many', item: node, min: 1, max: 99, comma: false };
      else if (m === '#') node = { k: 'many', item: node, min: 1, max: 999, comma: true };
      else if (m?.[0] === '{') { const [, a, b] = /\{(\d+)(,\d*)?\}/.exec(m)!; node = { k: 'many', item: node, min: Number(a), max: b === undefined ? Number(a) : b === ',' ? 99 : Number(b.slice(1)), comma: false }; }
      else return node;
      i++;
    }
  };
  const level = (k: 'seq' | 'all' | 'any' | 'one', sep: string | null, next: () => Node) => (): Node => {
    const items = [next()];
    while (i < words.length && words[i] !== ']' && (sep === null ? !/^(\||\|\||&&)$/.test(words[i]) : words[i] === sep)) { if (sep !== null) i++; items.push(next()); }
    return items.length === 1 ? items[0] : { k, items };
  };
  const one: () => Node = level('one', '|', level('any', '||', level('all', '&&', level('seq', null, unit))));
  return one();
}
function def(name: string): Node {
  let node = defs.get(name);
  if (!node) defs.set(name, (node = compile(DEFS[name])));
  return node;
}

const DEFS: Record<string, string> = {
  'line-width': '<length+> | thin | medium | thick',
  'line-style': 'none | hidden | dotted | dashed | solid | double | groove | ridge | inset | outset',
  'auto-size': '<length-percentage+> | auto | min-content | max-content | fit-content | -webkit-fill-available | -webkit-fit-content | -webkit-max-content | -webkit-min-content | stretch | intrinsic | min-intrinsic | <size-call>',
  'max-size': '<length-percentage+> | none | min-content | max-content | fit-content | -webkit-fill-available | -webkit-fit-content | -webkit-max-content | -webkit-min-content | stretch | <size-call>',
  'content-position': 'center | start | end | flex-start | flex-end',
  'self-position': 'center | start | end | self-start | self-end | flex-start | flex-end',
  baseline: '[ first | last ]? baseline',
  'content-distribution': 'space-between | space-around | space-evenly | stretch',
  ratio: '<number+> [ / <number+> ]?',
  shadow: '<color>? && [ <length>{2} <length+>? <length>? ] && inset?',
  'text-shadow-one': '<color>? && [ <length>{2} <length+>? ]',
  visual: 'border-box | padding-box | content-box',
  'mask-box': 'border-box | padding-box | content-box | margin-box | fill-box | stroke-box | view-box',
  'repeat-one': 'repeat | space | round | no-repeat',
  'repeat-style': 'repeat-x | repeat-y | <repeat-one>{1,2}',
  'bg-size': '[ <length-percentage+> | auto ]{1,2} | cover | contain',
  'x-side': '<length-percentage> | center | [ left | right | x-start | x-end ] <length-percentage>?',
  'y-side': '<length-percentage> | center | [ top | bottom | y-start | y-end ] <length-percentage>?',
  shape: '<shape-call>',
  'grid-line': 'auto | [ span && [ <integer> || <custom-ident> ] ] | [ <integer> && <custom-ident>? ] | <custom-ident>',
  'track-breadth': '<length-percentage+> | <flex+> | min-content | max-content | auto',
  'track-size': '<track-breadth> | <track-call>',
  'track-list': '[ <line-names>? [ <track-size> | <repeat-call> ] ]+ <line-names>?',
  'family-name': '<string> | <custom-ident>+',
  'counter-one': '<custom-ident> <integer>?',
  'content-item': '<string> | <image> | <content-call> | open-quote | close-quote | no-open-quote | no-close-quote',
  'timeline-range': '[ normal | cover | contain | entry | exit | entry-crossing | exit-crossing | <length-percentage> ] <length-percentage>?',
  'font-weight-value': 'normal | bold | bolder | lighter | <font-number>',
};

// ---- Terminals: the text of a token, or null
const hasKinds = (t: Token, ...allowed: Kind[]): string | null => {
  const m = isMath(t) ? parseMath(t) : null;
  return m && [...m.kinds].every(k => allowed.includes(k)) ? writeMath(m) : null;
};
const amount = (kind: Kind) => (t: Token, positive: boolean): string | null => {
  if (t.t === 'dim' && kindOfUnit(t.unit!) === kind) return positive && t.n! < 0 ? null : writeUnit(t.n!, t.unit!);
  return hasKinds(t, kind);
};
const length = (t: Token, positive: boolean): string | null => (t.t === 'num' && t.n === 0 ? '0px' : amount('length')(t, positive));
const percentage = (t: Token, positive: boolean): string | null => (t.t === 'pct' ? (positive && t.n! < 0 ? null : `${formatNumber(t.n!)}%`) : hasKinds(t, 'percent'));
const ident = (t: Token): string | null => (t.t === 'ident' && !WIDE.has(t.v.toLowerCase()) && t.v.toLowerCase() !== 'default' ? escapeIdent(t.v) : null);
const call = (names: RegExp) => (t: Token): string | null => (t.t === 'fn' && names.test(t.v) && t.args!.length ? writeToken(t) : null);
const IMAGE = /^(?:(?:-webkit-)?(?:repeating-)?(?:linear|radial|conic)-gradient|-webkit-gradient|(?:-webkit-)?(?:image-set|cross-fade)|paint)$/;
function gradient(t: Token): string | null {
  if (t.t !== 'fn' || !IMAGE.test(t.v) || !t.args!.length) return null;
  if (t.v.endsWith('gradient') && t.v !== '-webkit-gradient' && splitTokens(t.args!).some(p => !p.length)) return null;
  // Colour names inside have no case; stops are written with their colours made uniform
  return writeToken(t);
}
const TYPES: Record<string, (t: Token, positive: boolean) => string | null> = {
  length,
  percentage,
  'length-percentage': (t, positive) => length(t, positive) ?? percentage(t, positive) ?? hasKinds(t, 'length', 'percent'),
  number: (t, positive) => (t.t === 'num' ? (positive && t.n! < 0 ? null : formatNumber(t.n!)) : hasKinds(t, 'number')),
  'number-percentage': (t, positive) => TYPES.number(t, positive) ?? percentage(t, positive),
  integer: (t, positive) => (t.t === 'num' ? (t.int && !(positive && t.n! < 0) ? formatNumber(Math.max(-2147483648, Math.min(2147483647, t.n!))) : null) : hasKinds(t, 'number')),
  'font-number': t => (t.t === 'num' ? (t.n! >= 1 && t.n! <= 1000 ? formatNumber(t.n!) : null) : hasKinds(t, 'number')),
  zero: t => (t.t === 'num' && t.n === 0 ? '0' : null),
  angle: amount('angle'), time: amount('time'), flex: amount('flex'), resolution: amount('resolution'),
  string: t => (t.t === 'str' ? quote(t.v) : null),
  url: t => (t.t === 'url' ? writeToken(t) : null),
  'custom-ident': ident,
  'dashed-ident': t => (t.t === 'ident' && t.v.startsWith('--') ? escapeIdent(t.v) : null),
  color: t => specifiedColor(t, writeToken),
  image: t => (t.t === 'url' ? writeToken(t) : gradient(t)),
  'line-names': t => (t.t === 'block' && t.v === '[' && t.args!.every(a => a.t === 'ws' || ident(a) !== null) ? `[${t.args!.filter(a => a.t !== 'ws').map(a => escapeIdent(a.v)).join(' ')}]` : null),
  'size-call': call(/^(?:fit-content|calc-size|anchor-size)$/),
  'anchor-call': call(/^anchor(?:-size)?$/),
  'track-call': call(/^(?:minmax|fit-content)$/), 'repeat-call': call(/^repeat$/),
  'shape-call': call(/^(?:inset|xywh|rect|circle|ellipse|polygon|path|shape)$/), 'ray-call': call(/^ray$/), 'rect-call': call(/^rect$/),
  transform: call(/^(?:matrix(?:3d)?|(?:translate|scale|rotate)(?:3d|[xyz])?|skew[xy]?|perspective)$/i),
  'filter-one': t => (t.t === 'url' ? writeToken(t) : t.t === 'fn' && /^(?:blur|brightness|contrast|drop-shadow|grayscale|hue-rotate|invert|opacity|saturate|sepia)$/.test(t.v) ? writeToken(t) : null),
  easing: t => (t.t === 'ident' && /^(?:linear|ease|ease-in|ease-out|ease-in-out|step-start|step-end)$/i.test(t.v) ? t.v.toLowerCase() : call(/^(?:cubic-bezier|steps|linear)$/)(t)),
  'content-call': t => (t.t === 'fn' && t.v === 'attr' && t.args!.length ? `attr(${rawText(t.args!)})` : counter(t)),
  'counter-style': t => ident(t)?.toLowerCase().replace(/^none$/, '') || call(/^symbols$/)(t),
  'timeline-call': call(/^(?:scroll|view)$/), 'variant-call': call(/^(?:stylistic|styleset|character-variant|swash|ornaments|annotation)$/),
  'symbol-call': call(/^symbols$/), 'fit-call': call(/^fit-content$/), 'palette-call': call(/^palette-mix$/),
  'unicode-range': () => null,
};
const rawText = (tokens: Token[]) => tokens.map(t => (t.t === 'ws' ? ' ' : writeToken(t))).join('');
// The default style of a counter is left out
function counter(t: Token): string | null {
  if (t.t !== 'fn' || !/^counters?$/.test(t.v)) return null;
  const parts = splitTokens(t.args!);
  const least = t.v === 'counter' ? 1 : 2;
  if (parts.length < least || parts.length > least + 1 || parts.some(p => p.length !== 1)) return null;
  const texts = parts.map(p => writeToken(p[0]));
  if (texts[least]?.toLowerCase() === 'decimal') texts.pop();
  return `${t.v}(${texts.join(', ')})`;
}

// ---- Matching
type Next = (i: number, out: string[]) => boolean;
const SIDE = /^(left|right|top|bottom|center)$/;
// <position>: always written with both axes
function positions(tokens: Token[], i: number): Array<[number, string]> {
  const words: string[] = [];
  for (let j = i; j < tokens.length && words.length < 4; j++) {
    const w = tokens[j].t === 'ident' ? (SIDE.test(tokens[j].v.toLowerCase()) ? tokens[j].v.toLowerCase() : null) : TYPES['length-percentage'](tokens[j], false);
    if (w === null) break;
    words.push(w);
  }
  const out: Array<[number, string]> = [];
  for (let n = words.length; n > 0; n--) { const text = positionOf(words.slice(0, n)); if (text) out.push([n, text]); }
  return out;
}
export function positionOf(w: string[]): string | null {
  const h = (x: string) => x === 'left' || x === 'right', v = (x: string) => x === 'top' || x === 'bottom', side = (x: string) => h(x) || v(x);
  if (w.length === 1) return v(w[0]) ? `center ${w[0]}` : `${w[0]} center`;
  if (w.length === 2) {
    const [a, b] = w;
    if ((v(a) && (h(b) || b === 'center')) || (a === 'center' && h(b))) return `${b} ${a}`;
    return v(a) || h(b) ? null : `${a} ${b}`;
  }
  // `right 10px bottom 5px`, and with one offset left out
  const parts: string[][] = [];
  for (let i = 0; i < w.length; i++) {
    if (side(w[i]) && w[i + 1] !== undefined && !SIDE.test(w[i + 1])) { parts.push([w[i], w[i + 1]]); i++; } else if (SIDE.test(w[i])) parts.push([w[i]]); else return null;
  }
  if (parts.length !== 2) return null;
  const vertical = (p: string[]) => v(p[0]), across = (p: string[]) => h(p[0]);
  if (vertical(parts[0]) || across(parts[1])) parts.reverse();
  return vertical(parts[0]) || across(parts[1]) ? null : parts.map(p => p.join(' ')).join(' ');
}

function match(node: Node, tokens: Token[], i: number, out: string[], next: Next): boolean {
  const t = tokens[i];
  switch (node.k) {
    case 'word': return t?.t === 'ident' && t.v.toLowerCase() === node.w && next(i + 1, [...out, node.w]);
    case 'sign': return t?.t === 'delim' && t.v === node.c && next(i + 1, [...out, node.c]);
    case 'type': {
      if (!t) return false;
      if (node.name === 'position') return positions(tokens, i).some(([n, text]) => next(i + n, [...out, text]));
      const text = TYPES[node.name](t, node.positive);
      return text !== null && next(i + 1, [...out, text]);
    }
    case 'seq': {
      const step = (k: number, j: number, o: string[]): boolean => (k === node.items.length ? next(j, o) : match(node.items[k], tokens, j, o, (m, p) => step(k + 1, m, p)));
      return step(0, i, out);
    }
    case 'one': return node.items.some(item => match(item, tokens, i, out, next));
    case 'all': case 'any': {
      const slots: Array<string[] | undefined> = new Array(node.items.length);
      const step = (j: number): boolean => {
        for (let k = 0; k < slots.length; k++) {
          if (slots[k]) continue;
          if (match(node.items[k], tokens, j, [], (m, p) => { if (m === j) return false; slots[k] = p; const ok = step(m); if (!ok) slots[k] = undefined; return ok; })) return true;
        }
        const done = node.k === 'any' ? slots.some(Boolean) : slots.every((s, k) => s || optional(node.items[k]));
        return done && next(j, [...out, ...slots.flatMap(s => s ?? [])]);
      };
      return step(i);
    }
    case 'many': {
      const step = (n: number, j: number, o: string[]): boolean => {
        if (n < node.max) {
          let from = j, text = o;
          if (node.comma && n) { if (tokens[j]?.t !== 'delim' || tokens[j].v !== ',') return n >= node.min && next(j, o); from++; text = [...o, ',']; }
          if (match(node.item, tokens, from, text, (m, p) => m > from && step(n + 1, m, p))) return true;
        }
        return n >= node.min && next(j, o);
      };
      return step(0, i, out);
    }
  }
}
const optional = (node: Node): boolean => node.k === 'many' && node.min === 0;

export const joinWords = (words: string[]): string => words.reduce((s, w) => (w === ',' ? `${s},` : s ? `${s} ${w}` : w), '');

const compiled = new Map<string, Node>();
const grammar = (text: string): Node => { let node = compiled.get(text); if (!node) compiled.set(text, (node = compile(text))); return node; };

// The value as browsers write it, when all of the tokens (without spaces) fit the definition
export function matchAll(syntax: string, tokens: Token[]): string | null {
  let found: string | null = null;
  match(grammar(syntax), tokens, 0, [], (i, out) => { if (i !== tokens.length) return false; found = joinWords(out); return true; });
  return found;
}
// Matches from `i` on, any number of tokens
export function matchSome(syntax: string, tokens: Token[], i: number, next: (i: number, text: string) => boolean): boolean {
  return match(grammar(syntax), tokens, i, [], (j, out) => next(j, joinWords(out)));
}
export { isColorName };
