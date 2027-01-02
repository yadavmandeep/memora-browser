// document.fonts, FontFace, FontFaceSetLoadEvent, as page code: the body of a function that gets `host` and returns
// them. Orbis draws no text, so it loads fonts only when a page asks for it: load() downloads the file and checks that it
// is a font. host.fetch(url): bytes; host.sheets(): [{ rules, base }], the @font-face rules of the document; host.base()
export const FONTS = `
const g = globalThis;
const { EventTarget, Event, Promise, DOMException, Uint8Array, URL } = g;
const syntax = (why) => new DOMException(why, 'SyntaxError');
const isFont = (bytes) => { const b = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength)); return /^(wOF2|wOFF|OTTO|true|ttcf|\\0\\x01\\0\\0)$/.test(String.fromCharCode(...b)); };
const split = (text) => text.split(/,(?![^(]*\\))/).map((s) => s.trim()).filter(Boolean);
const plain = (family) => family.trim().replace(/^(["'])(.*)\\1$/, '$2').toLowerCase();
const DESCRIPTORS = { style: 'normal', weight: 'normal', stretch: 'normal', unicodeRange: 'U+0-10FFFF', variant: 'normal', featureSettings: 'normal', display: 'auto', ascentOverride: 'normal', descentOverride: 'normal', lineGapOverride: 'normal', sizeAdjust: '100%' };

const parts = new WeakMap();
class FontFace {
  constructor(family, source, descriptors) {
    if (arguments.length < 2) throw new TypeError("Failed to construct 'FontFace': 2 arguments required, but only " + arguments.length + ' present.');
    const me = { family: String(family), status: 'unloaded', values: { ...DESCRIPTORS }, urls: [], sets: new Set(), base: undefined };
    for (const k in DESCRIPTORS) if (descriptors && descriptors[k] !== undefined) me.values[k] = String(descriptors[k]);
    me.loaded = new Promise((done, failed) => { me.done = done; me.failed = failed; });
    // A page that does not look at the result is not told either, as in browsers
    me.loaded.catch(() => {});
    parts.set(this, me);
    const buffer = source !== null && typeof source === 'object' ? (source.buffer ? source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength) : source) : null;
    if (buffer && 'byteLength' in buffer) {
      if (isFont(buffer)) { me.status = 'loaded'; me.done(this); }
      else settle(this, syntax('Invalid font data in ArrayBuffer.'));
      return;
    }
    const list = split(String(source));
    for (const s of list) {
      const m = /^url\\(\\s*(?:"([^"]*)"|'([^']*)'|([^\\s)"']*))\\s*\\)/i.exec(s);
      if (m) me.urls.push(m[1] ?? m[2] ?? m[3]);
      else if (!/^local\\(/i.test(s)) { settle(this, syntax("The source provided ('" + source + "') could not be parsed as a value list.")); return; }
    }
    if (!list.length) settle(this, syntax("The source provided ('') could not be parsed as a value list."));
  }
  get family() { return parts.get(this).family; }
  set family(v) { parts.get(this).family = String(v); }
  get status() { return parts.get(this).status; }
  get loaded() { return parts.get(this).loaded; }
  load() {
    const me = parts.get(this);
    if (me.status !== 'unloaded') return me.loaded;
    me.status = 'loading';
    for (const set of me.sets) began(set, this);
    (async () => {
      for (const url of me.urls) {
        try { if (isFont(await host.fetch(new URL(url, me.base || host.base()).href))) return settle(this); } catch (e) { /* the next one */ }
      }
      settle(this, new DOMException('A network error occurred.', 'NetworkError'));
    })();
    return me.loaded;
  }
}
for (const k in DESCRIPTORS) Object.defineProperty(FontFace.prototype, k, { get() { return parts.get(this).values[k]; }, set(v) { parts.get(this).values[k] = String(v); }, enumerable: true, configurable: true });
const settle = (face, error) => {
  const me = parts.get(face);
  me.status = error ? 'error' : 'loaded';
  if (error) me.failed(error); else me.done(face);
  for (const set of me.sets) ended(set, face);
};

class FontFaceSetLoadEvent extends Event { constructor(t, i) { super(t, i); this.fontfaces = Object.freeze([...((i && i.fontfaces) || [])]); } }

// Faces of the @font-face rules, made when a page asks for their family
const declared = new Map();
const facesOf = (family) => {
  const out = [];
  for (const { rules, base } of host.sheets()) for (const text of rules) {
    const values = {};
    for (const m of text.slice(text.indexOf('{') + 1).matchAll(/([\\w-]+)\\s*:\\s*((?:"[^"]*"|'[^']*'|\\([^)]*\\)|[^;}"'(])*)/g)) values[m[1].toLowerCase()] = m[2].trim();
    if (!values.src || plain(values['font-family'] || '') !== family) continue;
    const key = base + ' ' + text;
    if (!declared.has(key)) {
      const face = new FontFace(plain(values['font-family']), values.src, { style: values['font-style'], weight: values['font-weight'], stretch: values['font-stretch'], unicodeRange: values['unicode-range'], display: values['font-display'] });
      parts.get(face).base = base;
      if (base) parts.get(face).family = values['font-family'].replace(/^(["'])(.*)\\1$/, '$2');
      declared.set(key, face);
    }
    out.push(declared.get(key));
  }
  return out;
};

const SIZE = /(?:^|\\s)(?:[\\d.]+(?:px|em|rem|ex|ch|vh|vw|pt|pc|in|cm|mm|q|%)|xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)(?:\\s*\\/\\s*\\S+)?\\s+(.+)$/i;
const weightOf = (text) => { const m = /(?:^|\\s)(normal|bold|[1-9]\\d{0,2}|1000)(?=\\s|$)/.exec(text); return !m || m[1] === 'normal' ? 400 : m[1] === 'bold' ? 700 : Number(m[1]); };
const covers = (face, text) => {
  const ranges = face.unicodeRange.split(',').map((r) => { const m = /U\\+([\\da-f?]+)(?:-([\\da-f]+))?/i.exec(r); return m ? [parseInt(m[1].replace(/\\?/g, '0'), 16), parseInt(m[2] || m[1].replace(/\\?/g, 'f'), 16)] : [0, 0x10ffff]; });
  return [...text].some((ch) => ranges.some(([a, b]) => ch.codePointAt(0) >= a && ch.codePointAt(0) <= b));
};
const resolved = (set, font) => {
  const m = SIZE.exec(font);
  if (!m) return null;
  const before = font.slice(0, m.index);
  const want = weightOf(before), slanted = /\\b(italic|oblique)\\b/i.test(before);
  const out = [];
  for (const name of split(m[1]).map(plain)) {
    let all = [...sets.get(set).faces].filter((f) => plain(f.family) === name).concat(facesOf(name));
    if (all.some((f) => /italic|oblique/.test(f.style) === slanted)) all = all.filter((f) => /italic|oblique/.test(f.style) === slanted);
    // Of a family the nearest weight counts; "400 700" is a range
    const away = (f) => { const [a, b = a] = f.weight.split(/\\s+/).map(weightOf); return want < a ? a - want : want > b ? want - b : 0; };
    const least = Math.min(...all.map(away));
    out.push(...all.filter((f) => away(f) === least));
  }
  return out;
};

const sets = new WeakMap();
class FontFaceSet extends EventTarget {
  constructor() {
    if (sets.has(FontFaceSet)) throw new TypeError("Failed to construct 'FontFaceSet': Illegal constructor");
    super();
    sets.set(this, { faces: new Set(), loading: new Set(), loaded: [], failed: [], ready: Promise.resolve(this) });
    this.onloading = this.onloadingdone = this.onloadingerror = null;
  }
  get status() { return sets.get(this).loading.size ? 'loading' : 'loaded'; }
  get ready() { return sets.get(this).ready; }
  get size() { return sets.get(this).faces.size; }
  add(face) {
    if (!parts.has(face)) throw new TypeError("Failed to execute 'add' on 'FontFaceSet': parameter 1 is not of type 'FontFace'.");
    sets.get(this).faces.add(face);
    parts.get(face).sets.add(this);
    if (face.status === 'loading') began(this, face);
    return this;
  }
  delete(face) { if (parts.has(face)) parts.get(face).sets.delete(this); if (sets.get(this).loading.has(face)) ended(this, face); return sets.get(this).faces.delete(face); }
  clear() { for (const f of [...sets.get(this).faces]) this.delete(f); }
  has(face) { return sets.get(this).faces.has(face); }
  forEach(fn, self) { for (const f of this) fn.call(self, f, f, this); }
  entries() { return sets.get(this).faces.entries(); }
  keys() { return sets.get(this).faces.keys(); }
  values() { return sets.get(this).faces.values(); }
  // Whether nothing is missing: a family nobody declared is none that is waited for
  check(font, text = ' ') {
    if (!arguments.length) throw new TypeError("Failed to execute 'check' on 'FontFaceSet': 1 argument required, but only 0 present.");
    const faces = resolved(this, String(font));
    if (!faces) throw syntax("Failed to execute 'check' on 'FontFaceSet': Could not resolve '" + font + "' as a font.");
    return faces.every((f) => f.status === 'loaded' || !covers(f, String(text)));
  }
  load(font, text = ' ') {
    if (!arguments.length) return Promise.reject(new TypeError("Failed to execute 'load' on 'FontFaceSet': 1 argument required, but only 0 present."));
    const faces = resolved(this, String(font));
    if (!faces) return Promise.reject(syntax("Could not resolve '" + font + "' as a font."));
    return Promise.all(faces.filter((f) => covers(f, String(text))).map((f) => f.load()));
  }
}
FontFaceSet.prototype[Symbol.iterator] = FontFaceSet.prototype.values;
const fire = (set, type, fontfaces) => { const e = new FontFaceSetLoadEvent(type, { fontfaces }); if (typeof set['on' + type] === 'function') try { set['on' + type](e); } catch (err) { host.report(err); } set.dispatchEvent(e); };
const began = (set, face) => {
  const me = sets.get(set);
  if (!me.loading.size) { me.ready = new Promise((r) => { me.isReady = r; }); fire(set, 'loading', []); }
  me.loading.add(face);
};
const ended = (set, face) => {
  const me = sets.get(set);
  if (!me.loading.delete(face)) return;
  (face.status === 'loaded' ? me.loaded : me.failed).push(face);
  if (me.loading.size) return;
  const loaded = me.loaded.splice(0), failed = me.failed.splice(0);
  fire(set, 'loadingdone', loaded);
  if (failed.length) fire(set, 'loadingerror', failed);
  me.isReady(set);
};
for (const C of [FontFace, FontFaceSet, FontFaceSetLoadEvent]) Object.defineProperty(C.prototype, Symbol.toStringTag, { value: C.name, configurable: true });
const fonts = new FontFaceSet();
sets.set(FontFaceSet, null);
return { fonts, FontFace, FontFaceSet, FontFaceSetLoadEvent };
`;
