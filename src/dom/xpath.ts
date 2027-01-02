import { MemoraNode, MemoraElement, MemoraTextNode, MemoraCommentNode, isElement, isText } from './node.js';

// XPath 1.0. Two users: locators and WebDriver, which are lenient (some XPath 2 functions, SVG elements by their plain
// name, any Unicode space), and page code (document.evaluate, see xpath-api.ts), where an expression means exactly what it
// means in a browser.

type Attr = { attr: true; name: string; value: string; owner: MemoraElement };
type XNode = MemoraNode | Attr;
export type XPathValue = XNode[] | string | number | boolean;

type Value = XPathValue;

// Rules of page code
export interface XPathRules {
  namespaceOf(prefix: string): string | null;
  isForeign(el: MemoraElement): boolean;
  // Whether the case of a name counts: not for HTML elements of an HTML document
  isExact(el: MemoraElement): boolean;
}

type Test = { kind: 'name'; name: string; raw: string; ns?: string } | { kind: 'ns'; ns: string } | { kind: 'pi' } | { kind: 'any' } | { kind: 'text' } | { kind: 'node' } | { kind: 'comment' };
type Step = { axis: string; test: Test; preds: Expr[] };
type Expr =
  | { t: 'path'; absolute: boolean; steps: Step[]; filter?: Expr }
  | { t: 'bin'; op: string; l: Expr; r: Expr }
  | { t: 'neg'; e: Expr }
  | { t: 'lit'; v: string }
  | { t: 'num'; v: number }
  | { t: 'fn'; name: string; args: Expr[] }
  | { t: 'union'; parts: Expr[] }
  | { t: 'filter'; e: Expr; preds: Expr[] };

// Two kinds of failure in a browser: an expression that cannot be read, and one that asks a string for its nodes
export class XPathError extends Error {}
export class NamespaceXPathError extends XPathError {}

const AXES = new Set([
  'child', 'descendant', 'descendant-or-self', 'parent', 'ancestor', 'ancestor-or-self',
  'following-sibling', 'preceding-sibling', 'following', 'preceding', 'self', 'attribute', 'namespace',
]);
const NODE_TYPES = ['text', 'node', 'comment', 'processing-instruction'];

// [fewest, most] arguments
const FUNCTIONS: Record<string, [number, number]> = {
  position: [0, 0], last: [0, 0], count: [1, 1], id: [1, 1], 'local-name': [0, 1], 'namespace-uri': [0, 1], name: [0, 1],
  string: [0, 1], concat: [2, Infinity], 'starts-with': [2, 2], contains: [2, 2], 'substring-before': [2, 2], 'substring-after': [2, 2],
  substring: [2, 3], 'string-length': [0, 1], 'normalize-space': [0, 1], translate: [3, 3],
  boolean: [1, 1], not: [1, 1], true: [0, 0], false: [0, 0], lang: [1, 1],
  number: [0, 1], sum: [1, 1], floor: [1, 1], ceiling: [1, 1], round: [1, 1],
};
const XPATH2_FUNCTIONS: Record<string, [number, number]> = { 'ends-with': [2, 2], 'lower-case': [1, 1], 'upper-case': [1, 1] };

function tokenize(src: string): string[] {
  const tokens: string[] = [];
  const re = /\s*(\/\/|\/|\[|\]|\(|\)|@|,|\||!=|<=|>=|=|<|>|::|\.\.|\.(?!\d)|\*|\+|-|"[^"]*"|'[^']*'|\d+(?:\.\d*)?|\.\d+|[\p{L}_][\p{L}\p{N}\p{M}\u00b7_.-]*(?::(?:\*|[\p{L}_][\p{L}\p{N}\p{M}\u00b7_.-]*))?|\$[\w:-]+)\s*/uy;
  let pos = 0;
  while (pos < src.length) {
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) {
      if (/^\s+$/.test(src.slice(pos))) break;
      throw new XPathError(`Unexpected character at ${pos} in "${src}"`);
    }
    tokens.push(m[1]);
    pos = re.lastIndex;
  }
  return tokens;
}

