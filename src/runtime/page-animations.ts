// The Web Animations API as page code: the body of a function that gets `host` and returns the classes. Compiled when a
// page first asks for one of them.
//
// Nothing is painted, but time is real: animations start, pause, turn round and finish when they do in a browser, and
// getComputedStyle() sees their values. Numbers go from one keyframe to the next, everything else jumps in the middle.
//
// host.isElement(o); host.knows(property); host.styleOf(el, property): its computed value without animations;
// host.write(el, property, value): inline style; host.report(error)
export const ANIMATIONS = `
const g = globalThis;
const { EventTarget, Event, Promise, DOMException, setTimeout, clearTimeout, performance, queueMicrotask } = g;
const tag = (C, name) => Object.defineProperty(C.prototype, Symbol.toStringTag, { value: name, configurable: true });
const listed = (C, names) => { for (const name of names) { const d = Object.getOwnPropertyDescriptor(C.prototype, name); d.enumerable = true; Object.defineProperty(C.prototype, name, d); } };
const failed = (why) => { throw new TypeError(why); };
const invalid = (call, why) => { throw new DOMException("Failed to execute '" + call + "' on 'Animation': " + why, 'InvalidStateError'); };
const aborted = () => new DOMException('The user aborted a request.', 'AbortError');
const later = () => { const p = {}; p.promise = new Promise((done, no) => { p.done = done; p.no = no; }); p.promise.catch(() => {}); return p; };

// ---- Timing functions
const bezier = (x1, y1, x2, y2) => (x) => {
  if (x <= 0 || x >= 1) return x <= 0 ? 0 : 1;
  const at = (t, a, b) => 3 * a * t * (1 - t) * (1 - t) + 3 * b * t * t * (1 - t) + t * t * t;
  let low = 0, high = 1, t = x;
  for (let i = 0; i < 40; i++) { const now = at(t, x1, x2); if (Math.abs(now - x) < 1e-7) break; if (now < x) low = t; else high = t; t = (low + high) / 2; }
  return at(t, y1, y2);
};
const steps = (n, where) => (x, before) => {
  const from = where === 'start' || where === 'jump-start' || where === 'jump-both' ? 1 : 0;
  const count = where === 'jump-none' ? n - 1 : where === 'jump-both' ? n + 1 : n;
  let step = Math.floor(x * n) + from;
  if (before && Number.isInteger(x * n)) step--;
  return Math.max(0, x <= 1 ? Math.min(step, count) : step) / count;
};
const linear = (x) => x;
const NAMED = { linear, ease: bezier(.25, .1, .25, 1), 'ease-in': bezier(.42, 0, 1, 1), 'ease-out': bezier(0, 0, .58, 1), 'ease-in-out': bezier(.42, 0, .58, 1), 'step-start': steps(1, 'start'), 'step-end': steps(1, 'end') };
const points = (text) => {
  const list = text.split(',').map((part) => {
    const at = [];
    let y = NaN;
    for (const word of part.trim().split(/\\s+/)) if (/%$/.test(word)) at.push(parseFloat(word) / 100); else y = Number(word);
    return at.length > 1 ? [[at[0], y], [at[1], y]] : [[at.length ? at[0] : null, y]];
  }).flat();
  if (!list.length || list.some(([x, y]) => Number.isNaN(y) || Number.isNaN(x))) return null;
  if (list[0][0] === null) list[0][0] = 0;
  if (list[list.length - 1][0] === null) list[list.length - 1][0] = 1;
  for (let i = 1, top = list[0][0]; i < list.length; i++) if (list[i][0] !== null) list[i][0] = top = Math.max(top, list[i][0]);
  for (let i = 1; i < list.length; i++) if (list[i][0] === null) { let j = i; while (list[j][0] === null) j++; const from = list[i - 1][0], gap = (list[j][0] - from) / (j - i + 1); for (let k = i; k < j; k++) list[k][0] = from + gap * (k - i + 1); }
  if (list.length === 1) return () => list[0][1];
  return (x) => {
    let i = 1;
    while (i < list.length - 1 && list[i][0] <= x) i++;
    const [a, b] = [list[i - 1], list[i]];
    return b[0] === a[0] ? b[1] : a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]);
  };
};
const easings = new Map(Object.entries(NAMED));
const easing = (value) => {
  const text = String(value).trim().toLowerCase();
  let f = easings.get(text);
  if (f) return f;
  const [, name, inner] = /^([a-z-]+)\\((.*)\\)$/s.exec(text) || [];
  const args = inner === undefined ? [] : inner.split(',').map((a) => a.trim());
  if (name === 'cubic-bezier') { const n = args.map(Number); if (n.length === 4 && !n.some(Number.isNaN) && n[0] >= 0 && n[0] <= 1 && n[2] >= 0 && n[2] <= 1) f = bezier(...n); }
  else if (name === 'steps') { const n = Number(args[0]), where = args[1] === undefined ? 'end' : args[1]; if (Number.isInteger(n) && n > (where === 'jump-none' ? 1 : 0) && args.length < 3 && /^(start|end|jump-(start|end|both|none))$/.test(where)) f = steps(n, where); }
  else if (name === 'linear') f = points(inner);
  if (!f) failed("'" + value + "' is not a valid value for easing");
  easings.set(text, f);
  return f;
};

// ---- Effects
const FILLS = ['none', 'forwards', 'backwards', 'both', 'auto'], DIRECTIONS = ['normal', 'reverse', 'alternate', 'alternate-reverse'], COMPOSITES = ['replace', 'add', 'accumulate', 'auto'];
const DEFAULTS = { delay: 0, direction: 'normal', duration: 'auto', easing: 'linear', endDelay: 0, fill: 'auto', iterationStart: 0, iterations: 1 };
const oneOf = (list, name, type, value) => { value = String(value); if (!list.includes(value)) failed("Failed to read the '" + name + "' property from '" + (name === 'composite' ? 'KeyframeEffectOptions' : 'EffectTiming') + "': The provided value '" + value + "' is not a valid enum value of type " + type + '.'); return value; };
const number = (name, value) => { value = Number(value); if (!Number.isFinite(value)) failed("Failed to read the '" + name + "' property from 'EffectTiming': The provided double value is non-finite."); return value; };
const readTiming = (given, into) => {
  const out = { ...into };
  if (given.delay !== undefined) out.delay = number('delay', given.delay);
  if (given.direction !== undefined) out.direction = oneOf(DIRECTIONS, 'direction', 'PlaybackDirection', given.direction);
  if (given.duration !== undefined) {
    const d = given.duration;
    out.duration = typeof d === 'string' ? d : Number(d);
    if (out.duration !== 'auto' && !(out.duration >= 0)) failed('duration must be non-negative or auto');
  }
  if (given.easing !== undefined) { easing(given.easing); out.easing = String(given.easing).trim(); }
  if (given.endDelay !== undefined) out.endDelay = number('endDelay', given.endDelay);
  if (given.fill !== undefined) out.fill = oneOf(FILLS, 'fill', 'FillMode', given.fill);
  if (given.iterationStart !== undefined) { out.iterationStart = number('iterationStart', given.iterationStart); if (out.iterationStart < 0) failed('iterationStart must be non-negative'); }
  if (given.iterations !== undefined) { out.iterations = Number(given.iterations); if (!(out.iterations >= 0)) failed('iterationCount must be non-negative'); }
  return out;
};
const optionsOf = (o) => (o === undefined || o === null ? {} : typeof o === 'object' || typeof o === 'function' ? o : { duration: Number(o) });

const readFrames = (given) => {
  if (given === undefined || given === null) return [];
  if (typeof given !== 'object' && typeof given !== 'function') failed("parameter 1 is not of type 'object'.");
  const known = (name) => (name === 'cssFloat' || name === 'cssOffset' || /^--|^[a-z][a-zA-Z]*$/.test(name)) && !/^(offset|easing|composite|float|computedOffset)$/.test(name) && (name.startsWith('--') || host.knows(name === 'cssFloat' ? 'float' : name));
  const frame = (offset, ease, composite) => {
    offset = offset === undefined || offset === null ? null : Number(offset);
    if (offset !== null && !(offset >= 0 && offset <= 1)) failed('Offsets must be null or in the range [0,1].');
    ease = ease === undefined ? 'linear' : String(ease).trim();
    return { offset, easing: ease, composite: composite === undefined ? 'auto' : oneOf(COMPOSITES, 'composite', 'CompositeOperationOrAuto', composite), values: new Map() };
  };
  let frames = [];
  if (typeof given[Symbol.iterator] === 'function') {
    for (const f of given) {
      if (f !== null && f !== undefined && typeof f !== 'object') failed('Keyframes must be objects, or null or undefined');
      const own = f || {};
      const to = frame(own.offset, own.easing, own.composite);
      for (const name of Object.keys(own)) if (known(name)) to.values.set(name, String(own[name]));
      frames.push(to);
    }
  } else {
    const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
    const at = new Map();
    for (const name of Object.keys(given)) {
      if (!known(name)) continue;
      const values = list(given[name]);
      values.forEach((value, i) => {
        const offset = values.length < 2 ? 1 : i / (values.length - 1);
        if (!at.has(offset)) at.set(offset, frame());
        at.get(offset).values.set(name, String(value));
      });
    }
    frames = [...at].sort((a, b) => a[0] - b[0]).map(([, f]) => f);
    const offsets = list(given.offset), eases = list(given.easing), composites = list(given.composite);
    frames = frames.map((f, i) => Object.assign(frame(offsets[i], eases.length ? eases[i % eases.length] : undefined, composites.length ? composites[i % composites.length] : undefined), { values: f.values }));
  }
  for (const f of frames) easing(f.easing);
  let top = 0;
  for (const f of frames) if (f.offset !== null) { if (f.offset < top) failed('Offsets must be montonically non-decreasing.'); top = f.offset; }
  // Those without a place are spread evenly
  const place = frames.map((f) => f.offset);
  if (place.length) {
    if (place[place.length - 1] === null) place[place.length - 1] = 1;
    if (place[0] === null) place[0] = 0;
  }
  for (let i = 1; i < place.length; i++) if (place[i] === null) { let j = i; while (place[j] === null) j++; const from = place[i - 1], gap = (place[j] - from) / (j - i + 1); for (let k = i; k < j; k++) place[k] = from + gap * (k - i + 1); }
  frames.forEach((f, i) => { f.at = place[i]; });
  return frames;
};

const effects = new WeakMap();
const inner = (o) => effects.get(o) || failed('Illegal invocation');
let making = false;
class AnimationEffect {
  constructor() { if (!making) failed("Failed to construct 'AnimationEffect': Illegal constructor"); }
  getComputedTiming() {
    const me = inner(this), c = compute(me);
    return { ...me.timing, duration: c.duration, fill: me.timing.fill === 'auto' ? 'none' : me.timing.fill, activeDuration: c.active, currentIteration: c.iteration, endTime: c.end, localTime: c.local, progress: c.progress };
  }
  getTiming() { return { ...inner(this).timing }; }
  updateTiming(given) { const me = inner(this); try { me.timing = readTiming(given || {}, me.timing); } catch (e) { e.message = "Failed to execute 'updateTiming' on 'AnimationEffect': " + e.message; throw e; } if (me.animation) changed(me.animation); }
}
tag(AnimationEffect, 'AnimationEffect'); listed(AnimationEffect, ['getComputedTiming', 'getTiming', 'updateTiming']);

const lengths = (t) => {
  const duration = t.duration === 'auto' ? 0 : t.duration;
  const active = !duration || !t.iterations ? 0 : duration * t.iterations;
  return { duration, active, end: Math.max(0, t.delay + active + t.endDelay) };
};
// Where the effect is now (Web Animations, "Calculating progress")
const compute = (me) => {
  const t = me.timing, a = me.animation && state(me.animation);
  const { duration, active, end } = lengths(t);
  const local = a ? currentTime(a) : null;
  const none = { duration, active, end, local, iteration: null, progress: null };
  if (local === null) return none;
  const back = a.rate < 0;
  const from = Math.max(Math.min(t.delay, end), 0), to = Math.max(Math.min(t.delay + active, end), 0);
  const phase = local < from || (back && local === from) ? 'before' : local > to || (!back && local === to) ? 'after' : 'active';
  let time;
  if (phase === 'active') time = local - t.delay;
  else if (phase === 'before') { if (t.fill !== 'backwards' && t.fill !== 'both') return none; time = Math.max(local - t.delay, 0); }
  else { if (t.fill !== 'forwards' && t.fill !== 'both') return none; time = Math.max(Math.min(local - t.delay, active), 0); }
  const overall = (duration ? time / duration : phase === 'before' ? 0 : t.iterations) + t.iterationStart;
  let simple = overall === Infinity ? t.iterationStart % 1 : overall % 1;
  if (simple === 0 && phase !== 'before' && time === active && t.iterations !== 0) simple = 1;
  const iteration = phase === 'after' && t.iterations === Infinity ? Infinity : simple === 1 ? Math.floor(overall) - 1 : Math.floor(overall);
  const odd = iteration % 2 === 1;
  const reversed = t.direction === 'reverse' || (t.direction === 'alternate' && odd) || (t.direction === 'alternate-reverse' && !odd);
  const directed = reversed ? 1 - simple : simple;
  return { duration, active, end, local, iteration, progress: easing(t.easing)(directed, (phase === 'before') !== reversed && phase !== 'active') };
};

class KeyframeEffect extends AnimationEffect {
  constructor(target) {
    const [, keyframes, options] = arguments;
    if (!arguments.length) failed("Failed to construct 'KeyframeEffect': 1 argument required, but only 0 present.");
    making = true;
    try { super(); } finally { making = false; }
    const from = effects.get(target);
    if (from) { effects.set(this, { ...from, animation: null }); return; }
    if (target !== null && !host.isElement(target)) failed("Failed to construct 'KeyframeEffect': parameter 1 is not of type 'Element'.");
    const o = optionsOf(options);
    try {
      effects.set(this, {
        target, animation: null, timing: readTiming(o, DEFAULTS), frames: readFrames(keyframes),
        pseudo: o.pseudoElement === undefined || o.pseudoElement === null ? null : String(o.pseudoElement), composite: o.composite === undefined ? 'replace' : oneOf(COMPOSITES.slice(0, 3), 'composite', 'CompositeOperation', o.composite),
      });
    } catch (e) { e.message = "Failed to construct 'KeyframeEffect': " + e.message; throw e; }
  }
  get target() { return inner(this).target; }
  set target(v) { if (v !== null && !host.isElement(v)) failed("Failed to set the 'target' property on 'KeyframeEffect': Failed to convert value to 'Element'."); const me = inner(this); me.target = v; if (me.animation) keep(me.animation); }
  get pseudoElement() { return inner(this).pseudo; }
  set pseudoElement(v) { inner(this).pseudo = v === null || v === undefined ? null : String(v); }
  get composite() { return inner(this).composite; }
  set composite(v) { if (COMPOSITES.indexOf(String(v)) < 3 && COMPOSITES.includes(String(v))) inner(this).composite = String(v); }
  getKeyframes() { return inner(this).frames.map((f) => ({ offset: f.offset, easing: f.easing, composite: f.composite, ...Object.fromEntries(f.values), computedOffset: f.at })); }
  setKeyframes(keyframes) { const me = inner(this); try { me.frames = readFrames(keyframes); } catch (e) { e.message = "Failed to execute 'setKeyframes' on 'KeyframeEffect': " + e.message; throw e; } }
}
tag(KeyframeEffect, 'KeyframeEffect'); listed(KeyframeEffect, ['target', 'pseudoElement', 'composite', 'getKeyframes', 'setKeyframes']);

// ---- Values
const NUMBER = /-?(?:\\d*\\.)?\\d+(?:e[-+]?\\d+)?/gi;
const between = (a, b, p) => {
  if (a === b || p === 0) return a;
  if (p === 1) return b;
  // Same text apart from the numbers; colours written as #rrggbb have none
  if (/#/.test(a + b) || !/\\d/.test(a) || a.replace(NUMBER, '0') !== b.replace(NUMBER, '0')) {
    const unit = /[a-z%]+$/i.exec(b) || /[a-z%]+$/i.exec(a);
    if (!unit || !(/^0$/.test(a.trim()) || /^0$/.test(b.trim()))) return p < .5 ? a : b;
    return between(/^0$/.test(a.trim()) ? '0' + unit[0] : a, /^0$/.test(b.trim()) ? '0' + unit[0] : b, p);
  }
  const to = b.match(NUMBER);
  let i = 0;
  const color = /^(rgb|hsl)/i.test(a);
  return a.replace(NUMBER, (n) => { const v = Number(n) + (Number(to[i]) - Number(n)) * p; return String(color && i++ < 3 ? Math.round(v) : (color || i++, Math.round(v * 1e6) / 1e6)); });
};
const valuesOf = (me, out) => {
  const { progress } = compute(me);
  if (progress === null) return;
  const names = new Set();
  for (const f of me.frames) for (const name of f.values.keys()) names.add(name);
  for (const name of names) {
    const own = me.frames.filter((f) => f.values.has(name)).map((f) => [f.at, f.values.get(name), f.easing]);
    const under = () => (name in out ? out[name] : host.styleOf(me.target, name));
    if (own[0][0] > 0) own.unshift([0, under(), 'linear']);
    if (own[own.length - 1][0] < 1) own.push([1, under(), 'linear']);
    let i = 1;
    while (i < own.length - 1 && own[i][0] <= progress) i++;
    const a = own[i - 1], b = own[i];
    out[name] = b[0] === a[0] ? b[1] : between(a[1], b[1], easing(a[2])((progress - a[0]) / (b[0] - a[0]), false));
  }
};

// ---- Timelines
const origins = new WeakMap();
class AnimationTimeline {
  constructor() { if (!making) failed("Failed to construct 'AnimationTimeline': Illegal constructor"); }
  get currentTime() { return now(this); }
  get duration() { return null; }
}
tag(AnimationTimeline, 'AnimationTimeline'); listed(AnimationTimeline, ['currentTime', 'duration']);
class DocumentTimeline extends AnimationTimeline {
  constructor(options) { making = true; try { super(); } finally { making = false; } origins.set(this, Number(options && options.originTime) || 0); }
}
tag(DocumentTimeline, 'DocumentTimeline');
const timeline = new DocumentTimeline();
// One call sees one time, as the script of a browser does within a frame
let moment = null;
const now = (t) => (origins.has(t) ? (moment === null ? performance.now() : moment) - origins.get(t) : null);
const still = (fn) => function (v) { if (moment !== null) return fn.call(this, v); moment = performance.now(); try { return fn.call(this, v); } finally { moment = null; } };

class AnimationPlaybackEvent extends Event {
  #i;
  constructor(type, init) {
    if (!arguments.length) failed("Failed to construct 'AnimationPlaybackEvent': 1 argument required, but only 0 present.");
    super(type, init);
    this.#i = init || {};
  }
  get currentTime() { const v = this.#i.currentTime; return v === undefined ? null : v; }
  get timelineTime() { const v = this.#i.timelineTime; return v === undefined ? null : v; }
}
tag(AnimationPlaybackEvent, 'AnimationPlaybackEvent'); listed(AnimationPlaybackEvent, ['currentTime', 'timelineTime']);

// ---- Animations (Web Animations, "Playing", "Pausing", "Finishing", "Reversing", "Canceling")
const states = new WeakMap();
const state = (o) => states.get(o) || failed('Illegal invocation');
// Those of an element that run or hold a value, in the order they were made
const byTarget = new WeakMap(), live = new Set();
let count = 0;
const clock = (a) => (a.timeline ? now(a.timeline) : null);
const endOf = (a) => (a.effect ? lengths(inner(a.effect).timing).end : 0);
const rateOf = (a) => (a.nextRate === null ? a.rate : a.nextRate);
const running = (a) => { const t = clock(a); return t === null || a.start === null ? null : (t - a.start) * a.rate; };
const currentTime = (a) => (a.hold !== null ? a.hold : running(a));
const applyRate = (a) => { if (a.nextRate !== null) { a.rate = a.nextRate; a.nextRate = null; } };
const playState = (a) => {
  const t = currentTime(a);
  if (t === null && !a.waiting) return 'idle';
  if (a.waiting === 'pause' || (a.start === null && a.waiting !== 'play')) return 'paused';
  const rate = rateOf(a);
  return t !== null && ((rate > 0 && t >= endOf(a)) || (rate < 0 && t <= 0)) ? 'finished' : 'running';
};
const relevant = (a) => {
  if (!a.effect || a.replace === 'removed') return false;
  const s = playState(a);
  if (s === 'idle') return false;
  if (compute(inner(a.effect)).progress !== null) return true;
  return s !== 'finished' && (rateOf(a) > 0 ? currentTime(a) < endOf(a) : rateOf(a) < 0 && currentTime(a) > 0);
};
// Notes where an animation is to be found, or that it is over
const keep = (o) => {
  const a = state(o), target = a.effect && inner(a.effect).target;
  if (a.listed && a.listed !== target) { const set = byTarget.get(a.listed); if (set) set.delete(o); a.listed = null; }
  if (target && relevant(a)) {
    live.add(o);
    if (a.listed) return;
    a.listed = target;
    const set = byTarget.get(target);
    if (set) set.add(o); else byTarget.set(target, new Set([o]));
  } else { live.delete(o); if (a.listed) { byTarget.get(a.listed).delete(o); a.listed = null; } }
};
const fire = (a, type, currentTime) => {
  const timelineTime = clock(a);
  setTimeout(() => {
    const e = new AnimationPlaybackEvent(type, { currentTime, timelineTime });
    a.self.dispatchEvent(e);
  }, 0);
};
const settle = (a, how) => { clearTimeout(a.task); a.waiting = null; if (how) a.ready.done(a.self); };
// A pending play or pause takes effect
const begin = (a) => {
  const t = clock(a), pausing = a.waiting === 'pause';
  a.waiting = null;
  if (t !== null) {
    if (pausing) { if (a.start !== null && a.hold === null) a.hold = (t - a.start) * a.rate; applyRate(a); a.start = null; }
    else if (a.hold !== null) { applyRate(a); a.start = a.rate ? t - a.hold / a.rate : t; if (a.rate) a.hold = null; }
    else if (a.start !== null && a.nextRate !== null) { const at = (t - a.start) * a.rate; applyRate(a); if (!a.rate) a.hold = at; a.start = a.rate ? t - at / a.rate : t; }
  }
  a.ready.done(a.self);
  update(a, false, false);
};
const wait = (a, what) => { clearTimeout(a.task); a.waiting = what; a.task = setTimeout(begin, 0, a); };
const over = (a) => {
  a.telling = false;
  if (playState(a) !== 'finished') return;
  if (a.told) return;
  a.told = true;
  if (a.finished) a.finished.done(a.self);
  fire(a, 'finish', currentTime(a));
  replaceOthers();
};
const update = (a, seeked, sync) => { still(() => refresh(a, seeked, sync))(); };
const refresh = (a, seeked, sync) => {
  const t = seeked ? currentTime(a) : running(a), end = endOf(a), at = clock(a);
  if (t !== null && a.start !== null && !a.waiting) {
    if (a.rate > 0 && t >= end) a.hold = seeked ? t : a.last === null ? end : Math.max(a.last, end);
    else if (a.rate < 0 && t <= 0) a.hold = seeked ? t : a.last === null ? 0 : Math.min(a.last, 0);
    else if (a.rate) { if (seeked && a.hold !== null) a.start = at - a.hold / a.rate; a.hold = null; }
  }
  a.last = currentTime(a);
  const done = playState(a) === 'finished';
  if (!done && a.told) { a.told = false; a.finished = null; }
  if (done && !a.told) { if (sync) over(a); else if (!a.telling) { a.telling = true; queueMicrotask(() => over(a)); } }
  keep(a.self);
  clearTimeout(a.timer);
  if (done || a.waiting || a.start === null || !a.rate) return;
  const left = a.rate > 0 ? (end - a.last) / a.rate : a.last / -a.rate;
  // Longer than a timer can wait: looked at again on the way
  if (left !== Infinity) a.timer = setTimeout(update, Math.min(Math.ceil(left), 2e9), a, false, false);
};
const changed = (o) => update(state(o), false, false);
const play = (a, rewind, call) => {
  const rate = rateOf(a), end = endOf(a), t = currentTime(a), wasPausing = a.waiting === 'pause';
  let seek = null;
  if (rate >= 0 && rewind && (t === null || t < 0 || t >= end)) seek = 0;
  else if (rate < 0 && rewind && (t === null || t <= 0 || t > end)) { if (end === Infinity) invalid(call, 'Cannot play reversed Animation with infinite target effect end.'); seek = end; }
  else if (rate === 0 && t === null) seek = 0;
  if (seek !== null) { a.start = null; a.hold = seek; } else if (a.hold !== null) a.start = null;
  const fresh = !a.waiting;
  if (a.hold === null && seek === null && !wasPausing && a.nextRate === null) return;
  if (fresh) a.ready = later();
  if (a.told) { a.told = false; a.finished = null; }
  wait(a, 'play');
  update(a, false, false);
};
const seekTo = (a, t) => {
  const at = clock(a);
  if (a.hold !== null || a.start === null || at === null || a.rate === 0) a.hold = t; else a.start = at - t / a.rate;
  if (at === null) a.start = null;
  a.last = null;
};
// An animation that fills forwards ends for good when later ones hold all it does
const replaceOthers = () => {
  for (const o of live) {
    const a = state(o), me = inner(a.effect);
    if (!me.target || a.replace !== 'active' || playState(a) !== 'finished' || compute(me).progress === null) continue;
    const names = new Set(me.frames.flatMap((f) => [...f.values.keys()]));
    for (const p of byTarget.get(me.target) || []) {
      const b = state(p), it = inner(b.effect);
      if (b.order > a.order && b.replace === 'active' && it.pseudo === me.pseudo && playState(b) === 'finished' && compute(it).progress !== null) for (const f of it.frames) for (const name of f.values.keys()) names.delete(name);
    }
    if (names.size) continue;
    a.replace = 'removed';
    keep(o);
    fire(a, 'remove', currentTime(a));
  }
};
const nullable = (call, v) => { if (v === null || v === undefined) return null; const n = Number(v); return Number.isFinite(n) ? n : failed("Failed to set the '" + call + "' property on 'Animation': The provided double value is non-finite."); };
const HANDLERS = ['finish', 'cancel', 'remove'];

class Animation extends EventTarget {
  constructor(effect = null, line = timeline) {
    super();
    if (effect !== null && !effects.has(effect)) failed("Failed to construct 'Animation': parameter 1 is not of type 'AnimationEffect'.");
    if (line !== null && !origins.has(line)) failed("Failed to construct 'Animation': parameter 2 is not of type 'AnimationTimeline'.");
    const a = { self: this, order: count++, id: '', effect: null, timeline: line, start: null, hold: null, last: null, rate: 1, nextRate: null, waiting: null, task: 0, timer: 0, told: false, telling: false, ready: later(), finished: null, replace: 'active', on: {} };
    a.ready.done(this);
    states.set(this, a);
    if (effect) attach(a, effect);
  }
  get effect() { return state(this).effect; }
  set effect(v) { const a = state(this); if (v !== null && !effects.has(v)) failed("Failed to set the 'effect' property on 'Animation': Failed to convert value to 'AnimationEffect'."); if (v !== a.effect) { attach(a, v); update(a, false, false); } }
  get timeline() { return state(this).timeline; }
  set timeline(v) { const a = state(this); if (v !== null && !origins.has(v)) failed("Failed to set the 'timeline' property on 'Animation': Failed to convert value to 'AnimationTimeline'."); const t = currentTime(a); a.timeline = v; if (t !== null) seekTo(a, t); update(a, false, false); }
  get startTime() { return state(this).start; }
  set startTime(v) {
    const a = state(this), was = currentTime(a);
    v = nullable('startTime', v);
    applyRate(a);
    a.start = v;
    if (v === null) a.hold = was; else if (a.rate) a.hold = null;
    if (a.waiting) settle(a, true);
    update(a, true, false);
  }
  get currentTime() { return currentTime(state(this)); }
  set currentTime(v) {
    const a = state(this);
    v = nullable('currentTime', v);
    if (v === null) { if (currentTime(a) !== null) failed("Failed to set the 'currentTime' property on 'Animation': currentTime may not be changed from resolved to unresolved"); return; }
    seekTo(a, v);
    if (a.waiting === 'pause') { a.hold = v; applyRate(a); a.start = null; settle(a, true); }
    update(a, true, false);
  }
  get playbackRate() { return state(this).rate; }
  set playbackRate(v) { const a = state(this), rate = nullable('playbackRate', v) || 0, t = currentTime(a); a.nextRate = null; a.rate = rate; if (t !== null) { seekTo(a, t); update(a, true, false); } }
  get playState() { return playState(state(this)); }
  get replaceState() { return state(this).replace; }
  get pending() { return state(this).waiting !== null; }
  get id() { return state(this).id; }
  set id(v) { state(this).id = String(v); }
  get finished() { const a = state(this); if (!a.finished) { a.finished = later(); if (a.told) a.finished.done(this); } return a.finished.promise; }
  get ready() { return state(this).ready.promise; }
  get overallProgress() { const a = state(this), t = currentTime(a), end = endOf(a); return t === null || !a.effect ? null : !end ? (t < 0 ? 0 : 1) : end === Infinity ? 0 : Math.min(Math.max(t / end, 0), 1); }
  cancel() {
    const a = state(this);
    if (playState(a) !== 'idle') {
      if (a.waiting) { settle(a, false); applyRate(a); a.ready.no(aborted()); a.ready = later(); a.ready.done(this); }
      if (a.finished && !a.told) a.finished.no(aborted());
      a.finished = null;
      a.told = false;
      a.hold = a.start = null;
      fire(a, 'cancel', null);
    }
    a.hold = a.start = null;
    clearTimeout(a.timer);
    keep(this);
  }
  commitStyles() {
    const a = state(this), me = a.effect && inner(a.effect);
    if (!me || !me.target || me.pseudo !== null) throw new DOMException("Failed to execute 'commitStyles' on 'Animation': Animated element must be capable of having a style attribute", 'NoModificationAllowedError');
    if (!me.target.isConnected) invalid('commitStyles', 'Target element is not rendered.');
    const out = {};
    for (const o of [...new Set([...(byTarget.get(me.target) || []), this])].map(state).filter((b) => b.effect && b.order <= a.order && inner(b.effect).pseudo === null).sort((x, y) => x.order - y.order)) valuesOf(inner(o.effect), out);
    const names = new Set(me.frames.flatMap((f) => [...f.values.keys()]));
    for (const name of names) if (name in out) host.write(me.target, name, out[name]);
  }
  finish() {
    const a = state(this), rate = rateOf(a), end = endOf(a);
    if (rate === 0) invalid('finish', 'Cannot finish Animation with a playbackRate of 0.');
    if (rate > 0 && end === Infinity) invalid('finish', 'Cannot finish Animation with an infinite target effect end.');
    applyRate(a);
    const limit = rate > 0 ? end : 0;
    seekTo(a, limit);
    if (a.start === null && a.timeline) a.start = clock(a) - limit / rate;
    if (a.waiting) { if (a.start !== null) a.hold = null; settle(a, true); }
    update(a, true, true);
  }
  pause() {
    const a = state(this);
    if (a.waiting === 'pause' || playState(a) === 'paused') return;
    if (currentTime(a) === null) { const rate = rateOf(a), end = endOf(a); if (rate < 0 && end === Infinity) invalid('pause', 'Cannot pause reversed Animation with infinite target effect end.'); a.hold = rate < 0 ? end : 0; }
    if (!a.waiting) a.ready = later();
    wait(a, 'pause');
    update(a, false, false);
  }
  persist() { const a = state(this); if (a.replace !== 'persisted') { a.replace = 'persisted'; keep(this); } }
  play() { play(state(this), true, 'play'); }
  reverse() {
    const a = state(this), before = a.nextRate;
    if (!a.timeline) invalid('reverse', 'Cannot reverse an animation with no active timeline');
    a.nextRate = -rateOf(a);
    try { play(a, true, 'reverse'); } catch (e) { a.nextRate = before; throw e; }
  }
  updatePlaybackRate(v) {
    const a = state(this), was = playState(a);
    a.nextRate = nullable('playbackRate', v) || 0;
    if (a.waiting) return;
    if (was === 'idle' || was === 'paused') applyRate(a);
    else if (was === 'finished') { const t = running(a), at = clock(a); a.start = a.nextRate ? at - t / a.nextRate : at; applyRate(a); update(a, false, false); }
    else play(a, false, 'updatePlaybackRate');
  }
}
for (const name of ['finish', 'pause', 'play', 'reverse', 'updatePlaybackRate', 'cancel']) { const fn = Animation.prototype[name]; Animation.prototype[name] = Object.defineProperties(still(fn), { name: { value: name }, length: { value: fn.length } }); }
for (const name of ['currentTime', 'startTime', 'playbackRate', 'effect', 'timeline']) { const d = Object.getOwnPropertyDescriptor(Animation.prototype, name); Object.defineProperty(Animation.prototype, name, { ...d, set: still(d.set) }); }
const attach = (a, effect) => {
  if (a.effect) inner(a.effect).animation = null;
  a.effect = effect;
  if (!effect) { keep(a.self); return; }
  const me = inner(effect);
  if (me.animation && me.animation !== a.self) me.animation.effect = null;
  me.animation = a.self;
};
for (const type of HANDLERS) Object.defineProperty(Animation.prototype, 'on' + type, {
  get() { const h = state(this).on[type]; return h ? h.fn : null; },
  set(fn) {
    const { on } = state(this);
    if (typeof fn !== 'function') fn = null;
    if (on[type]) { on[type].fn = fn; return; }
    if (!fn) return;
    const h = on[type] = { fn };
    add.call(this, type, (e) => { if (h.fn) h.fn.call(this, e); });
  },
  configurable: true, enumerable: true,
});
const add = EventTarget.prototype.addEventListener;
tag(Animation, 'Animation'); listed(Animation, ['effect', 'timeline', 'startTime', 'currentTime', 'playbackRate', 'playState', 'replaceState', 'pending', 'id', 'finished', 'ready', 'overallProgress', 'cancel', 'commitStyles', 'finish', 'pause', 'persist', 'play', 'reverse', 'updatePlaybackRate']);

// ---- Elements and documents
const animate = (el, keyframes, options) => {
  let effect;
  const o = optionsOf(options);
  try {
    effect = Object.create(KeyframeEffect.prototype);
    effects.set(effect, { target: el, animation: null, timing: readTiming(o, DEFAULTS), frames: readFrames(keyframes), pseudo: o.pseudoElement === undefined || o.pseudoElement === null ? null : String(o.pseudoElement), composite: o.composite === undefined ? 'replace' : oneOf(COMPOSITES.slice(0, 3), 'composite', 'CompositeOperation', o.composite) });
  } catch (e) { e.message = "Failed to execute 'animate' on 'Element': " + e.message; throw e; }
  const a = new Animation(effect, o.timeline === undefined ? timeline : o.timeline);
  if (o.id !== undefined) a.id = o.id;
  play(state(a), true, 'play');
  return a;
};
const current = (list) => [...list].filter((o) => { const a = state(o); return inner(a.effect).target.isConnected && relevant(a); }).sort((a, b) => state(a).order - state(b).order);
return {
  Animation, AnimationEffect, KeyframeEffect, AnimationTimeline, DocumentTimeline, AnimationPlaybackEvent, timeline, animate,
  animationsOf: (el, subtree) => current(subtree ? [...live].filter((o) => { const { target } = inner(state(o).effect); return target === el || el.contains(target); }) : [...(byTarget.get(el) || [])].filter((o) => inner(state(o).effect).pseudo === null)),
  // What animations make of its style, or null
  styled: (el) => {
    const set = byTarget.get(el);
    if (!set || !set.size) return null;
    const out = {};
    for (const o of [...set].map(state).sort((a, b) => a.order - b.order)) { const me = inner(o.effect); if (me.pseudo === null && o.replace !== 'removed') valuesOf(me, out); }
    return out;
  },
};
`;
