import { formatNumber, parseValues, splitTokens, type Token } from './css-syntax.js';
import { amountOf, isMath, parseMath } from './css-math.js';

// CSS colours (Color Level 4 and 5): reading, writing, conversion and mixing.

const NAMES = 'aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 '
  + 'cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 '
  + 'darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f '
  + 'darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff '
  + 'gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 '
  + 'lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa '
  + 'lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 '
  + 'mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead '
  + 'navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f '
  + 'pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 '
  + 'skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 white ffffff '
  + 'whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32';
// Light theme, dark theme where it differs
const SYSTEM = 'accentcolor 0075ff accentcolortext ffffff activetext ff0000 buttonborder 000000:ffffff buttonface efefef:6b6b6b buttontext 000000:ffffff canvas ffffff:121212 canvastext 000000:ffffff field ffffff:3b3b3b fieldtext 000000:ffffff '
  + 'graytext 808080 highlight b5d5ff highlighttext 000000 linktext 0000ee:9e9eff mark ffff00 marktext 000000 selecteditem 3390ff selecteditemtext ffffff visitedtext 551a8b:d0adf0 activeborder 000000:ffffff activecaption ffffff:121212 '
  + 'appworkspace ffffff:121212 background ffffff:121212 buttonhighlight efefef:6b6b6b buttonshadow efefef:6b6b6b captiontext 000000:ffffff inactiveborder 000000:ffffff inactivecaption ffffff:121212 inactivecaptiontext 808080 '
  + 'infobackground ffffff:121212 infotext 000000:ffffff menu ffffff:121212 menutext 000000:ffffff scrollbar ffffff:121212 threeddarkshadow 000000:ffffff threedface efefef:6b6b6b threedhighlight 000000:ffffff threedlightshadow 000000:ffffff '
  + 'threedshadow 000000:ffffff window ffffff:121212 windowframe 000000:ffffff windowtext 000000:ffffff -webkit-link 0000ee:9e9eff -webkit-activelink ff0000 -webkit-focus-ring-color 101010:ffffff';
const pairs = (list: string): Map<string, string> => { const words = list.split(' '), out = new Map<string, string>(); for (let i = 0; i < words.length; i += 2) out.set(words[i], words[i + 1]); return out; };
const named = pairs(NAMES), system = pairs(SYSTEM);

export type Space = 'rgb' | 'hsl' | 'hwb' | 'lab' | 'lch' | 'oklab' | 'oklch' | 'srgb' | 'srgb-linear' | 'display-p3' | 'a98-rgb' | 'prophoto-rgb' | 'rec2020' | 'xyz' | 'xyz-d50' | 'xyz-d65';
// Components in the units of the space: 0-255 for rgb, 0-100 for percentages, degrees for hues. null: `none`
export interface Color { space: Space; c: Array<number | null>; alpha: number | null; mixed?: boolean }

const hexColor = (hex: string): Color => {
  const full = hex.length < 6 ? hex.replace(/./g, '$&$&') : hex;
  const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
  return { space: 'rgb', c: [n(0), n(2), n(4)], alpha: full.length === 8 ? n(6) / 255 : 1 };
};

const clamp = (n: number, from: number, to: number) => Math.min(to, Math.max(from, n));
const turn = (deg: number) => ((deg % 360) + 360) % 360;

export interface ColorContext {
  // currentcolor
  current?: () => Color;
  dark?: boolean;
  // Lengths and other relative units inside calculations
}

// null: not a colour. undefined: a colour whose value needs the context (currentcolor, light-dark())
export function readColor(t: Token, ctx: ColorContext = {}): Color | null | undefined {
  if (t.t === 'hash') return /^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(t.v) ? hexColor(t.v) : null;
  if (t.t === 'ident') {
    const name = t.v.toLowerCase();
    if (name === 'transparent') return { space: 'rgb', c: [0, 0, 0], alpha: 0 };
    if (name === 'currentcolor') return ctx.current?.();
    const hex = named.get(name);
    if (hex) return hexColor(hex);
    const own = system.get(name);
    if (!own) return null;
    const [light, dark] = own.split(':');
    return hexColor(ctx.dark ? dark ?? light : light);
  }
  if (t.t !== 'fn') return null;
  const words = t.args!.filter(a => a.t !== 'ws');
  switch (t.v) {
    case 'rgb': case 'rgba': case 'hsl': case 'hsla': case 'hwb': case 'lab': case 'lch': case 'oklab': case 'oklch': case 'color': return colorFunction(t.v, words, ctx);
    case 'color-mix': return mixFunction(t.args!, ctx);
    case 'light-dark': {
      const parts = splitTokens(t.args!);
      if (parts.length !== 2 || parts.some(p => p.length !== 1)) return null;
      const both = parts.map(p => readColor(p[0], ctx));
      return both.includes(null) ? null : ctx.dark === undefined ? undefined : both[ctx.dark ? 1 : 0];
    }
  }
  return null;
}