class Parser {
  private i = 0;
  constructor(private tokens: string[], private rules?: XPathRules) {}

  private peek(offset = 0): string | undefined { return this.tokens[this.i + offset]; }
  private next(): string { return this.tokens[this.i++]; }
  private expect(tok: string): void {
    const got = this.next();
    if (got !== tok) throw new XPathError(`Expected "${tok}" but found "${got ?? 'end'}"`);
  }

  parse(): Expr {
    const e = this.orExpr();
    if (this.i < this.tokens.length) throw new XPathError(`Unexpected token "${this.peek()}"`);
    return e;
  }

  private orExpr(): Expr {
    let l = this.andExpr();
    while (this.peek() === 'or') { this.next(); l = { t: 'bin', op: 'or', l, r: this.andExpr() }; }
    return l;
  }
  private andExpr(): Expr {
    let l = this.eqExpr();
    while (this.peek() === 'and') { this.next(); l = { t: 'bin', op: 'and', l, r: this.eqExpr() }; }
    return l;
  }
  private eqExpr(): Expr {
    let l = this.relExpr();
    while (this.peek() === '=' || this.peek() === '!=') { const op = this.next(); l = { t: 'bin', op, l, r: this.relExpr() }; }
    return l;
  }
  private relExpr(): Expr {
    let l = this.addExpr();
    while (['<', '>', '<=', '>='].includes(this.peek() || '')) { const op = this.next(); l = { t: 'bin', op, l, r: this.addExpr() }; }
    return l;
  }
  private addExpr(): Expr {
    let l = this.mulExpr();
    while (this.peek() === '+' || this.peek() === '-') { const op = this.next(); l = { t: 'bin', op, l, r: this.mulExpr() }; }
    return l;
  }
  private mulExpr(): Expr {
    let l = this.unaryExpr();
    while (['*', 'div', 'mod'].includes(this.peek() || '')) { const op = this.next(); l = { t: 'bin', op, l, r: this.unaryExpr() }; }
    return l;
  }
  private unaryExpr(): Expr {
    if (this.peek() === '-') { this.next(); return { t: 'neg', e: this.unaryExpr() }; }
    return this.unionExpr();
  }
  private unionExpr(): Expr {
    const first = this.pathExpr();
    if (this.peek() !== '|') return first;
    const parts = [first];
    while (this.peek() === '|') { this.next(); parts.push(this.pathExpr()); }
    return { t: 'union', parts };
  }

  private isPrimaryStart(): boolean {
    const tok = this.peek();
    if (!tok) return false;
    if (tok === '(' || (this.rules && tok.startsWith('$')) || tok.startsWith('"') || tok.startsWith("'") || /^\.?\d/.test(tok)) return true;
    return NAME.test(tok) && this.peek(1) === '(' && !NODE_TYPES.includes(tok);
  }

  private pathExpr(): Expr {
    if (this.isPrimaryStart()) {
      const primary = this.primary();
      const preds: Expr[] = [];
      while (this.peek() === '[') preds.push(this.predicate());
      let filter: Expr = primary;
      if (preds.length) filter = { t: 'filter', e: primary, preds };
      if (this.peek() === '/' || this.peek() === '//') {
        const steps = this.relativeSteps(true);
        return { t: 'path', absolute: false, steps, filter };
      }
      return filter;
    }
    if (this.peek() === '/' || this.peek() === '//') {
      if (this.peek() === '/' && !this.stepStarts(1)) { this.next(); return { t: 'path', absolute: true, steps: [] }; }
      return { t: 'path', absolute: true, steps: this.relativeSteps(true) };
    }
    return { t: 'path', absolute: false, steps: this.relativeSteps(false) };
  }

  private stepStarts(offset: number): boolean {
    const tok = this.peek(offset);
    return !!tok && (tok === '.' || tok === '..' || tok === '@' || tok === '*' || NAME.test(tok));
  }

