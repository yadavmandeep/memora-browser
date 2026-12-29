// Device / locale / timezone / media emulation for the native engine: resolves EmulationOptions into
// the state every tab of a NativeEngineAdapter shares, and evaluates CSS media queries against it
// (the sandbox's matchMedia). Pages without emulation (CDP / WebDriver clients) keep the baseline.
import { createRequire } from 'node:module';
import { DEFAULT_VIEWPORT, type EmulationOptions, type EmulationState } from './agent-api.js';
import { DEFAULT_CHROME_PROFILE } from '../stealth/fingerprint.js';

// The process zone: Date/Intl in the sandbox already use it, so it needs no wrapping
export const HOST_TIMEZONE = (() => {
  try { return new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
})();

export function defaultEmulation(userAgent?: string): EmulationState {
  return {
    viewport: { ...DEFAULT_VIEWPORT },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent: userAgent || DEFAULT_CHROME_PROFILE.userAgent,
    locale: 'en-US',
    timezoneId: HOST_TIMEZONE,
    geolocation: null,
    colorScheme: 'light',
    reducedMotion: 'no-preference',
    offline: false,
  };
}

// Playwright's device table; playwright-core is heavy to load (~0.4 s), so only when a device is named
let loadedDevices: Record<string, any> | null = null;
export function deviceTable(): Record<string, any> {
  if (!loadedDevices) {
    const require = createRequire(import.meta.url);
    loadedDevices = require('playwright-core').devices as Record<string, any>;
  }
  return loadedDevices;
}

function findDevice(name: string): any {
  const table = deviceTable();
  const d = table[name] ?? table[Object.keys(table).find(k => k.toLowerCase() === name.toLowerCase()) ?? ''];
  if (!d) {
    const needle = name.toLowerCase();
    const close = Object.keys(table).filter(k => k.toLowerCase().includes(needle.split(/\s+/)[0] || needle)).slice(0, 10);
    throw new Error(`Unknown device "${name}"${close.length ? `. Similar: ${close.join(', ')}` : ''}`);
  }
  return d;
}

export interface ScreenSize { width: number; height: number }

// Common desktop monitor resolutions: an emulated desktop viewport sits on the smallest that holds it
const DESKTOP_SCREENS: ScreenSize[] = [
  { width: 1366, height: 768 }, { width: 1440, height: 900 }, { width: 1536, height: 864 }, { width: 1920, height: 1080 },
  { width: 2560, height: 1440 }, { width: 3440, height: 1440 }, { width: 3840, height: 2160 },
];
const STEALTH_SCREEN: ScreenSize = { width: DEFAULT_CHROME_PROFILE.screenWidth, height: DEFAULT_CHROME_PROFILE.screenHeight };
// Browser chrome (tabs, address bar) above the viewport of a desktop window
const DESKTOP_CHROME_HEIGHT = 85;

// The screen behind the next emulation state. A screen equal to the viewport is a headless tell, so:
// no device/viewport asked for keeps the current screen (initially the stealth 1920x1080); a device
// brings its own physical screen; a desktop viewport gets the stealth screen, or a larger common
// monitor when the window would not fit on it.
export function resolveScreen(current: ScreenSize | null, opts: EmulationOptions, next: EmulationState): ScreenSize | null {
  if (opts.device !== undefined) {
    const d = findDevice(opts.device);
    if (d.screen && !opts.viewport) return { width: d.screen.width, height: d.screen.height };
  }
  if (opts.device === undefined && !opts.viewport) return current;
  const vp = next.viewport;
  if (next.isMobile) {
    // a phone/tablet screen is the viewport plus the browser and system bars
    return { width: vp.width, height: Math.max(vp.height, Math.round(vp.height * 1.3)) };
  }
  const fits = (s: ScreenSize) => s.width >= vp.width && s.height >= vp.height + DESKTOP_CHROME_HEIGHT;
  if (fits(STEALTH_SCREEN)) return null;
  return DESKTOP_SCREENS.find(fits) ?? { width: vp.width, height: vp.height + DESKTOP_CHROME_HEIGHT + 40 };
}

export function deviceNames(): string[] {
  return Object.keys(deviceTable());
}

// Current state + options -> next state. Options not given keep their current value; a device sets
// viewport/scale/mobile/touch/userAgent first and explicit options override it.
export function resolveEmulation(current: EmulationState, opts: EmulationOptions): EmulationState {
  const next: EmulationState = {
    ...current,
    viewport: { ...current.viewport },
    geolocation: current.geolocation ? { ...current.geolocation } : null,
  };
  if (opts.device !== undefined) {
    const d = findDevice(opts.device);
    next.viewport = { width: d.viewport.width, height: d.viewport.height };
    next.deviceScaleFactor = d.deviceScaleFactor;
    next.isMobile = !!d.isMobile;
    next.hasTouch = !!d.hasTouch;
    next.userAgent = d.userAgent;
  }
  if (opts.viewport) {
    const { width, height } = opts.viewport;
    if (!(width > 0) || !(height > 0)) throw new Error(`Invalid viewport ${width}x${height}`);
    next.viewport = { width: Math.round(width), height: Math.round(height) };
  }
  if (opts.deviceScaleFactor !== undefined) {
    if (!(opts.deviceScaleFactor > 0)) throw new Error(`Invalid deviceScaleFactor ${opts.deviceScaleFactor}`);
    next.deviceScaleFactor = opts.deviceScaleFactor;
  }
  if (opts.isMobile !== undefined) next.isMobile = opts.isMobile;
  if (opts.hasTouch !== undefined) next.hasTouch = opts.hasTouch;
  if (opts.userAgent !== undefined) next.userAgent = opts.userAgent;
  if (opts.locale !== undefined) {
    try {
      next.locale = Intl.getCanonicalLocales(opts.locale)[0];
    } catch {
      throw new Error(`Invalid locale "${opts.locale}"`);
    }
  }
  if (opts.timezoneId !== undefined) {
    try {
      // validated, but kept as given: ICU would rename e.g. Asia/Kolkata to Asia/Calcutta
      new Intl.DateTimeFormat('en-US', { timeZone: opts.timezoneId });
      next.timezoneId = opts.timezoneId;
    } catch {
      throw new Error(`Invalid timezone ID "${opts.timezoneId}"`);
    }
  }
  if (opts.geolocation !== undefined) {
    const g = opts.geolocation;
    if (g === null) next.geolocation = null;
    else {
      if (!(g.latitude >= -90 && g.latitude <= 90)) throw new Error(`Invalid latitude ${g.latitude}`);
      if (!(g.longitude >= -180 && g.longitude <= 180)) throw new Error(`Invalid longitude ${g.longitude}`);
      if (g.accuracy !== undefined && !(g.accuracy >= 0)) throw new Error(`Invalid accuracy ${g.accuracy}`);
      next.geolocation = { latitude: g.latitude, longitude: g.longitude, accuracy: g.accuracy ?? 0 };
    }
  }
  if (opts.colorScheme !== undefined) next.colorScheme = opts.colorScheme;
  if (opts.reducedMotion !== undefined) next.reducedMotion = opts.reducedMotion;
  if (opts.offline !== undefined) next.offline = opts.offline;
  return next;
}

// "de-DE" -> ["de-DE", "de"]; what navigator.languages and Accept-Language list
export function localeLanguages(locale: string): string[] {
  const base = locale.split('-')[0];
  return base && base !== locale ? [locale, base] : [locale];
}

// Accept-Language as Chrome sends it for a single UI locale: "de-DE,de;q=0.9"
export function acceptLanguageFor(locale: string): string {
  const langs = localeLanguages(locale);
  return langs.map((l, i) => (i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i / 10).toFixed(1)}`)).join(',');
}

// What the sandbox reads (live) for window/navigator/screen/Intl/Date
export interface SandboxEnv {
  viewport: { width: number; height: number };
  screen: { width: number; height: number };
  // screen minus the taskbar (desktop) / the same as screen (mobile)
  screenAvail: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  userAgent: string;
  language: string;
  languages: string[];
  // null: leave Intl's default locale / the process timezone alone
  locale: string | null;
  timezoneId: string | null;
  geolocation: { latitude: number; longitude: number; accuracy: number } | null;
  colorScheme: 'light' | 'dark' | 'no-preference';
  reducedMotion: 'reduce' | 'no-preference';
  offline: boolean;
}

// Pages nobody emulates: what the sandbox always reported (CDP's synthetic layout is 1280x720)
export function baselineEnv(userAgent?: string): SandboxEnv {
  return {
    viewport: { width: 1280, height: 720 },
    screen: { ...STEALTH_SCREEN },
    screenAvail: { width: STEALTH_SCREEN.width, height: STEALTH_SCREEN.height - 40 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent: userAgent || DEFAULT_CHROME_PROFILE.userAgent,
    language: 'en-US',
    languages: ['en-US', 'en'],
    locale: null,
    timezoneId: null,
    geolocation: null,
    colorScheme: 'light',
    reducedMotion: 'no-preference',
    offline: false,
  };
}

// screen: from resolveScreen (null: the stealth screen)
export function envFromEmulation(state: EmulationState, screen: ScreenSize | null = null): SandboxEnv {
  const s = screen ?? STEALTH_SCREEN;
  return {
    viewport: { ...state.viewport },
    screen: { ...s },
    // desktop: a 40px taskbar; mobile: the whole screen
    screenAvail: { width: s.width, height: state.isMobile ? s.height : s.height - 40 },
    deviceScaleFactor: state.deviceScaleFactor,
    isMobile: state.isMobile,
    hasTouch: state.hasTouch,
    userAgent: state.userAgent,
    language: state.locale,
    languages: localeLanguages(state.locale),
    locale: state.locale,
    timezoneId: state.timezoneId === HOST_TIMEZONE ? null : state.timezoneId,
    geolocation: state.geolocation ? { ...state.geolocation } : null,
    colorScheme: state.colorScheme,
    reducedMotion: state.reducedMotion,
    offline: state.offline,
  };
}

// ── CSS media queries (Media Queries level 4 syntax: types, not/only, and/or, ranges) ─────────────

class UnknownFeature extends Error {}

const PX_PER: Record<string, number> = { px: 1, em: 16, rem: 16, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };

function parseValue(raw: string, env: SandboxEnv): number | string {
  const v = raw.trim();
  const ratio = /^(\d*\.?\d+)\s*\/\s*(\d*\.?\d+)$/.exec(v);
  if (ratio) return Number(ratio[1]) / Number(ratio[2]);
  const m = /^(-?\d*\.?\d+)([a-z%]*)$/i.exec(v);
  if (!m) return v.toLowerCase();
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (!unit) return n;
  if (unit in PX_PER) return n * PX_PER[unit];
  if (unit === 'vw') return (n * env.viewport.width) / 100;
  if (unit === 'vh') return (n * env.viewport.height) / 100;
  if (unit === 'dppx' || unit === 'x') return n;
  if (unit === 'dpi') return n / 96;
  if (unit === 'dpcm') return (n * 2.54) / 96;
  throw new UnknownFeature(unit);
}

function featureValue(name: string, env: SandboxEnv): number | string {
  const coarse = env.hasTouch;
  switch (name) {
    case 'width': return env.viewport.width;
    case 'height': return env.viewport.height;
    case 'device-width': return env.screen.width;
    case 'device-height': return env.screen.height;
    case 'aspect-ratio': return env.viewport.width / env.viewport.height;
    case 'device-aspect-ratio': return env.screen.width / env.screen.height;
    case 'orientation': return env.viewport.height >= env.viewport.width ? 'portrait' : 'landscape';
    case 'resolution': return env.deviceScaleFactor;
    case '-webkit-device-pixel-ratio': return env.deviceScaleFactor;
    case 'prefers-color-scheme': return env.colorScheme;
    case 'prefers-reduced-motion': return env.reducedMotion;
    case 'hover': case 'any-hover': return coarse ? 'none' : 'hover';
    case 'pointer': case 'any-pointer': return coarse ? 'coarse' : 'fine';
    case 'color': return 8;
    case 'color-index': return 0;
    case 'monochrome': return 0;
    case 'grid': return 0;
    case 'scan': return 'progressive';
    case 'update': return 'fast';
    case 'display-mode': return 'browser';
    case 'prefers-contrast': return 'no-preference';
    case 'forced-colors': return 'none';
    case 'inverted-colors': return 'none';
    case 'prefers-reduced-transparency': return 'no-preference';
    case 'prefers-reduced-data': return 'no-preference';
    case 'overflow-block': return 'scroll';
    case 'overflow-inline': return 'scroll';
    case 'dynamic-range': case 'video-dynamic-range': return 'standard';
    case 'color-gamut': return 'srgb';
    case 'scripting': return 'enabled';
    default: throw new UnknownFeature(name);
  }
}

const FALSY_KEYWORDS = new Set(['none', 'no-preference']);

function compare(a: number, op: string, b: number): boolean {
  const eps = 1e-9;
  switch (op) {
    case '<': return a < b - eps;
    case '<=': return a <= b + eps;
    case '>': return a > b + eps;
    case '>=': return a >= b - eps;
    default: return Math.abs(a - b) <= eps;
  }
}

function evalFeature(text: string, env: SandboxEnv): boolean {
  const t = text.trim().toLowerCase();
  // range syntax: "width >= 600px", "400px <= width < 700px"
  const range = /^(.+?)\s*(<=|>=|<|>|=)\s*(.+?)(?:\s*(<=|>=|<|>|=)\s*(.+))?$/.exec(t);
  if (range && !t.includes(':')) {
    const [, a, op1, b, op2, c] = range;
    const isName = (s: string) => /^[a-z-]+$/.test(s.trim());
    if (op2 !== undefined) {
      const actual = featureValue(b.trim(), env) as number;
      const lo = parseValue(a, env) as number;
      const hi = parseValue(c!, env) as number;
      return compare(lo, op1, actual) && compare(actual, op2, hi);
    }
    if (isName(a)) return compare(featureValue(a.trim(), env) as number, op1, parseValue(b, env) as number);
    return compare(parseValue(a, env) as number, op1, featureValue(b.trim(), env) as number);
  }
  const colon = t.indexOf(':');
  if (colon < 0) {
    // boolean context: true unless zero / none / no-preference
    const v = featureValue(t, env);
    return typeof v === 'number' ? v !== 0 : !FALSY_KEYWORDS.has(v);
  }
  let name = t.slice(0, colon).trim();
  const value = parseValue(t.slice(colon + 1), env);
  let op = '=';
  if (name.startsWith('min-')) { op = '>='; name = name.slice(4); }
  else if (name.startsWith('max-')) { op = '<='; name = name.slice(4); }
  else if (name.startsWith('-webkit-min-')) { op = '>='; name = '-webkit-' + name.slice(12); }
  else if (name.startsWith('-webkit-max-')) { op = '<='; name = '-webkit-' + name.slice(12); }
  const actual = featureValue(name, env);
  if (typeof actual === 'number' && typeof value === 'number') return compare(actual, op, value);
  return op === '=' && String(actual) === String(value);
}

// condition := 'not' in-parens | in-parens (('and' | 'or') in-parens)*
function evalCondition(src: string, env: SandboxEnv): boolean {
  let s = src.trim();
  const lower = s.toLowerCase();
  if (/^not\s*\(/.test(lower)) return !evalCondition(s.slice(3), env);
  const terms: string[] = [];
  const ops: string[] = [];
  while (s.length) {
    if (s[0] !== '(') throw new UnknownFeature(s);
    let depth = 0;
    let i = 0;
    for (; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth === 0) break;
    }
    if (depth !== 0) throw new UnknownFeature(s);
    terms.push(s.slice(1, i));
    s = s.slice(i + 1).trim();
    if (!s) break;
    const m = /^(and|or)\b\s*/i.exec(s);
    if (!m) throw new UnknownFeature(s);
    ops.push(m[1].toLowerCase());
    s = s.slice(m[0].length);
  }
  const evalTerm = (term: string) => (/^\s*(\(|not\s*\()/i.test(term) ? evalCondition(term, env) : evalFeature(term, env));
  if (ops.includes('or')) return terms.some(evalTerm);
  return terms.every(evalTerm);
}

function evalQuery(q: string, env: SandboxEnv): boolean {
  let s = q.trim();
  if (!s) return true;
  let negate = false;
  const prefix = /^(not|only)\s+(?!\()/i.exec(s);
  if (prefix) {
    negate = prefix[1].toLowerCase() === 'not';
    s = s.slice(prefix[0].length).trim();
  }
  let typeMatches = true;
  const type = /^([a-z-]+)\s*/i.exec(s);
  if (type && type[1].toLowerCase() !== 'not') {
    const t = type[1].toLowerCase();
    typeMatches = t === 'all' || t === 'screen';
    s = s.slice(type[0].length).trim();
    if (s) {
      const and = /^and\s+/i.exec(s);
      if (!and) throw new UnknownFeature(s);
      s = s.slice(and[0].length);
    }
  }
  const result = typeMatches && (s ? evalCondition(s, env) : true);
  return negate ? !result : result;
}

// window.matchMedia(query).matches; an unknown feature or malformed query matches nothing ("not all")
export function evaluateMediaQuery(query: string, env: SandboxEnv): boolean {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of String(query)) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts.some(p => {
    try {
      return evalQuery(p, env);
    } catch (e) {
      if (e instanceof UnknownFeature) return false;
      throw e;
    }
  });
}