const SPACES = new Set(['srgb', 'srgb-linear', 'display-p3', 'a98-rgb', 'prophoto-rgb', 'rec2020', 'xyz', 'xyz-d50', 'xyz-d65']);
// What 100% stands for, per component; 0: percentages are not allowed (hue)
const FULL: Record<string, number[]> = { rgb: [255, 255, 255], hsl: [0, 100, 100], hwb: [0, 100, 100], lab: [100, 125, 125], lch: [100, 150, 0], oklab: [1, 0.4, 0.4], oklch: [1, 0.4, 0] };
const CHANNELS: Record<string, string> = { rgb: 'rgb', hsl: 'hsl', hwb: 'hwb', lab: 'lab', lch: 'lch', oklab: 'lab', oklch: 'lch' };

function colorFunction(name: string, words: Token[], ctx: ColorContext): Color | null | undefined {
  let space = name.replace(/a$/, '') as Space;
  if (name === 'color') space = 'srgb';
  let rest = words;
  let from: Color | undefined;
  if (rest[0]?.t === 'ident' && rest[0].v.toLowerCase() === 'from') {
    if (!rest[1]) return null;
    const base = readColor(rest[1], ctx);
    if (!base) return base;
    from = base;
    rest = rest.slice(2);
  }
  if (name === 'color') {
    const id = rest[0]?.t === 'ident' ? rest[0].v.toLowerCase() : '';
    if (!SPACES.has(id)) return null;
    space = (id === 'xyz' ? 'xyz-d65' : id) as Space;
    rest = rest.slice(1);
  }
  const legacy = rest.some(t => t.t === 'delim' && t.v === ',');
  let alphaToken: Token | undefined;
  if (legacy) {
    if (from || !/^(rgb|hsl)a?$/.test(name)) return null;
    const parts = splitTokens(rest);
    if (parts.length < 3 || parts.length > 4 || parts.some(p => p.length !== 1)) return null;
    alphaToken = parts[3]?.[0];
    rest = parts.slice(0, 3).map(p => p[0]);
    if (rest.concat(alphaToken ?? []).some(t => t.t === 'ident')) return null;
    if (space === 'rgb' && new Set(rest.map(t => t.t === 'pct')).size > 1 && !rest.some(isMath)) return null;
    if (space === 'hsl' && rest.slice(1).some(t => t.t !== 'pct' && !isMath(t))) return null;
  } else {
    const slash = rest.findIndex(t => t.t === 'delim' && t.v === '/');
    if (slash >= 0) { if (slash !== rest.length - 2) return null; alphaToken = rest[slash + 1]; rest = rest.slice(0, slash); }
  }
  if (rest.length !== 3) return null;
  const full = FULL[space] ?? [1, 1, 1];
  const names = CHANNELS[space] ?? (space.startsWith('xyz') ? 'xyz' : 'rgb');
  let own: Color | undefined;
  if (from) own = convert(from, space);
  const value = (t: Token, whole: number, hue: boolean): number | null | undefined => {
    if (t.t === 'ident') {
      const word = t.v.toLowerCase();
      if (word === 'none') return null;
      if (!own) return undefined;
      if (word === 'alpha') return own.alpha ?? 0;
      const k = names.indexOf(word);
      return word.length === 1 && k >= 0 ? own.c[k] ?? 0 : undefined;
    }
    if (t.t === 'num') return t.n!;
    if (t.t === 'pct') return hue ? undefined : (t.n! * whole) / 100;
    if (t.t === 'dim') return hue && /^(deg|rad|grad|turn)$/.test(t.unit!) ? t.n! * { deg: 1, rad: 180 / Math.PI, grad: 0.9, turn: 360 }[t.unit as 'deg']! : undefined;
    const replaced = own ? withChannels(t, names, own) : t;
    const amount = isMath(replaced) ? parseMath(replaced) : null;
    const one = amount && amountOf(amount);
    if (!one) return undefined;
    const n = Number.isNaN(one[0]) ? 0 : one[0];
    return one[1] === '' ? n : one[1] === '%' && !hue ? (n * whole) / 100 : one[1] === 'deg' && hue ? n : undefined;
  };
  const hueAt = names === 'hsl' || names === 'hwb' ? 0 : names === 'lch' ? 2 : -1;
  const c: Array<number | null> = [];
  for (let i = 0; i < 3; i++) {
    let n = value(rest[i], full[i], i === hueAt);
    if (n === undefined) return null;
    if (n !== null) {
      if (i === hueAt) n = turn(n);
      else if (space === 'rgb') n = clamp(n, 0, 255);
      else if (space === 'hsl' || space === 'hwb') n = clamp(n, 0, i ? 100 : n);
      else if (i === 0 && full[0] !== undefined && FULL[space]) n = clamp(n, 0, full[0]);
      else if (names === 'lch' && i === 1) n = Math.max(0, n);
    }
    c.push(n);
  }
  let alpha: number | null = from ? from.alpha : 1;
  if (alphaToken) { const a = value(alphaToken, 1, false); if (a === undefined) return null; alpha = a === null ? null : clamp(a, 0, 1); }
  // A colour made from another one keeps the notation that loses nothing
  if (from && /^(rgb|hsl|hwb)$/.test(space)) return { ...convert({ space, c, alpha }, 'srgb'), alpha };
  return { space, c, alpha };
}
function withChannels(t: Token, names: string, own: Color): Token {
  if (t.t === 'ident') {
    const word = t.v.toLowerCase();
    const k = word === 'alpha' ? own.alpha ?? 0 : word.length === 1 && names.includes(word) ? own.c[names.indexOf(word)] ?? 0 : null;
    return k === null ? t : { t: 'num', v: String(k), n: k };
  }
  return t.args ? { ...t, args: t.args.map(a => withChannels(a, names, own)) } : t;
}