  private relativeSteps(leadingSep: boolean): Step[] {
    const steps: Step[] = [];
    if (!leadingSep) steps.push(this.step());
    while (this.peek() === '/' || this.peek() === '//') {
      if (this.next() === '//') steps.push({ axis: 'descendant-or-self', test: { kind: 'node' }, preds: [] });
      steps.push(this.step());
    }
    return steps;
  }

  private step(): Step {
    const tok = this.peek();
    if (tok === '.') { this.next(); return { axis: 'self', test: { kind: 'node' }, preds: [] }; }
    if (tok === '..') { this.next(); return { axis: 'parent', test: { kind: 'node' }, preds: [] }; }
    let axis = 'child';
    if (tok === '@') { this.next(); axis = 'attribute'; }
    else if (tok && AXES.has(tok) && this.peek(1) === '::') { axis = this.next(); this.next(); }
    const test = this.nodeTest();
    const preds: Expr[] = [];
    while (this.peek() === '[') preds.push(this.predicate());
    return { axis, test, preds };
  }

  private nodeTest(): Test {
    const tok = this.next();
    if (!tok) throw new XPathError('Unexpected end of expression');
    if (tok === '*') return { kind: 'any' };
    if (this.peek() === '(' && NODE_TYPES.includes(tok)) {
      this.next();
      if (tok === 'processing-instruction' && /^["']/.test(this.peek() ?? '')) this.next();
      this.expect(')');
      return { kind: tok === 'processing-instruction' ? 'pi' : tok as 'text' | 'comment' | 'node' };
    }
    if (!NAME.test(tok)) throw new XPathError(`Invalid node test "${tok}"`);
    const [prefix, local] = tok.includes(':') ? tok.split(':') : [undefined, tok];
    const ns = prefix && this.rules ? this.rules.namespaceOf(prefix) : undefined;
    if (ns === null) throw new NamespaceXPathError(`Unknown namespace prefix "${prefix}"`);
    if (local === '*') return ns === undefined ? { kind: 'any' } : { kind: 'ns', ns };
    return { kind: 'name', name: local.toLowerCase(), raw: local, ns };
  }

  private predicate(): Expr {
    this.expect('[');
    const e = this.orExpr();
    this.expect(']');
    return e;
  }

  private primary(): Expr {
    const tok = this.next();
    if (tok === '(') { const e = this.orExpr(); this.expect(')'); return e; }
    if (tok.startsWith('"') || tok.startsWith("'")) return { t: 'lit', v: tok.slice(1, -1) };
    if (/^\.?\d/.test(tok)) return { t: 'num', v: parseFloat(tok) };
    // Pages cannot set variables. Browsers read them as an empty string
    if (this.rules && tok.startsWith('$')) return { t: 'lit', v: '' };
    const arity = Object.hasOwn(FUNCTIONS, tok) ? FUNCTIONS[tok] : !this.rules && Object.hasOwn(XPATH2_FUNCTIONS, tok) ? XPATH2_FUNCTIONS[tok] : undefined;
    if (!arity) throw new XPathError(`Unsupported XPath function "${tok}()"`);
    this.expect('(');
    const args: Expr[] = [];
    if (this.peek() !== ')') {
      args.push(this.orExpr());
      while (this.peek() === ',') { this.next(); args.push(this.orExpr()); }
    }
    this.expect(')');
    if (args.length < arity[0] || args.length > arity[1]) throw new XPathError(`Wrong number of arguments for "${tok}()"`);
    return { t: 'fn', name: tok, args };
  }
}

const NAME = /^[\p{L}_]/u;
const HTML_NS = 'http://www.w3.org/1999/xhtml';

function isAttr(n: XNode): n is Attr { return (n as Attr).attr === true; }
function isRealElement(n: MemoraNode): n is MemoraElement {
  return isElement(n) && !n.localName.startsWith('#');
}

function stringValue(n: XNode): string {
  if (isAttr(n)) return n.value;
  return n.textContent;
}

function toStr(v: Value): string {
  if (Array.isArray(v)) return v.length ? stringValue(v[0]) : '';
  // No exponents: 1e21 and 1e-7 are written out
  if (typeof v === 'number' && Number.isFinite(v) && /e/.test(String(v))) {
    if (Math.abs(v) >= 1) return BigInt(v).toString();
    const [digits, exponent] = String(Math.abs(v)).split('e-');
    return `${v < 0 ? '-' : ''}0.${'0'.repeat(Number(exponent) - 1)}${digits.replace('.', '')}`;
  }
  return Object.is(v, -0) ? '0' : String(v);
}
function toNum(v: Value): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const s = toStr(v).trim();
  return /^-?(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : NaN;
}
function toBool(v: Value): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'number') return v !== 0 && !isNaN(v);
  if (typeof v === 'string') return v.length > 0;
  return v;
}

