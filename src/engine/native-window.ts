// Page-realm half of the native engine's window emulation (installed by V8Sandbox in every context):
// live viewport/scroll/screen/navigator values, matchMedia, geolocation, alert/confirm/prompt,
// window.open, and Intl/Date honouring an emulated default locale and timezone.
// Everything is created inside the page realm; the host bridge `h` is only reachable through closures.

export interface WindowBridge {
  page: boolean;
  env(): {
    viewport: { width: number; height: number };
    screen: { width: number; height: number };
    screenAvail: { width: number; height: number };
    deviceScaleFactor: number;
    isMobile: boolean;
    hasTouch: boolean;
    userAgent: string;
    language: string;
    languages: string[];
    geolocation: { latitude: number; longitude: number; accuracy: number } | null;
  };
  mq(query: string): boolean;
  dialog(type: 'alert' | 'confirm' | 'prompt', message: string, defaultValue?: string): any;
  // Resolved URL when a new tab was opened (or the page navigated for _self), else null
  open(url: string, target: string): string | null;
}

export interface WindowControl {
  // Default timezone and locale of Date and Intl: null leaves the realm's own
  zone(tz: string | null, locale: string | null): void;
  installAfterStealth(): void;
  mediaChanged(): void;
  geoChanged(): void;
  fire(type: string): void;
  scrollBy(dx: number, dy: number): void;
}

