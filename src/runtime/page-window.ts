// Parts of the window few pages use, as page code: the bodies of functions that return them

// An ordinary tab: its bars show, and it cannot be moved, sized or closed by the page in it
export const WINDOW_PARTS = `
class BarProp { constructor() { throw new TypeError("Failed to construct 'BarProp': Illegal constructor"); } get visible() { return true; } }
Object.defineProperty(BarProp.prototype, Symbol.toStringTag, { value: 'BarProp', configurable: true });
const out = { BarProp, moveTo() {}, moveBy() {}, resizeTo() {}, resizeBy() {}, close() {}, stop() { host.stop(); } };
for (const name of ['locationbar', 'menubar', 'personalbar', 'scrollbars', 'statusbar', 'toolbar']) out[name] = Object.create(BarProp.prototype);
return out;
`;

export const MORE_EVENTS = `
const { Event } = globalThis;
const out = {};
// [property, value when not given]
const carrying = (name, fields) => {
  const C = out[name] = { [name]: class extends Event {
    constructor(t, i) {
      if (!arguments.length) throw new TypeError("Failed to construct '" + name + "': 1 argument required, but only 0 present.");
      super(t, i);
      i = i || {};
      for (const [k, v] of fields) this[k] = i[k] === undefined ? v : typeof v === 'string' ? String(i[k]) : typeof v === 'number' ? Number(i[k]) : typeof v === 'boolean' ? !!i[k] : i[k];
    }
  } }[name];
  Object.defineProperty(C.prototype, Symbol.toStringTag, { value: name, configurable: true });
};
carrying('TransitionEvent', [['propertyName', ''], ['elapsedTime', 0], ['pseudoElement', '']]);
carrying('AnimationEvent', [['animationName', ''], ['elapsedTime', 0], ['pseudoElement', '']]);
carrying('ClipboardEvent', [['clipboardData', null]]);
carrying('StorageEvent', [['key', null], ['oldValue', null], ['newValue', null], ['url', ''], ['storageArea', null]]);
carrying('PageTransitionEvent', [['persisted', false]]);
carrying('CommandEvent', [['command', ''], ['source', null]]);
return out;
`;