function children(n: XNode): MemoraNode[] {
  return isAttr(n) ? [] : n._kids;
}
function parentOf(n: XNode): MemoraNode | null {
  return isAttr(n) ? n.owner : n.parentNode;
}
function descendants(n: XNode, out: MemoraNode[]): void {
  for (const c of children(n)) { out.push(c); descendants(c, out); }
}
function append<T>(out: T[], more: T[]): void { for (const n of more) out.push(n); }

// Nodes of an axis, nearest first
function axisNodes(n: XNode, axis: string): XNode[] {
  switch (axis) {
    case 'child': return children(n);
    case 'self': return [n];
    case 'parent': { const p = parentOf(n); return p ? [p] : []; }
    case 'descendant': { const out: MemoraNode[] = []; descendants(n, out); return out; }
    case 'descendant-or-self': { const out: XNode[] = [n]; descendants(n, out as MemoraNode[]); return out; }
    case 'ancestor':
    case 'ancestor-or-self': {
      const out: XNode[] = axis === 'ancestor-or-self' ? [n] : [];
      let p = parentOf(n);
      while (p) { out.push(p); p = p.parentNode; }
      return out;
    }
    case 'following-sibling':
    case 'preceding-sibling': {
      if (isAttr(n) || !n.parentNode) return [];
      const sibs = n.parentNode._kids;
      const idx = sibs.indexOf(n);
      return axis === 'following-sibling' ? sibs.slice(idx + 1) : sibs.slice(0, idx).reverse();
    }
    case 'following': {
      const out: MemoraNode[] = [];
      let cur: XNode | null = n;
      if (isAttr(n)) { descendants(n.owner, out); cur = n.owner; }
      while (cur && !isAttr(cur) && cur.parentNode) {
        const sibs: MemoraNode[] = cur.parentNode._kids;
        for (const s of sibs.slice(sibs.indexOf(cur) + 1)) { out.push(s); descendants(s, out); }
        cur = cur.parentNode;
      }
      return out;
    }
    case 'preceding': {
      const out: MemoraNode[] = [];
      let cur: XNode | null = isAttr(n) ? n.owner : n;
      while (cur && !isAttr(cur) && cur.parentNode) {
        const sibs: MemoraNode[] = cur.parentNode._kids;
        for (const s of sibs.slice(0, sibs.indexOf(cur)).reverse()) {
          const sub: MemoraNode[] = []; descendants(s, sub);
          append(out, sub.reverse());
          out.push(s);
        }
        cur = cur.parentNode;
      }
      return out;
    }
    case 'attribute': {
      if (isAttr(n) || !(isElement(n))) return [];
      return Array.from(n.attributeMap.entries()).map(([name, value]) => ({ attr: true as const, name, value, owner: n }));
    }
    case 'namespace': return [];
    default:
      throw new XPathError(`Unsupported axis "${axis}"`);
  }
}