// ---- Conversions, through CIE XYZ (D65)
type Triple = [number, number, number];
const times = (m: number[], [a, b, c]: Triple): Triple => [m[0] * a + m[1] * b + m[2] * c, m[3] * a + m[4] * b + m[5] * c, m[6] * a + m[7] * b + m[8] * c];
function inverse(m: number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d].map(x => x / det);
}
// RGB to XYZ from the chromaticities of the primaries and the white point
function primaries(r: [number, number], g: [number, number], b: [number, number], white: [number, number]): number[] {
  const xyz = ([x, y]: [number, number]): Triple => [x / y, 1, (1 - x - y) / y];
  const [R, G, B] = [xyz(r), xyz(g), xyz(b)];
  const m = [R[0], G[0], B[0], R[1], G[1], B[1], R[2], G[2], B[2]];
  const s = times(inverse(m), xyz(white));
  return m.map((x, k) => x * s[k % 3]);
}
const D65: [number, number] = [0.3127, 0.329], D50: [number, number] = [0.3457, 0.3585];
const P3_CURVE = [(v: number) => (Math.abs(v) <= 0.04045 ? v / 12.92 : Math.sign(v) * ((Math.abs(v) + 0.055) / 1.055) ** 2.4), (v: number) => (Math.abs(v) > 0.0031308 ? Math.sign(v) * (1.055 * Math.abs(v) ** (1 / 2.4) - 0.055) : v * 12.92)] as const;
const power = (g: number) => [(v: number) => Math.sign(v) * Math.abs(v) ** g, (v: number) => Math.sign(v) * Math.abs(v) ** (1 / g)] as const;
const REC_A = 1.09929682680944, REC_B = 0.018053968510807;
const same = (v: number) => v;
interface Rgb { matrix: number[]; back: number[]; decode: (v: number) => number; encode: (v: number) => number; d50?: boolean }
const rgbSpace = (matrix: number[], [decode, encode]: readonly [(v: number) => number, (v: number) => number], d50 = false): Rgb => ({ matrix, back: inverse(matrix), decode, encode, d50 });
const SRGB = primaries([0.64, 0.33], [0.3, 0.6], [0.15, 0.06], D65);
const RGB: Partial<Record<Space, Rgb>> = {
  srgb: rgbSpace(SRGB, P3_CURVE), 'srgb-linear': rgbSpace(SRGB, [same, same]),
  'display-p3': rgbSpace(primaries([0.68, 0.32], [0.265, 0.69], [0.15, 0.06], D65), P3_CURVE),
  'a98-rgb': rgbSpace(primaries([0.64, 0.33], [0.21, 0.71], [0.15, 0.06], D65), power(563 / 256)),
  'prophoto-rgb': rgbSpace(primaries([0.734699, 0.265301], [0.159597, 0.840403], [0.036598, 0.000105], D50), [v => (Math.abs(v) <= 16 / 512 ? v / 16 : Math.sign(v) * Math.abs(v) ** 1.8), v => (Math.abs(v) >= 1 / 512 ? Math.sign(v) * Math.abs(v) ** (1 / 1.8) : v * 16)], true),
  rec2020: rgbSpace(primaries([0.708, 0.292], [0.17, 0.797], [0.131, 0.046], D65), [v => (Math.abs(v) < REC_B * 4.5 ? v / 4.5 : Math.sign(v) * ((Math.abs(v) + REC_A - 1) / REC_A) ** (1 / 0.45)), v => (Math.abs(v) > REC_B ? Math.sign(v) * (REC_A * Math.abs(v) ** 0.45 - (REC_A - 1)) : 4.5 * v)]),
};
// Bradford adaptation
const TO_D50 = [1.0479297925449969, 0.022946870601609652, -0.05019226628920524, 0.02962780877005599, 0.9904344267538799, -0.017073799063418826, -0.009243040646204504, 0.015055191490298152, 0.7518742814281371];
const TO_D65 = inverse(TO_D50);
const WHITE50: Triple = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];
const LMS = [0.819022437996703, 0.3619062600528904, -0.1288737815209879, 0.0329836539323885, 0.9292868615863434, 0.0361446663506424, 0.0481771893596242, 0.2642395317527308, 0.6335478284694309];
const OKLAB = [0.210454268309314, 0.7936177747023054, -0.0040720430116193, 1.9779985324311684, -2.42859224204858, 0.450593709617411, 0.0259040424655478, 0.7827717124575296, -0.8086757549230774];
const LMS_BACK = inverse(LMS), OKLAB_BACK = inverse(OKLAB);

