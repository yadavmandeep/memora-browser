import { formatNumber, trimTokens, type Token } from './css-syntax.js';

// Numbers with units, and calc() and its relatives (CSS Values Level 4).

export type Kind = 'number' | 'percent' | 'length' | 'angle' | 'time' | 'frequency' | 'resolution' | 'flex';
// Factor to the unit values of a kind are written in
const ABSOLUTE: Record<string, [Kind, string, number]> = {
  px: ['length', 'px', 1], cm: ['length', 'px', 96 / 2.54], mm: ['length', 'px', 96 / 25.4], q: ['length', 'px', 96 / 101.6], in: ['length', 'px', 96], pt: ['length', 'px', 4 / 3], pc: ['length', 'px', 16],
  deg: ['angle', 'deg', 1], grad: ['angle', 'deg', 0.9], rad: ['angle', 'deg', 180 / Math.PI], turn: ['angle', 'deg', 360],
  s: ['time', 's', 1], ms: ['time', 's', 0.001], hz: ['frequency', 'hz', 1], khz: ['frequency', 'hz', 1000],
  dppx: ['resolution', 'dppx', 1], x: ['resolution', 'dppx', 1], dpi: ['resolution', 'dppx', 1 / 96], dpcm: ['resolution', 'dppx', 2.54 / 96], fr: ['flex', 'fr', 1],
};
const RELATIVE = new Set('em rem ex rex ch rch ic ric cap rcap lh rlh vw vh vi vb vmin vmax svw svh svi svb svmin svmax lvw lvh lvi lvb lvmin lvmax dvw dvh dvi dvb dvmin dvmax cqw cqh cqi cqb cqmin cqmax'.split(' '));

export const kindOfUnit = (unit: string): Kind | null => (Object.hasOwn(ABSOLUTE, unit) ? ABSOLUTE[unit][0] : RELATIVE.has(unit) ? 'length' : null);
export const toCanonical = (n: number, unit: string): [number, string] => (Object.hasOwn(ABSOLUTE, unit) ? [n * ABSOLUTE[unit][2], ABSOLUTE[unit][1]] : [n, unit]);
// Hz and kHz are the only units with capitals
export const writeUnit = (n: number, unit: string): string => formatNumber(n) + (unit === 'hz' ? 'Hz' : unit === 'khz' ? 'kHz' : unit === 'q' ? 'Q' : unit);

// A sum of amounts by unit ('' for plain numbers), or a function that cannot be worked out yet
type Sum = { sum: Map<string, number>; calls: Array<[number, Call]> };
interface Call { name: string; words: string[]; args: Sum[] }
export interface MathValue { value: Sum; kinds: Set<Kind> }

const MATH = new Set('calc -webkit-calc min max clamp round mod rem sin cos tan asin acos atan atan2 pow sqrt hypot log exp abs sign'.split(' '));
export const isMath = (t: Token): boolean => t.t === 'fn' && MATH.has(t.v);

class Invalid extends Error {}
const plain = (n: number, unit = ''): Sum => ({ sum: new Map([[unit, n]]), calls: [] });
const single = (s: Sum): [string, number] | null => (!s.calls.length && s.sum.size === 1 ? [...s.sum][0] : null);
const numberIn = (s: Sum): number | null => { const one = single(s); return one && one[0] === '' ? one[1] : null; };
const scale = (s: Sum, by: number): Sum => ({ sum: new Map([...s.sum].map(([u, n]) => [u, n * by])), calls: s.calls.map(([n, c]) => [n * by, c]) });
function add(a: Sum, b: Sum): Sum {
  const sum = new Map(a.sum);
  for (const [u, n] of b.sum) sum.set(u, (sum.get(u) ?? 0) + n);
  return { sum, calls: [...a.calls, ...b.calls] };
}

const kindOfKey = (unit: string): Kind => (unit === '' ? 'number' : unit === '%' ? 'percent' : kindOfUnit(unit)!);
function kindsOf(s: Sum, out = new Set<Kind>()): Set<Kind> {
  for (const u of s.sum.keys()) out.add(kindOfKey(u));
  for (const [, c] of s.calls) callKinds(c, out);
  return out;
}
const TO_NUMBER = /^(sin|cos|tan|pow|sqrt|log|exp|sign)$/;
function callKinds(c: Call, out: Set<Kind>): void {
  if (TO_NUMBER.test(c.name)) out.add('number');
  else if (/^a(sin|cos|tan2?)$/.test(c.name)) out.add('angle');
  else for (const a of c.args) kindsOf(a, out);
}
// Values that can be added and compared: one kind, lengths together with percentages
function check(kinds: Set<Kind>): Set<Kind> {
  if (kinds.size > 1 && (kinds.size > 2 || !kinds.has('percent') || kinds.has('number') || kinds.has('flex'))) throw new Invalid();
  return kinds;
}