const inNamespace = (a: Attr, ns: string, local: string): boolean => { const q = a.owner._attrNs?.get(a.name); return q?.ns === ns && q.local === local; };
function matchesTest(n: XNode, test: Test, axis: string, rules?: XPathRules): boolean {
  if (axis === 'attribute') {
    if (!isAttr(n)) return false;
    return test.kind === 'any' || test.kind === 'node' || (test.kind === 'name' && (test.ns ? inNamespace(n, test.ns, test.raw) : n.name === test.name || n.name === test.raw));
  }
  if (isAttr(n)) return test.kind === 'node';
  switch (test.kind) {
    case 'node': return true;
    case 'any': return isRealElement(n);
    case 'text': return isText(n);
    case 'comment': return n instanceof MemoraCommentNode;
    case 'pi': return false;
    case 'ns': return isRealElement(n) && n.namespaceURI === test.ns;
    // For page code a name without a prefix is that of an HTML element
    case 'name': return isRealElement(n) && n.localName === (rules && (rules.isExact(n)) ? test.raw : test.name) && (!rules || (test.ns ? n.namespaceURI === test.ns : !rules.isForeign(n)));
  }
}

const REVERSE_AXES = new Set(['ancestor', 'ancestor-or-self', 'preceding', 'preceding-sibling']);

class Evaluator {
  private order: Map<MemoraNode, number> | null = null;

  private readonly attrs = new Map<MemoraElement, Map<string, Attr>>();
  constructor(private root: MemoraNode, private rules?: XPathRules) {}

  // One object per attribute: the same node may be found twice
  private same(n: XNode): XNode {
    if (!isAttr(n)) return n;
    let own = this.attrs.get(n.owner);
    if (!own) this.attrs.set(n.owner, (own = new Map()));
    const known = own.get(n.name);
    if (!known) own.set(n.name, n);
    return known ?? n;
  }

  private space(s: string): string { return this.rules ? s.replace(/[ \t\r\n]+/g, ' ').replace(/^ | $/g, '') : s.replace(/\s+/g, ' ').trim(); }

  // Browsers count UTF-16 units
  private chars(s: string): string[] { return this.rules ? s.split('') : Array.from(s); }

  private docOrder(nodes: XNode[]): XNode[] {
    if (nodes.length < 2) return nodes;
    if (!this.order) {
      this.order = new Map();
      let i = 0;
      const walk = (n: MemoraNode) => { this.order!.set(n, i++); n._kids.forEach(walk); };
      walk(this.root);
    }
    const key = (n: XNode) => isAttr(n) ? (this.order!.get(n.owner) ?? 0) + 0.5 : (this.order!.get(n) ?? 0);
    const unique = Array.from(new Set(nodes.map(n => this.same(n))));
    return unique.sort((a, b) => key(a) - key(b));
  }

  eval(e: Expr, ctx: XNode, pos: number, size: number): Value {
    switch (e.t) {
      case 'lit': return e.v;
      case 'num': return e.v;
      case 'neg': return -toNum(this.eval(e.e, ctx, pos, size));
      case 'union': {
        const all: XNode[] = [];
        for (const p of e.parts) {
          const v = this.eval(p, ctx, pos, size);
          if (!Array.isArray(v)) throw new XPathError('Union operands must be node-sets');
          append(all, v);
        }
        return this.docOrder(all);
      }
      case 'path': {
        let nodes: XNode[];
        if (e.filter) {
          const v = this.eval(e.filter, ctx, pos, size);
          if (!Array.isArray(v)) {
            if (e.steps.length) throw new XPathError('Path step applied to a non-node-set');
            return v;
          }
          nodes = v;
        } else {
          nodes = [e.absolute ? this.root : ctx];
        }
        for (const step of e.steps) {
          const out: XNode[] = [];
          for (const n of nodes) {
            const candidates = axisNodes(n, step.axis).filter(c => matchesTest(c, step.test, step.axis, this.rules));
            append(out, this.applyPreds(candidates, step.preds));
          }
          nodes = (e.steps.length > 1 || REVERSE_AXES.has(step.axis) || nodes.length > 1) ? this.docOrder(out) : out;
        }
        return nodes;
      }
      case 'bin': {
        if (e.op === 'or') return toBool(this.eval(e.l, ctx, pos, size)) || toBool(this.eval(e.r, ctx, pos, size));
        if (e.op === 'and') return toBool(this.eval(e.l, ctx, pos, size)) && toBool(this.eval(e.r, ctx, pos, size));
        const l = this.eval(e.l, ctx, pos, size);
        const r = this.eval(e.r, ctx, pos, size);
        if (e.op === '+') return toNum(l) + toNum(r);
        if (e.op === '-') return toNum(l) - toNum(r);
        if (e.op === '*') return toNum(l) * toNum(r);
        if (e.op === 'div') return toNum(l) / toNum(r);
        if (e.op === 'mod') return toNum(l) % toNum(r);
        return compare(e.op, l, r);
      }
      case 'filter': {
        const v = this.eval(e.e, ctx, pos, size);
        if (!Array.isArray(v)) throw new XPathError('Predicates can only filter node-sets');
        return this.applyPreds(v, e.preds);
      }
      case 'fn': return this.call(e.name, e.args, ctx, pos, size);
    }
  }