function hueToRgb(h: number, s: number, l: number): Triple {
  const f = (n: number) => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)];
}
const polar = ([l, a, b]: Triple): Triple => { const c = Math.hypot(a, b); return [l, c, turn((Math.atan2(b, a) * 180) / Math.PI)]; };
const flat = ([l, c, h]: Triple): Triple => [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];

function toXyz(space: Space, c: Triple): Triple {
  switch (space) {
    case 'rgb': return toXyz('srgb', c.map(v => v / 255) as Triple);
    case 'hsl': return toXyz('srgb', hueToRgb(c[0], c[1] / 100, c[2] / 100));
    case 'hwb': {
      const w = c[1] / 100, b = c[2] / 100;
      return toXyz('srgb', w + b >= 1 ? [w / (w + b), w / (w + b), w / (w + b)] : hueToRgb(c[0], 1, 0.5).map(v => v * (1 - w - b) + w) as Triple);
    }
    case 'lch': return toXyz('lab', flat(c));
    case 'lab': {
      const f1 = (c[0] + 16) / 116, f0 = c[1] / 500 + f1, f2 = f1 - c[2] / 200;
      const g = (f: number) => (f ** 3 > 216 / 24389 ? f ** 3 : (116 * f - 16) / (24389 / 27));
      return times(TO_D65, [g(f0) * WHITE50[0], c[0] > 8 ? f1 ** 3 : c[0] / (24389 / 27), g(f2) * WHITE50[2]]);
    }
    case 'oklch': return toXyz('oklab', flat(c));
    case 'oklab': return times(LMS_BACK, times(OKLAB_BACK, c).map(v => v ** 3) as Triple);
    case 'xyz': case 'xyz-d65': return c;
    case 'xyz-d50': return times(TO_D65, c);
  }
  const s = RGB[space]!;
  const xyz = times(s.matrix, c.map(s.decode) as Triple);
  return s.d50 ? times(TO_D65, xyz) : xyz;
}
function fromXyz(space: Space, xyz: Triple): Triple {
  switch (space) {
    case 'rgb': return fromXyz('srgb', xyz).map(v => v * 255) as Triple;
    case 'hsl': case 'hwb': {
      const [r, g, b] = fromXyz('srgb', xyz);
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      const h = d < 1e-6 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      const l = (max + min) / 2;
      return space === 'hwb' ? [h * 60, min * 100, (1 - max) * 100] : [h * 60, d < 1e-6 || l === 0 || l === 1 ? 0 : ((max - l) / Math.min(l, 1 - l)) * 100, l * 100];
    }
    case 'lch': return polar(fromXyz('lab', xyz));
    case 'lab': {
      const f = times(TO_D50, xyz).map((v, i) => { const x = v / WHITE50[i]; return x > 216 / 24389 ? Math.cbrt(x) : ((24389 / 27) * x + 16) / 116; });
      return [116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])];
    }
    case 'oklch': return polar(fromXyz('oklab', xyz));
    case 'oklab': return times(OKLAB, times(LMS, xyz).map(Math.cbrt) as Triple);
    case 'xyz': case 'xyz-d65': return xyz;
    case 'xyz-d50': return times(TO_D50, xyz);
  }
  const s = RGB[space]!;
  return times(s.back, s.d50 ? times(TO_D50, xyz) : xyz).map(s.encode) as Triple;
}
export function convert(color: Color, space: Space): Color {
  if (color.space === space) return color;
  const c: Array<number | null> = fromXyz(space, toXyz(color.space, color.c.map(v => v ?? 0) as Triple));
  // A grey has no hue
  if ((space === 'lch' && c[1]! < 0.0015) || (space === 'oklch' && c[1]! < 0.000004)) c[2] = null;
  if ((space === 'hsl' && c[1]! < 0.001) || (space === 'hwb' && c[1]! + c[2]! >= 99.999)) c[0] = null;
  return { space, c, alpha: color.alpha };
}