// Part of the boot script of a page (runtime/v8-sandbox.ts)
export const WINDOW_SCRIPT = `(function installOrbisWindow(h, nav, own) {
  // own: the object behind the global one, where a definition does not pass the interceptors of the vm module
  const g = globalThis;
  const st = { tz: null, locale: null };
  const mkEvent = (type, init) => {
    let ev;
    try { ev = typeof g.Event === 'function' ? new g.Event(type, init) : null; } catch (e) { ev = null; }
    if (!ev) ev = { type, bubbles: !!(init && init.bubbles), defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    return ev;
  };
  const callHandler = (fn, thisArg, ev) => { try { typeof fn === 'function' ? fn.call(thisArg, ev) : fn && fn.handleEvent && fn.handleEvent(ev); } catch (e) { console.error(String(e && e.stack || e)); } };
  const fireWindow = (ev) => { if (typeof g.dispatchEvent === 'function') g.dispatchEvent(ev); };

  // [Replaceable] attributes: a page assignment shadows the live value, as in browsers
  const live = (name, get) => Object.defineProperty(own, name, {
    get, set(v) { Object.defineProperty(g, name, { value: v, writable: true, configurable: true, enumerable: true }); },
    configurable: true, enumerable: true,
  });
  live('innerWidth', () => h.env().viewport.width);
  live('innerHeight', () => h.env().viewport.height);
  live('outerWidth', () => h.env().viewport.width);
  live('outerHeight', () => h.env().viewport.height);
  live('devicePixelRatio', () => h.env().deviceScaleFactor);
  live('visualViewport', () => ({ width: h.env().viewport.width, height: h.env().viewport.height, scale: 1, offsetLeft: 0, offsetTop: 0, pageLeft: sx, pageTop: sy, addEventListener() {}, removeEventListener() {} }));

  // Window scroll position: no layout, so only the lower bound (0) is enforced
  let sx = 0, sy = 0;
  live('scrollX', () => sx); live('pageXOffset', () => sx);
  live('scrollY', () => sy); live('pageYOffset', () => sy);
  const scrollToXY = (x, y) => {
    const nx = Math.max(0, Number.isFinite(x) ? x : sx);
    const ny = Math.max(0, Number.isFinite(y) ? y : sy);
    if (nx === sx && ny === sy) return;
    sx = nx; sy = ny;
    // The scroll event targets the document and bubbles to the window
    const doc = g.document;
    const ev = mkEvent('scroll', { bubbles: true });
    if (doc && typeof doc.dispatchEvent === 'function') doc.dispatchEvent(ev);
    else fireWindow(ev);
  };
  const args = (a, b, rel) => {
    if (a !== null && typeof a === 'object') return [Number(a.left ?? (rel ? 0 : sx)), Number(a.top ?? (rel ? 0 : sy))];
    return [Number(a) || 0, Number(b) || 0];
  };
  own.scrollTo = function scrollTo(a, b) { const [x, y] = args(a, b, false); scrollToXY(x, y); };
  own.scroll = own.scrollTo;
  own.scrollBy = function scrollBy(a, b) { const [x, y] = args(a, b, true); scrollToXY(sx + x, sy + y); };

  // matchMedia: matches is live; change listeners fire when emulation changes the result
  const watched = new Set();
  class MediaQueryList {
    constructor(media) { this._media = String(media).trim(); this._l = new Set(); this._on = null; this._last = h.mq(this._media); }
    get media() { return this._media.replace(/\\s+/g, ' ').toLowerCase(); }
    get matches() { return h.mq(this._media); }
    get onchange() { return this._on; }
    set onchange(f) { this._on = typeof f === 'function' ? f : null; this._last = h.mq(this._media); watched.add(this); }
    addListener(f) { this.addEventListener('change', f); }
    removeListener(f) { this.removeEventListener('change', f); }
    addEventListener(type, f) { if (type === 'change' && f) { this._l.add(f); this._last = h.mq(this._media); watched.add(this); } }
    removeEventListener(type, f) { if (type === 'change') this._l.delete(f); }
    dispatchEvent(ev) { if (this._on) callHandler(this._on, this, ev); for (const f of [...this._l]) callHandler(f, this, ev); return !ev.defaultPrevented; }
  }
  own.MediaQueryList = MediaQueryList;
  own.matchMedia = function matchMedia(query) {
    if (arguments.length === 0) throw new TypeError("Failed to execute 'matchMedia' on 'Window': 1 argument required, but only 0 present.");
    return new MediaQueryList(query);
  };

  // navigator: live accessors, defined before the stealth script so its own definitions stay configurable
  const navLive = (name, get) => Object.defineProperty(nav, name, { get, configurable: true, enumerable: true });
  navLive('userAgent', () => h.env().userAgent);
  navLive('appVersion', () => h.env().userAgent.replace(/^Mozilla\\//, ''));
  // As the browser the user agent names says it
  const engine = () => { const ua = h.env().userAgent; return /\\bGecko\\/|\\bFirefox\\//.test(ua) ? 'gecko' : /\\bChrom(e|ium)\\//.test(ua) ? 'chrome' : /\\bAppleWebKit\\//.test(ua) ? 'webkit' : ''; };
  // Workers do not have these
  if (h.page) {
    navLive('vendor', () => ({ chrome: 'Google Inc.', webkit: 'Apple Computer, Inc.' })[engine()] || '');
    navLive('vendorSub', () => '');
    navLive('productSub', () => (engine() === 'gecko' ? '20100101' : '20030107'));
    navLive('doNotTrack', () => (engine() === 'gecko' ? 'unspecified' : null));
  }
  navLive('product', () => 'Gecko');
  navLive('appName', () => 'Netscape');
  navLive('appCodeName', () => 'Mozilla');
  navLive('language', () => h.env().language);
  navLive('languages', () => Object.freeze([...h.env().languages]));
  navLive('maxTouchPoints', () => (h.env().hasTouch ? 5 : 0));

  // Geolocation: the emulated position, or PERMISSION_DENIED when none is set
  const watches = new Map();
  let watchId = 0;
  const report = (ok, err) => {
    // the position at the time of the request, delivered asynchronously
    const at = h.env().geolocation;
    const loc = at && { latitude: at.latitude, longitude: at.longitude, accuracy: at.accuracy };
    g.setTimeout(() => {
      if (loc) {
        const coords = { latitude: loc.latitude, longitude: loc.longitude, accuracy: loc.accuracy, altitude: null, altitudeAccuracy: null, heading: null, speed: null };
        coords.toJSON = () => ({ ...coords, toJSON: undefined });
        const pos = { coords, timestamp: Date.now() };
        pos.toJSON = () => ({ coords: coords.toJSON(), timestamp: pos.timestamp });
        if (typeof ok === 'function') ok(pos);
      } else if (typeof err === 'function') {
        err({ code: 1, message: 'User denied Geolocation', PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
      }
    }, 0);
  };
  const geolocation = {
    getCurrentPosition(ok, err) { report(ok, err); },
    watchPosition(ok, err) { const id = ++watchId; watches.set(id, { ok, err }); report(ok, err); return id; },
    clearWatch(id) { watches.delete(Number(id)); },
  };
  navLive('geolocation', () => geolocation);

  // Dialogs: answered synchronously by the page's dialog policy
  own.alert = function alert(message) { h.dialog('alert', arguments.length ? String(message) : ''); };
  own.confirm = function confirm(message) { return !!h.dialog('confirm', arguments.length ? String(message) : ''); };
  own.prompt = function prompt(message, defaultValue) {
    const r = h.dialog('prompt', arguments.length ? String(message) : '', defaultValue === undefined ? '' : String(defaultValue));
    return r === null || r === undefined ? null : String(r);
  };
  own.print = function print() {};

  own.open = function open(url, target) {
    const u = url === undefined || url === null || url === '' ? 'about:blank' : String(url);
    const t = target === undefined || target === null || target === '' ? '_blank' : String(target);
    const href = h.open(u, t);
    if (href === null) return null;
    if (t === '_self' || t === '_top' || t === '_parent') return g;
    let closed = false;
    return {
      get closed() { return closed; },
      close() { closed = true; },
      focus() {}, blur() {}, postMessage() {},
      location: { href },
      opener: g,
      document: null,
    };
  };

  // ── Intl / Date: default locale and timezone ──────────────────────────────────────────────────
  // Installed when a page first gets one: most never do, and it is a large part of the setup
  const OD = Date;
  const ODTF = Intl.DateTimeFormat;
  let zoned = false;
  const installZone = () => {
  const P = OD.prototype;
  const orig = {};
  for (const k of Object.getOwnPropertyNames(P)) if (typeof P[k] === 'function') orig[k] = P[k];
  const getTime = (d) => orig.getTime.call(d);

  const fmts = new Map();
  const partsFmt = (tz) => {
    let f = fmts.get(tz);
    if (!f) {
      f = new ODTF('en-US', { timeZone: tz, hourCycle: 'h23', era: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
      fmts.set(tz, f);
    }
    return f;
  };
  let cacheTz = null;
  const cache = new Map();
  // Milliseconds to add to a UTC time to get the wall-clock time in the emulated zone
  const offsetAt = (t) => {
    if (!Number.isFinite(t)) return 0;
    if (cacheTz !== st.tz) { cache.clear(); cacheTz = st.tz; }
    // zone transitions fall on quarter hours
    const key = Math.floor(t / 900000);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const parts = partsFmt(st.tz).formatToParts(new OD(t));
    const v = {};
    for (const p of parts) v[p.type] = p.value;
    let year = Number(v.year);
    if (/^B/.test(v.era || '')) year = 1 - year;
    const w = new OD(0);
    orig.setUTCFullYear.call(w, year, Number(v.month) - 1, Number(v.day));
    orig.setUTCHours.call(w, Number(v.hour) % 24, Number(v.minute), Number(v.second), 0);
    const tSec = t - (((t % 1000) + 1000) % 1000);
    const off = getTime(w) - tSec;
    // a memory guard for pages that format dates across many centuries
    if (cache.size > 100000) cache.clear();
    cache.set(key, off);
    return off;
  };
  // Wall-clock time in the emulated zone -> UTC, as V8 resolves local times: in a fall-back overlap
  // the earlier instant, in a spring-forward gap the offset from before the transition (02:30 in a
  // skipped hour becomes 03:30 of the new offset)
  const DAY = 86400000;
  const localToUtc = (wall) => {
    if (!Number.isFinite(wall)) return NaN;
    const before = offsetAt(wall - DAY);
    const after = offsetAt(wall + DAY);
    const valid = [before, after].map((o) => wall - o).filter((t) => offsetAt(t) === wall - t);
    if (valid.length) return Math.min(...valid);
    // gap: the offset in effect before it
    return wall - before;
  };
  const shifted = (d) => { const t = getTime(d); return new OD(t + offsetAt(t)); };

  for (const name of ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']) {
    const get = orig['get' + name];
    const getUTC = orig['getUTC' + name];
    Object.defineProperty(P, 'get' + name, { value: { ['get' + name]() {
      if (!st.tz) return get.call(this);
      const t = getTime(this);
      return t !== t ? NaN : getUTC.call(new OD(t + offsetAt(t)));
    } }['get' + name], writable: true, configurable: true });
    if (name === 'Day') continue;
    const set = orig['set' + name];
    const setUTC = orig['setUTC' + name];
    Object.defineProperty(P, 'set' + name, { value: { ['set' + name](...a) {
      if (!st.tz) return set.apply(this, a);
      const t = getTime(this);
      if (t !== t && name !== 'FullYear') return NaN;
      const local = t !== t ? new OD(0) : new OD(t + offsetAt(t));
      setUTC.apply(local, a);
      return orig.setTime.call(this, localToUtc(getTime(local)));
    } }['set' + name], writable: true, configurable: true });
  }
  if (orig.getYear) Object.defineProperty(P, 'getYear', { value: function getYear() { const y = P.getFullYear.call(this); return y !== y ? NaN : y - 1900; }, writable: true, configurable: true });
  Object.defineProperty(P, 'getTimezoneOffset', { value: function getTimezoneOffset() {
    if (!st.tz) return orig.getTimezoneOffset.call(this);
    const t = getTime(this);
    return t !== t ? NaN : -offsetAt(t) / 60000;
  }, writable: true, configurable: true });

  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const yearStr = (y) => (y >= 0 ? pad(y, 4) : '-' + pad(-y, 6));
  const datePart = (l) => DAYS[orig.getUTCDay.call(l)] + ' ' + MONTHS[orig.getUTCMonth.call(l)] + ' ' + pad(orig.getUTCDate.call(l)) + ' ' + yearStr(orig.getUTCFullYear.call(l));
  const zoneName = (t) => {
    try {
      const p = new ODTF(st.locale || undefined, { timeZone: st.tz, timeZoneName: 'long' }).formatToParts(new OD(t)).find((x) => x.type === 'timeZoneName');
      return p ? p.value : st.tz;
    } catch (e) { return st.tz; }
  };
  const timePart = (d, l) => {
    const t = getTime(d);
    const off = Math.round(offsetAt(t) / 60000);
    const sign = off >= 0 ? '+' : '-';
    return pad(orig.getUTCHours.call(l)) + ':' + pad(orig.getUTCMinutes.call(l)) + ':' + pad(orig.getUTCSeconds.call(l)) +
      ' GMT' + sign + pad(Math.floor(Math.abs(off) / 60)) + pad(Math.abs(off) % 60) + ' (' + zoneName(t) + ')';
  };
  const method = (name, fn) => {
    Object.defineProperty(fn, 'name', { value: name });
    Object.defineProperty(P, name, { value: fn, writable: true, configurable: true });
  };
  method('toString', function () {
    if (!st.tz) return orig.toString.call(this);
    if (getTime(this) !== getTime(this)) return 'Invalid Date';
    const l = shifted(this);
    return datePart(l) + ' ' + timePart(this, l);
  });
  method('toDateString', function () {
    if (!st.tz) return orig.toDateString.call(this);
    if (getTime(this) !== getTime(this)) return 'Invalid Date';
    return datePart(shifted(this));
  });
  method('toTimeString', function () {
    if (!st.tz) return orig.toTimeString.call(this);
    if (getTime(this) !== getTime(this)) return 'Invalid Date';
    return timePart(this, shifted(this));
  });
  const withTz = (o) => (st.tz && (o === undefined || o === null || o.timeZone === undefined) ? { ...(o || {}), timeZone: st.tz } : o);
  const loc = (l) => (l === undefined && st.locale ? st.locale : l);
  for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
    const o = orig[name];
    method(name, function (locales, options) { return o.call(this, loc(locales), withTz(options)); });
  }

  // Strings without an explicit zone are local time; date-only ISO forms are UTC (ECMAScript)
  const EXPLICIT_ZONE = /(?:\\d|\\s)z$|\\b(?:gmt|utc|ut)\\b|\\b[ecmp][sd]t\\b|[+-]\\d\\d:?\\d\\d(?:\\s*\\(.*\\))?$/i;
  const parseLocal = (s) => {
    const t = OD.parse(s);
    if (t !== t || !st.tz) return t;
    const str = String(s).trim();
    if (/^[+-]?\\d{4,6}(-\\d\\d(-\\d\\d)?)?$/.test(str) || EXPLICIT_ZONE.test(str)) return t;
    // The realm parsed it as process-zone wall time: re-read that wall time in the emulated zone
    const wall = t - orig.getTimezoneOffset.call(new OD(t)) * 60000;
    return localToUtc(wall);
  };
  const DateShim = function Date(...a) {
    if (!new.target) return P.toString.call(new OD());
    if (st.tz) {
      if (a.length >= 2) {
        const wall = OD.UTC(...a);
        return Reflect.construct(OD, [localToUtc(wall)], new.target);
      }
      if (a.length === 1 && typeof a[0] === 'string') return Reflect.construct(OD, [parseLocal(a[0])], new.target);
    }
    return Reflect.construct(OD, a, new.target);
  };
  Object.defineProperty(DateShim, 'length', { value: 7 });
  DateShim.prototype = P;
  Object.defineProperty(P, 'constructor', { value: DateShim, writable: true, configurable: true, enumerable: false });
  DateShim.now = OD.now;
  DateShim.UTC = OD.UTC;
  DateShim.parse = function parse(s) { return parseLocal(String(s)); };
  // A page may have put its own clock there by now
  if (g.Date === OD) g.Date = DateShim;

  // Intl constructors: the emulated locale (and zone for DateTimeFormat) when the caller gives none
  for (const name of ['DateTimeFormat', 'NumberFormat', 'Collator', 'PluralRules', 'RelativeTimeFormat', 'ListFormat', 'DisplayNames', 'Segmenter', 'DurationFormat']) {
    const O = Intl[name];
    if (typeof O !== 'function') continue;
    const tzAware = name === 'DateTimeFormat';
    const W = { [name]: function (locales, options) {
      const l = loc(locales);
      const o = tzAware ? withTz(options) : options;
      return new.target ? Reflect.construct(O, [l, o], new.target) : O(l, o);
    } }[name];
    W.prototype = O.prototype;
    Object.defineProperty(O.prototype, 'constructor', { value: W, writable: true, configurable: true, enumerable: false });
    W.supportedLocalesOf = O.supportedLocalesOf;
    Object.defineProperty(Intl, name, { value: W, writable: true, configurable: true, enumerable: false });
  }
  const protoLocale = (proto, name) => {
    const o = proto[name];
    if (typeof o !== 'function') return;
    Object.defineProperty(proto, name, { value: { [name](locales, ...rest) { return o.call(this, loc(locales), ...rest); } }[name], writable: true, configurable: true });
  };
  protoLocale(Number.prototype, 'toLocaleString');
  protoLocale(BigInt.prototype, 'toLocaleString');
  protoLocale(String.prototype, 'toLocaleUpperCase');
  protoLocale(String.prototype, 'toLocaleLowerCase');
  const lc = String.prototype.localeCompare;
  Object.defineProperty(String.prototype, 'localeCompare', { value: function localeCompare(that, locales, options) { return lc.call(this, that, loc(locales), options); }, writable: true, configurable: true });
  };

  return {
    zone(tz, locale) {
      st.tz = tz;
      st.locale = locale;
      if (zoned || (!tz && !locale)) return;
      zoned = true;
      installZone();
    },
    installAfterStealth() {
      navLive('languages', () => Object.freeze([...h.env().languages]));
      const orientation = {};
      Object.defineProperty(orientation, 'type', { get: () => (h.env().screen.height >= h.env().screen.width ? 'portrait-primary' : 'landscape-primary'), enumerable: true });
      Object.defineProperty(orientation, 'angle', { get: () => (h.env().isMobile && h.env().screen.width > h.env().screen.height ? 90 : 0), enumerable: true });
      orientation.addEventListener = () => {};
      orientation.removeEventListener = () => {};
      const screenObj = { // Screen.prototype
        get width() { return h.env().screen.width; },
        get height() { return h.env().screen.height; },
        get availWidth() { return h.env().screenAvail.width; },
        get availHeight() { return h.env().screenAvail.height; },
        get availLeft() { return 0; },
        get availTop() { return 0; },
        get colorDepth() { return 24; },
        get pixelDepth() { return 24; },
        get orientation() { return orientation; },
      };
      Object.defineProperty(screenObj, Symbol.toStringTag, { value: 'Screen', configurable: true });
      own.screen = Object.create(screenObj);
    },
    mediaChanged() {
      for (const m of [...watched]) {
        const now = h.mq(m._media);
        if (now === m._last) continue;
        m._last = now;
        const ev = mkEvent('change', {});
        try { ev.matches = now; ev.media = m.media; } catch (e) {}
        m.dispatchEvent(ev);
      }
    },
    geoChanged() { for (const w of watches.values()) report(w.ok, w.err); },
    fire(type) { fireWindow(mkEvent(type, {})); },
    scrollBy(dx, dy) { scrollToXY(sx + dx, sy + dy); },
  };
})`;