  private applyPreds(nodes: XNode[], preds: Expr[]): XNode[] {
    for (const pred of preds) {
      const total = nodes.length;
      nodes = nodes.filter((c, i) => {
        const v = this.eval(pred, c, i + 1, total);
        return typeof v === 'number' ? v === i + 1 : toBool(v);
      });
    }
    return nodes;
  }

  private call(name: string, args: Expr[], ctx: XNode, pos: number, size: number): Value {
    const arg = (i: number) => this.eval(args[i], ctx, pos, size);
    const strArg = (i: number) => (args.length > i ? toStr(arg(i)) : stringValue(ctx));
    const nodes = (v: Value): XNode[] => { if (!Array.isArray(v)) throw new XPathError(`${name}() needs a node-set`); return v; };
    switch (name) {
      case 'position': return pos;
      case 'last': return size;
      case 'count': return nodes(arg(0)).length;
      case 'not': return !toBool(arg(0));
      case 'true': return true;
      case 'false': return false;
      case 'boolean': return toBool(arg(0));
      case 'number': return args.length ? toNum(arg(0)) : toNum(stringValue(ctx));
      case 'string': return strArg(0);
      case 'contains': return toStr(arg(0)).includes(toStr(arg(1)));
      case 'starts-with': return toStr(arg(0)).startsWith(toStr(arg(1)));
      case 'ends-with': return toStr(arg(0)).endsWith(toStr(arg(1)));
      case 'normalize-space': return this.space(strArg(0));
      case 'string-length': return (this.rules ? strArg(0) : Array.from(strArg(0))).length;
      case 'concat': return args.map((_, i) => toStr(arg(i))).join('');
      case 'substring-before': { const s = toStr(arg(0)); const i = s.indexOf(toStr(arg(1))); return i < 0 ? '' : s.slice(0, i); }
      case 'substring-after': { const s = toStr(arg(0)); const t = toStr(arg(1)); const i = s.indexOf(t); return i < 0 ? '' : s.slice(i + t.length); }
      case 'substring': {
        const s = toStr(arg(0));
        const start = Math.round(toNum(arg(1)));
        const end = args.length > 2 ? start + Math.round(toNum(arg(2))) : Infinity;
        // Comparing also gives the standard's answers for NaN and Infinity
        return this.chars(s).filter((_, i) => i + 1 >= start && i + 1 < end).join('');
      }
      case 'translate': {
        const s = toStr(arg(0)); const from = toStr(arg(1)); const to = toStr(arg(2));
        return this.chars(s).map(ch => { const i = from.indexOf(ch); return i < 0 ? ch : to.charAt(i); }).join('');
      }
      case 'lower-case': return toStr(arg(0)).toLowerCase();
      case 'upper-case': return toStr(arg(0)).toUpperCase();
      case 'name':
      case 'local-name': {
        const v = args.length ? arg(0) : [ctx];
        const n = Array.isArray(v) ? v[0] : undefined;
        if (!n) return '';
        if (isAttr(n)) return n.name;
        if (!isRealElement(n)) return '';
        return n.localName;
      }
      case 'namespace-uri': {
        const n = args.length ? nodes(arg(0))[0] : ctx;
        return n && !isAttr(n) && isRealElement(n) ? n.namespaceURI ?? HTML_NS : '';
      }
      case 'id': {
        const v = arg(0);
        const ids = new Set((Array.isArray(v) ? v.map(stringValue) : [toStr(v)]).join(' ').split(/[ \t\r\n]+/).filter(Boolean));
        const all: MemoraNode[] = [];
        descendants(this.root, all);
        return all.filter(n => {
          const own = isRealElement(n) ? n.attributeMap.get('id') : undefined;
          // The first element with an ID has it
          return own !== undefined && ids.delete(own);
        });
      }
      case 'lang': {
        const wanted = toStr(arg(0)).toLowerCase();
        for (let n: MemoraNode | null = isAttr(ctx) ? ctx.owner : ctx; n; n = n.parentNode) {
          const own = isElement(n) ? n.attributeMap.get('xml:lang') : undefined;
          if (own !== undefined) return own.toLowerCase() === wanted || own.toLowerCase().startsWith(`${wanted}-`);
        }
        return false;
      }
      case 'floor': return Math.floor(toNum(arg(0)));
      case 'ceiling': return Math.ceil(toNum(arg(0)));
      case 'round': return Math.round(toNum(arg(0)));
      case 'sum': if (this.rules && !Array.isArray(arg(0))) return 0; return nodes(arg(0)).reduce((a, n) => a + toNum(stringValue(n)), 0);
      default:
        throw new XPathError(`Unsupported XPath function "${name}()"`);
    }
  }
}