// ---- color-mix()
function mixFunction(args: Token[], ctx: ColorContext): Color | null | undefined {
  const parts = splitTokens(args);
  let space: Space = 'oklab';
  let way = 'shorter';
  const head = parts[0].filter(t => t.t !== 'ws');
  if (head[0]?.t === 'ident' && head[0].v.toLowerCase() === 'in') {
    const words = head.slice(1).map(t => (t.t === 'ident' ? t.v.toLowerCase() : ''));
    if (!(SPACES.has(words[0]) || /^(hsl|hwb|lab|lch|oklab|oklch)$/.test(words[0]))) return null;
    space = (words[0] === 'xyz' ? 'xyz-d65' : words[0]) as Space;
    if (words.length > 1) { if (words.length !== 3 || words[2] !== 'hue' || !/^(shorter|longer|increasing|decreasing)$/.test(words[1]) || !/^(hsl|hwb|lch|oklch)$/.test(space)) return null; way = words[1]; }
    parts.shift();
  }
  if (parts.length !== 2) return null;
  const share: Array<number | undefined> = [];
  const colors: Array<Color | undefined> = [];
  for (const part of parts) {
    const words = part.filter(t => t.t !== 'ws');
    const at = words.findIndex(t => t.t === 'pct' || isMath(t));
    if (words.length !== (at < 0 ? 1 : 2)) return null;
    let p: number | undefined;
    if (at >= 0) {
      const one = words[at].t === 'pct' ? [words[at].n!, '%'] as const : (m => m && amountOf(m))(parseMath(words[at]));
      if (!one || one[1] !== '%') return null;
      p = one[0];
      if (words[at].t === 'pct' && (p < 0 || p > 100)) return null;
      words.splice(at, 1);
    }
    const color = readColor(words[0], ctx);
    if (color === null) return null;
    share.push(p);
    colors.push(color);
  }
  let p1 = share[0] ?? (share[1] === undefined ? 50 : 100 - share[1]);
  let p2 = share[1] ?? 100 - p1;
  if (p1 + p2 === 0) return null;
  if (!colors[0] || !colors[1]) return undefined;
  const less = Math.min(1, (p1 + p2) / 100);
  [p1, p2] = [p1 / (p1 + p2), p2 / (p1 + p2)];
  const a = convert(colors[0], space), b = convert(colors[1], space);
  const alphaA = a.alpha ?? b.alpha ?? 0, alphaB = b.alpha ?? a.alpha ?? 0;
  const alpha = alphaA * p1 + alphaB * p2;
  const hueAt = space === 'hsl' || space === 'hwb' ? 0 : space.endsWith('lch') ? 2 : -1;
  const c = a.c.map((x, i) => {
    const y = b.c[i];
    if (x === null && y === null) return null;
    const u = x ?? y!, v = y ?? x!;
    if (i !== hueAt) return alpha === 0 ? u * p1 + v * p2 : (u * alphaA * p1 + v * alphaB * p2) / alpha;
    let d = v - u;
    if (way === 'shorter') d = d > 180 ? d - 360 : d < -180 ? d + 360 : d;
    else if (way === 'longer') d = d > 0 && d < 180 ? d - 360 : d > -180 && d <= 0 ? d + 360 : d;
    else if (way === 'increasing') d = d < 0 ? d + 360 : d;
    else d = d > 0 ? d - 360 : d;
    return turn(u + d * p2);
  });
  const mixed = { space, c, alpha: alpha * less, mixed: true };
  return space === 'hsl' || space === 'hwb' ? { ...convert(mixed, 'srgb'), alpha: mixed.alpha } : mixed;
}