const ROUNDING = new Set(['nearest', 'up', 'down', 'to-zero']);
function roundTo(how: string, a: number, b: number): number {
  if (b === 0) return NaN;
  if (!Number.isFinite(b)) return Number.isFinite(a) ? (how === 'up' && a > 0 ? Infinity : how === 'down' && a < 0 ? -Infinity : 0) : NaN;
  const q = a / b;
  return (how === 'up' ? Math.ceil(q) : how === 'down' ? Math.floor(q) : how === 'to-zero' ? Math.trunc(q) : Math.round(q)) * b;
}

// The function worked out where its arguments allow it
function call(name: string, words: string[], args: Sum[]): Sum {
  const ones = args.map(single);
  const unit = ones[0]?.[0];
  const known = ones.length > 0 && ones.every(o => o && o[0] === unit) && (unit === undefined || unit === '' || unit in ABSOLUTE || /^(px|deg|s)$/.test(unit) || ones.length === 1);
  if (known) {
    const n = ones.map(o => o![1]);
    const [a, b] = n;
    const radians = unit === 'deg' ? (a * Math.PI) / 180 : a;
    const tidy = (x: number) => (Math.abs(x) < 1e-15 ? 0 : x);
    switch (name) {
      case 'min': return plain(Math.min(...n), unit);
      case 'max': return plain(Math.max(...n), unit);
      case 'clamp': return plain(Math.max(a, Math.min(b, n[2])), unit);
      case 'round': return plain(roundTo(words[0] ?? 'nearest', a, b ?? 1), unit);
      case 'mod': return plain(a - b * Math.floor(a / b), unit);
      case 'rem': return plain(a % b, unit);
      case 'abs': return plain(Math.abs(a), unit);
      case 'hypot': return plain(Math.hypot(...n), unit);
      case 'sign': return plain(Math.sign(a));
      case 'sin': return plain(tidy(Math.sin(radians)));
      case 'cos': return plain(tidy(Math.cos(radians)));
      case 'tan': return plain(tidy(Math.tan(radians)));
      case 'asin': case 'acos': case 'atan': return plain((Math[name](a) * 180) / Math.PI, 'deg');
      case 'atan2': return plain((Math.atan2(a, b) * 180) / Math.PI, 'deg');
      case 'pow': return plain(a ** b);
      case 'sqrt': return plain(Math.sqrt(a));
      case 'exp': return plain(Math.exp(a));
      case 'log': return plain(b === undefined ? Math.log(a) : Math.log(a) / Math.log(b));
    }
  }
  return { sum: new Map(), calls: [[1, { name, words, args }]] };
}

const COUNTS: Record<string, [number, number]> = { min: [1, 99], max: [1, 99], hypot: [1, 99], clamp: [3, 3], round: [1, 2], mod: [2, 2], rem: [2, 2], atan2: [2, 2], pow: [2, 2], log: [1, 2] };

function parseSum(tokens: Token[]): Sum {
  let i = 0;
  const space = () => { const from = i; while (tokens[i]?.t === 'ws') i++; return i > from; };
  const unit = (): Sum => {
    const t = tokens[i++];
    if (!t) throw new Invalid();
    switch (t.t) {
      case 'num': return plain(t.n!);
      case 'pct': return plain(t.n!, '%');
      case 'dim': { if (!kindOfUnit(t.unit!)) throw new Invalid(); const [n, u] = toCanonical(t.n!, t.unit!); return plain(n, u); }
      case 'block': if (t.v !== '(') throw new Invalid(); return parseSum(t.args!);
      case 'fn': if (!isMath(t)) throw new Invalid(); return parseCall(t);
      case 'ident': {
        const known: Record<string, number> = { e: Math.E, pi: Math.PI, infinity: Infinity, '-infinity': -Infinity, nan: NaN };
        const name = t.v.toLowerCase();
        if (Object.hasOwn(known, name)) return plain(known[name]);
      }
    }
    throw new Invalid();
  };
  const product = (): Sum => {
    space();
    let left = unit();
    for (;;) {
      const back = i;
      space();
      const op = tokens[i];
      if (op?.t !== 'delim' || (op.v !== '*' && op.v !== '/')) { i = back; return left; }
      i++;
      space();
      const right = unit();
      const a = numberIn(left), b = numberIn(right);
      if (op.v === '/') {
        if (b === null) {
          // Lengths divided by lengths give a number
          const x = single(left), y = single(right);
          if (!x || !y || x[0] !== y[0]) throw new Invalid();
          left = plain(x[1] / y[1]);
        } else left = scale(left, 1 / b);
      } else if (b !== null) left = scale(left, b);
      else if (a !== null) left = scale(right, a);
      else throw new Invalid();
    }
  };
  let left = product();
  for (;;) {
    const gap = space();
    const op = tokens[i];
    if (!op) return left;
    if (!gap || op.t !== 'delim' || (op.v !== '+' && op.v !== '-') || tokens[i + 1]?.t !== 'ws') throw new Invalid();
    i++;
    const right = product();
    left = add(left, op.v === '-' ? scale(right, -1) : right);
    check(kindsOf(left));
  }
}

