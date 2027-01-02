// Values of <input> by type (HTML Standard, "The input element"): what a type accepts, and the numbers and dates it
// stands for. Strings and numbers only, so that the node classes can use it.

export const FLOAT = /^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/;
const LAST = 8.64e15;
const pad = (n: number, width = 2) => String(n).padStart(width, '0');
const isoDay = (ms: number) => { const d = new Date(ms); return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const DAY = 86400000;
const WEEK = 7 * DAY;

function day(text: string): number | null {
  const m = /^(\d{4,})-(\d\d)-(\d\d)$/.exec(text);
  if (!m || +m[1] < 1) return null;
  const d = new Date(0);
  d.setUTCFullYear(+m[1], +m[2] - 1, +m[3]);
  const ms = d.getTime();
  return ms <= LAST && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? ms : null;
}
function time(text: string): number | null {
  const m = /^(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?$/.exec(text);
  if (!m || +m[1] > 23 || +m[2] > 59 || +(m[3] ?? 0) > 59) return null;
  return (+m[1] * 3600 + +m[2] * 60 + +(m[3] ?? 0)) * 1000 + +(m[4] ?? '').padEnd(3, '0');
}
// The Monday of the first week of a year
function firstMonday(year: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, 0, 4);
  return d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY;
}
function week(text: string): number | null {
  const m = /^(\d{4,})-W(\d\d)$/.exec(text);
  if (!m || +m[1] < 1 || +m[2] < 1) return null;
  const start = firstMonday(+m[1]) + (+m[2] - 1) * WEEK;
  return start < firstMonday(+m[1] + 1) && start <= LAST ? start : null;
}
function month(text: string): number | null {
  const m = /^(\d{4,})-(\d\d)$/.exec(text);
  return m && +m[1] >= 1 && +m[2] >= 1 && +m[2] <= 12 && +m[1] <= 275760 ? (+m[1] - 1970) * 12 + +m[2] - 1 : null;
}
function local(text: string): number | null {
  const m = /^(.+)[T ](.+)$/.exec(text);
  const d = m && day(m[1]);
  const t = m && time(m[2]);
  return d === null || t === null || d + t > LAST ? null : d + t;
}
function timeText(ms: number): string {
  const s = Math.floor(ms / 1000) % 60;
  const rest = ms % 1000;
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}${s || rest ? `:${pad(s)}` : ''}${rest ? `.${pad(rest, 3)}` : ''}`;
}
const within = (ms: number, length: number) => ((ms % length) + length) % length;

// `step` and `scale`: the default step, in units of the type, and how many of its numbers one unit is
export interface NumericType { read(text: string): number | null; write(n: number): string; step: number; scale: number; base: number; date?: boolean }
const plain: NumericType = { read: t => (FLOAT.test(t) && Number.isFinite(+t) ? +t : null), write: n => String(n), step: 1, scale: 1, base: 0 };
export const NUMERIC: Record<string, NumericType> = {
  number: plain, range: plain,
  date: { read: day, write: isoDay, step: 1, scale: DAY, base: 0, date: true },
  month: { read: month, write: n => `${pad(1970 + Math.floor(n / 12), 4)}-${pad(within(n, 12) + 1)}`, step: 1, scale: 1, base: 0, date: true },
  week: {
    read: week, step: 1, scale: WEEK, base: -259200000, date: true,
    write: n => { const monday = n - within(n + 3 * DAY, WEEK); const year = new Date(monday + 3 * DAY).getUTCFullYear(); return `${pad(year, 4)}-W${pad(Math.round((monday - firstMonday(year)) / WEEK) + 1)}`; },
  },
  time: { read: time, write: n => timeText(within(n, DAY)), step: 60, scale: 1000, base: 0, date: true },
  'datetime-local': { read: local, write: n => `${isoDay(n)}T${timeText(within(n, DAY))}`, step: 60, scale: 1000, base: 0 },
};

type Attr = (name: string) => string | null;
const number = (text: string | null) => (text === null ? null : plain.read(text));
export function rangeLimits(attr: Attr): { min: number; max: number } { return { min: number(attr('min')) ?? 0, max: number(attr('max')) ?? 100 }; }

// The distance between allowed values; null: any value goes
export function stepOf(type: string, attr: Attr): number | null {
  const kind = NUMERIC[type];
  const text = attr('step');
  if (text?.toLowerCase() === 'any') return null;
  const n = number(text);
  if (n === null || n <= 0) return kind.step * kind.scale;
  return (kind.date && type !== 'time' ? Math.max(1, Math.round(n)) : n) * kind.scale;
}
const decimals = (n: number): number => { const [head, exp] = String(n).split('e'); return Math.max(0, (head.split('.')[1]?.length ?? 0) - Number(exp ?? 0)); };
// base + k * step without the noise of binary fractions
export const stepped = (base: number, step: number, k: number): number => +(base + k * step).toFixed(Math.min(100, Math.max(decimals(base), decimals(step))));
export const steps = (value: number, base: number, step: number): number => {
  const exact = (value - base) / step;
  const near = Math.round(exact);
  return Math.abs(exact - near) < 1e-9 * Math.max(1, Math.abs(exact)) ? near : exact;
};

function range(value: string, attr: Attr): string {
  const { min, max } = rangeLimits(attr);
  let n = number(value) ?? (max < min ? min : min + (max - min) / 2);
  n = Math.max(min, Math.min(n, max));
  if (max < min) return String(min);
  const step = stepOf('range', attr);
  if (step === null) return String(n);
  const base = number(attr('min')) ?? number(attr('value')) ?? 0;
  let k = Math.floor(steps(n, base, step) + 0.5);
  if (stepped(base, step, k) > max) k--;
  if (stepped(base, step, k) < min) k++;
  const out = stepped(base, step, k);
  return String(out > max || out < min ? n : out);
}

const trim = (text: string) => text.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
const oneLine = (text: string) => text.replace(/[\r\n]+/g, '');
// "Value sanitization algorithm"
export function sanitize(type: string, value: string, attr: Attr): string {
  switch (type) {
    case 'hidden': case 'submit': case 'reset': case 'button': case 'image': case 'checkbox': case 'radio': case 'file': return value;
    case 'email': return attr('multiple') === null ? trim(oneLine(value)) : value.split(',').map(trim).join(',');
    case 'url': return trim(oneLine(value));
    case 'number': return plain.read(value) === null ? '' : value;
    case 'range': return range(value, attr);
    case 'color': return /^#[\da-f]{6}$/i.test(value) ? value.toLowerCase() : '#000000';
    case 'datetime-local': { const n = local(value); return n === null ? '' : NUMERIC[type].write(n); }
    case 'date': case 'month': case 'week': case 'time': return NUMERIC[type].read(value) === null ? '' : value;
    default: return /[\r\n]/.test(value) ? oneLine(value) : value;
  }
}