// ---- Writing
const part = (n: number | null) => (n === null ? 'none' : formatNumber(Math.abs(n) < 5e-7 ? 0 : n));
// Two decimals when they give back the same byte, as browsers do for alpha
function alphaText(alpha: number): string {
  const byte = Math.round(alpha * 255);
  const two = Math.round(alpha * 100) / 100;
  return formatNumber(Math.round(two * 255) === byte || Math.abs(two - alpha) < 1e-9 ? two : Math.round(alpha * 1000) / 1000);
}
const evenly = (n: number) => Math.round(clamp(n, 0, 255));
export function writeColor(color: Color): string {
  const { space, c, alpha } = color;
  if (space === 'rgb' || space === 'hsl' || space === 'hwb') {
    const [r, g, b] = (space === 'rgb' ? c.map(v => v ?? 0) : convert({ space, c: c.map(v => v ?? 0), alpha }, 'rgb').c).map(v => evenly(Number(v!.toFixed(4))));
    return (alpha ?? 0) >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alphaText(alpha ?? 0)})`;
  }
  const tail = alpha === 1 ? '' : ` / ${alpha === null ? 'none' : formatNumber(alpha)}`;
  const text = c.map(part).join(' ');
  return /^(ok)?l(ab|ch)$/.test(space) ? `${space}(${text}${tail})` : `color(${space} ${text}${tail})`;
}

const isWord = (name: string) => name === 'transparent' || name === 'currentcolor' || named.has(name) || system.has(name);
export const isColorName = (name: string): boolean => isWord(name.toLowerCase());
// As a declaration writes it: names stay, the rest is made uniform. null: no colour
export function specifiedColor(t: Token, write: (t: Token) => string): string | null {
  if (t.t === 'ident') { const name = t.v.toLowerCase(); return isWord(name) ? name : null; }
  const color = readColor(t);
  if (color === null) return null;
  if (t.t === 'fn' && (color === undefined || t.v === 'color-mix' || t.v === 'light-dark' || t.args!.some(a => a.t === 'ident' && a.v.toLowerCase() === 'from'))) return write(t);
  return writeColor(color!);
}

// A colour given as text, in sRGB bytes with alpha (0-1); null: not a colour. For form controls and canvas
export function parseColor(text: string, ctx: ColorContext = { current: () => ({ space: 'rgb', c: [0, 0, 0], alpha: 1 }), dark: false }): { r: number; g: number; b: number; a: number } | null {
  const tokens = parseValues(text);
  const color = tokens?.length === 1 ? readColor(tokens[0], ctx) : null;
  if (!color) return null;
  const [r, g, b] = convert(color, 'rgb').c.map(v => evenly(v ?? 0));
  return { r, g, b, a: color.alpha ?? 0 };
}
