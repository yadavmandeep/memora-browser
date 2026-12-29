import { getAttr, hasAttr, type MemoraElement, type MemoraNode } from './node.js';

// Direct matcher for the selectors pages use most: tags, classes, ids, [attribute] and [data-*="..."], :not() of those,
// and the four combinators. Anything else returns null and goes to css-select, which stays the reference for behaviour.

export type Test = (el: MemoraElement) => boolean;

const IDENT = /-?[_a-zA-Z][\w-]*/y;
const ATTRIBUTE = /\[\s*([_a-zA-Z][\w-]*)\s*(?:([~^$*]?=)\s*(?:"([^"\\]*)"|'([^'\\]*)'|(-?[_a-zA-Z][\w-]*))\s*)?\]/y;
// Other attributes compare some values without regard to case
const PLAIN_ATTRIBUTE = /^(?:data|aria)-/;

const cache = new Map<string, Test | null>();
export function fastSelector(css: string): Test | null {
  let test = cache.get(css);
  if (test === undefined) {
    if (cache.size > 50_000) cache.clear();
    cache.set(css, (test = compileList(css)));
  }
  return test;
}

function compileList(css: string): Test | null {
  if (css.length > 1000 || /[\\|&]/.test(css)) return null;
  // A comma inside quotes or parentheses leaves parts that do not parse, except the ones :not() reads itself
  const parts = css.includes('(') ? [css] : css.split(',');
  const tests: Test[] = [];
  for (const part of parts) {
    const test = compileComplex(part.trim());
    if (!test) return null;
    tests.push(test);
  }
  return tests.length === 1 ? tests[0] : el => tests.some(t => t(el));
}

function compileComplex(css: string): Test | null {
  let at = 0;
  let test: Test | null = null;
  for (;;) {
    const compound = compileCompound(css, at);
    if (!compound) return null;
    test = test ? both(test, compound.test) : compound.test;
    at = compound.end;
    if (at === css.length) return test;
    const gap = /\s*([>+~]?)\s*/y;
    gap.lastIndex = at;
    const m = gap.exec(css)!;
    if (!m[0]) return null;
    at = gap.lastIndex;
    test = combine(m[1], test);
  }
}

const both = (a: Test, b: Test): Test => el => b(el) && a(el);

function combine(combinator: string, left: Test): Test {
  switch (combinator) {
    case '>': return el => { const p = el.parentNode; return !!p && isElement(p) && left(p); };
    case '+': return el => { const p = previous(el); return !!p && left(p); };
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
      for (let p = el.parentNode; p; p = p.parentNode) if (isElement(p) && left(p)) return true;
      return false;
    };
  }
}

const isElement = (node: MemoraNode): node is MemoraElement => node.nodeType === 1;
function previous(el: MemoraElement): MemoraElement | null {
  const siblings = el.parentNode?._kids;
  if (!siblings) return null;
  for (let i = siblings.indexOf(el) - 1; i >= 0; i--) { const s = siblings[i]; if (isElement(s)) return s; }
  return null;
}

// `simple`: inside :not(), where another :not() is not expected
function compileCompound(css: string, start: number, simple = false): { test: Test; end: number } | null {
  let at = start;
  const tests: Test[] = [];
  const ident = () => { IDENT.lastIndex = at; const m = IDENT.exec(css); if (m) at = IDENT.lastIndex; return m?.[0]; };
  if (css[at] === '*') { at++; tests.push(() => true); }
  else {
    const tag = ident()?.toLowerCase();
    if (tag) tests.push(el => el.localName === tag);
  }
  for (;;) {
    const ch = css[at];
    if (ch === '.') {
      at++;
      const name = ident();
      if (!name) return null;
      tests.push(el => hasWord(getAttr(el, 'class'), name));
    } else if (ch === '#') {
      at++;
      const id = ident();
      if (!id) return null;
      tests.push(el => getAttr(el, 'id') === id);
    } else if (ch === '[') {
      ATTRIBUTE.lastIndex = at;
      const m = ATTRIBUTE.exec(css);
      if (!m) return null;
      at = ATTRIBUTE.lastIndex;
      const test = attribute(m[1].toLowerCase(), m[2], m[3] ?? m[4] ?? m[5]);
      if (!test) return null;
      tests.push(test);
    } else if (!simple && css.startsWith(':not(', at)) {
      const end = css.indexOf(')', at);
      if (end < 0) return null;
      const inner: Test[] = [];
      for (const part of css.slice(at + 5, end).split(',')) {
        const text = part.trim();
        const c = compileCompound(text, 0, true);
        if (!c || c.end !== text.length) return null;
        inner.push(c.test);
      }
      tests.push(el => !inner.some(t => t(el)));
      at = end + 1;
    } else break;
  }
  if (!tests.length) return null;
  if (tests.length === 1) return { test: tests[0], end: at };
  if (tests.length === 2) { const [a, b] = tests; return { test: el => a(el) && b(el), end: at }; }
  return { test: el => { for (const t of tests) if (!t(el)) return false; return true; }, end: at };
}

function attribute(name: string, operator: string | undefined, value: string): Test | null {
  if (!operator) return el => hasAttr(el, name);
  if (!PLAIN_ATTRIBUTE.test(name) || !value || /\s/.test(value)) return null;
  const on = (check: (v: string) => boolean): Test => el => { const v = getAttr(el, name); return v !== null && check(v); };
  switch (operator) {
    case '=': return on(v => v === value);
    case '^=': return on(v => v.startsWith(value));
    case '$=': return on(v => v.endsWith(value));
    case '*=': return on(v => v.includes(value));
    default: return on(v => hasWord(v, value));
  }
}

const SPACE = /\s/;
function hasWord(list: string | null, word: string): boolean {
  if (!list) return false;
  for (let i = list.indexOf(word); i >= 0; i = list.indexOf(word, i + 1)) {
    const end = i + word.length;
    if ((i === 0 || SPACE.test(list[i - 1])) && (end === list.length || SPACE.test(list[end]))) return true;
  }
  return false;
}
