import { formatNumber, parseValues, splitTokens } from './css-syntax.js';
import { amountOf, isMath, parseMath, toCanonical } from './css-math.js';

// A computed transform list as the matrix getComputedStyle() reports.

// Column by column, as in matrix3d()
type Matrix = number[];
const IDENTITY: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const multiply = (a: Matrix, b: Matrix): Matrix => {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return out;
};
const edit = (changes: Record<number, number>): Matrix => Object.assign(IDENTITY.slice(), changes);
function rotation(x: number, y: number, z: number, deg: number): Matrix {
  const size = Math.hypot(x, y, z);
  if (!size) return IDENTITY;
  [x, y, z] = [x / size, y / size, z / size];
  const a = (deg * Math.PI) / 180;
  const exact = (v: number) => (Math.abs(v) < 1e-15 ? 0 : v);
  const s = exact(Math.sin(a)), c = exact(Math.cos(a)), t = 1 - c;
  return [t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0, t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0, t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0, 0, 0, 0, 1];
}

// null: it depends on the size of the element's box, which is not known. `width`, `height`: used for percentages when plain lengths
export function transformMatrix(text: string, width: string, height: string): string | null {
  if (text === 'none') return text;
  let m = IDENTITY;
  let flat = true;
  for (const t of parseValues(text) ?? []) {
    if (t.t === 'ws') continue;
    if (t.t !== 'fn') return null;
    const args: number[] = [];
    let k = 0;
    for (const part of splitTokens(t.args!)) {
      const a = part[0];
      const box = k++ === 0 && t.v !== 'translatey' ? width : height;
      const share = (n: number) => (/^[\d.]+px$/.test(box) ? (n * parseFloat(box)) / 100 : null);
      let one: [number, string] | null = part.length !== 1 ? null : a.t === 'num' ? [a.n!, ''] : a.t === 'pct' ? [a.n!, '%'] : a.t === 'dim' ? toCanonical(a.n!, a.unit!) : isMath(a) ? (v => v && amountOf(v))(parseMath(a)) : a.t === 'ident' && a.v === 'none' ? [0, ''] : null;
      if (one?.[1] === '%') { if (t.v.startsWith('scale')) one = [one[0] / 100, '']; else { const n = share(one[0]); one = n === null ? null : [n, 'px']; } }
      if (!one) return null;
      args.push(one[0]);
    }
    const [a, b, c, d] = args;
    const tan = (deg: number) => Math.tan((deg * Math.PI) / 180);
    let next: Matrix;
    switch (t.v) {
      case 'matrix': next = edit({ 0: a, 1: b, 4: c, 5: d, 12: args[4], 13: args[5] }); break;
      case 'matrix3d': next = args; flat = false; break;
      case 'translate': next = edit({ 12: a, 13: b ?? 0 }); break;
      case 'translatex': next = edit({ 12: a }); break;
      case 'translatey': next = edit({ 13: a }); break;
      case 'translatez': next = edit({ 14: a }); flat = false; break;
      case 'translate3d': next = edit({ 12: a, 13: b, 14: c }); flat = false; break;
      case 'scale': next = edit({ 0: a, 5: b ?? a }); break;
      case 'scalex': next = edit({ 0: a }); break;
      case 'scaley': next = edit({ 5: a }); break;
      case 'scalez': next = edit({ 10: a }); flat = false; break;
      case 'scale3d': next = edit({ 0: a, 5: b, 10: c }); flat = false; break;
      case 'rotate': next = rotation(0, 0, 1, a); break;
      case 'rotatez': next = rotation(0, 0, 1, a); flat = false; break;
      case 'rotatex': next = rotation(1, 0, 0, a); flat = false; break;
      case 'rotatey': next = rotation(0, 1, 0, a); flat = false; break;
      case 'rotate3d': next = rotation(a, b, c, d); flat = false; break;
      case 'skew': next = edit({ 1: tan(b ?? 0), 4: tan(a) }); break;
      case 'skewx': next = edit({ 4: tan(a) }); break;
      case 'skewy': next = edit({ 1: tan(a) }); break;
      case 'perspective': next = a ? edit({ 11: -1 / Math.max(1, a) }) : IDENTITY; flat = false; break;
      default: return null;
    }
    if (next.length !== 16 || next.some(n => n === undefined)) return null;
    m = multiply(m, next);
  }
  const write = (list: number[]) => list.map(n => formatNumber(Math.abs(n) < 1e-10 ? 0 : n)).join(', ');
  // 3D functions that stay in the plane are written as such
  return flat || [2, 3, 6, 7, 8, 9, 11, 14].every(i => Math.abs(m[i]) < 1e-10) && m[10] === 1 && m[15] === 1 ? `matrix(${write([m[0], m[1], m[4], m[5], m[12], m[13]])})` : `matrix3d(${write(m)})`;
}