function parseCall(t: Token): Sum {
  const name = t.v === '-webkit-calc' ? 'calc' : t.v;
  const parts: Token[][] = [[]];
  for (const a of t.args!) if (a.t === 'delim' && a.v === ',') parts.push([]); else parts[parts.length - 1].push(a);
  if (name === 'calc') { if (parts.length !== 1) throw new Invalid(); return parseSum(parts[0]); }
  const words: string[] = [];
  if (name === 'round') { const first = trimTokens(parts[0]); if (first.length === 1 && first[0].t === 'ident' && ROUNDING.has(first[0].v.toLowerCase())) { words.push(first[0].v.toLowerCase()); parts.shift(); } }
  const [least, most] = COUNTS[name] ?? [1, 1];
  if (parts.length < least || parts.length > most) throw new Invalid();
  const args = parts.map(parseSum);
  const kinds = new Set<Kind>();
  for (const a of args) kindsOf(a, kinds);
  check(kinds);
  if (/^(asin|acos|atan|pow|sqrt|log|exp)$/.test(name) && (kinds.size !== 1 || !kinds.has('number'))) throw new Invalid();
  if (/^(sin|cos|tan)$/.test(name) && (kinds.size !== 1 || !(kinds.has('number') || kinds.has('angle')))) throw new Invalid();
  return call(name, words, args);
}

// null: not a valid calculation
export function parseMath(t: Token): MathValue | null {
  try {
    const value = parseCall(t);
    return { value, kinds: check(kindsOf(value)) };
  } catch (err) { if (err instanceof Invalid) return null; throw err; }
}

// Amounts in relative units become absolute; `convert` gives null for what stays
export function resolveMath(m: MathValue, convert: (n: number, unit: string) => [number, string] | null): MathValue {
  const value = resolveSum(m.value, convert);
  return { value, kinds: kindsOf(value) };
}
function resolveSum(s: Sum, convert: (n: number, unit: string) => [number, string] | null): Sum {
  let out: Sum = { sum: new Map(), calls: [] };
  for (const [u, n] of s.sum) { const [m, v] = convert(n, u) ?? [n, u]; out.sum.set(v, (out.sum.get(v) ?? 0) + m); }
  for (const [n, c] of s.calls) out = add(out, scale(call(c.name, c.words, c.args.map(a => resolveSum(a, convert))), n));
  return out;
}

// The amount when the calculation comes down to one
export function amountOf(m: MathValue): [number, string] | null {
  const one = single(m.value);
  return one && [one[1], one[0]];
}

const order = (unit: string) => (unit === '' ? 0 : unit === '%' ? 1 : 2);
function writeSum(s: Sum): string {
  const terms: Array<[boolean, string]> = [...s.sum].sort(([a], [b]) => order(a) - order(b) || (a < b ? -1 : 1)).map(([u, n]) => [n < 0 || Object.is(n, -0), special(Math.abs(n), u)]);
  for (const [n, c] of s.calls) terms.push([n < 0, Math.abs(n) === 1 ? writeCall(c) : `${formatNumber(Math.abs(n))} * ${writeCall(c)}`]);
  return terms.map(([minus, text], i) => (i === 0 ? (minus ? (/^(infinity|NaN)/.test(text) ? `-${text}` : `-${text}`) : text) : `${minus ? '-' : '+'} ${text}`)).join(' ').replace(/^-0(?![\d.])/, '0');
}
const special = (n: number, unit: string) => (Number.isFinite(n) ? writeUnit(n, unit) : unit ? `${formatNumber(n)} * 1${unit}` : formatNumber(n));
const writeCall = (c: Call) => `${c.name}(${[...c.words.filter(w => w !== 'nearest'), ...c.args.map(writeSum)].join(', ')})`;
export function writeMath(m: MathValue): string {
  const { sum, calls } = m.value;
  return !sum.size && calls.length === 1 && calls[0][0] === 1 ? writeCall(calls[0][1]) : `calc(${writeSum(m.value)})`;
}