function compare(op: string, l: Value, r: Value): boolean {
  const cmp = (a: string | number | boolean, b: string | number | boolean): boolean => {
    if (op === '=' || op === '!=') {
      let eq: boolean;
      if (typeof a === 'boolean' || typeof b === 'boolean') eq = toBool(a) === toBool(b);
      else if (typeof a === 'number' || typeof b === 'number') eq = toNum(a) === toNum(b);
      else eq = a === b;
      return op === '=' ? eq : !eq;
    }
    const x = toNum(a), y = toNum(b);
    return op === '<' ? x < y : op === '>' ? x > y : op === '<=' ? x <= y : x >= y;
  };
  const atoms = (v: Value): Array<string | number | boolean> => Array.isArray(v) ? v.map(stringValue) : [v];
  if (Array.isArray(l) || Array.isArray(r)) {
    if (typeof l === 'boolean' || typeof r === 'boolean') return cmp(toBool(l), toBool(r));
    const la = atoms(l), ra = atoms(r);
    return la.some(a => ra.some(b => cmp(typeof r === 'number' ? toNum(a) : a, typeof l === 'number' ? toNum(b) : b)));
  }
  return cmp(l, r);
}

// ---- For page code
export { isAttr as isXPathAttr, toStr as toXPathString, toNum as toXPathNumber, toBool as toXPathBoolean };
export type CompiledXPath = (context: XNode) => XPathValue;
export function compileXPath(expression: string, rules: XPathRules): CompiledXPath {
  const ast = new Parser(tokenize(expression), rules).parse();
  return context => {
    let root: MemoraNode = isAttr(context) ? context.owner : context;
    while (root.parentNode) root = root.parentNode;
    return new Evaluator(root, rules).eval(ast, context, 1, 1);
  };
}

// Evaluates an XPath and returns the matching elements in document order
export function evaluateXPath(expression: string, context: MemoraNode, documentRoot: MemoraNode): MemoraElement[] {
  const ast = new Parser(tokenize(expression)).parse();
  const result = new Evaluator(documentRoot).eval(ast, context, 1, 1);
  if (!Array.isArray(result)) {
    throw new XPathError(`XPath "${expression}" does not select elements`);
  }
  return result.filter((n): n is MemoraElement => !isAttr(n) && isRealElement(n));
}
