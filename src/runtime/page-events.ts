// UI event classes of a page. Part of its boot script (v8-sandbox.ts), made together when the first one is asked for
export const PAGE_EVENT_NAMES = ['FormDataEvent', 'ToggleEvent', 'PopStateEvent', 'HashChangeEvent', 'UIEvent', 'FocusEvent', 'MouseEvent', 'PointerEvent', 'WheelEvent', 'DragEvent', 'KeyboardEvent', 'InputEvent', 'CompositionEvent', 'SubmitEvent', 'CookieChangeEvent'];
// `Event`: the window's own class, which page code may have replaced by then
export const PAGE_EVENTS = `(Event) => {
    const classes = {};
    const def = (name, value) => { classes[name] = value; };
    const given = (args, name, of) => { if (!args.length) throw new TypeError("Failed to execute '" + name + "' on '" + of + "': 1 argument required, but only 0 present."); };
    const short = (v) => (v << 16) >> 16;
    // Modifiers without a property of their own: modifierAltGraph...
    const MODIFIERS = ['AltGraph', 'CapsLock', 'Fn', 'FnLock', 'Hyper', 'NumLock', 'ScrollLock', 'Super', 'Symbol', 'SymbolLock'];
    const others = new WeakMap();
    const note = (event, i) => { const on = i && MODIFIERS.filter((k) => i['modifier' + k]); if (on && on.length) others.set(event, on); };
    const modifier = (e, k) => !!({ Control: e.ctrlKey, Shift: e.shiftKey, Alt: e.altKey, Meta: e.metaKey })[k] || !!others.get(e)?.includes(k);
    class UIEvent extends Event { constructor(t, i = {}) { super(t, i); this.detail = i.detail || 0; this.view = i.view || null; note(this, i); }
      initUIEvent(type, bubbles = false, cancelable = false, view = null, detail = 0) {
        given(arguments, 'initUIEvent', 'UIEvent');
        if (this.__dispatching) return;
        this.initEvent(type, bubbles, cancelable);
        this.view = view; this.detail = detail | 0;
      }
    }
    class FocusEvent extends UIEvent { constructor(t, i = {}) { super(t, i); this.relatedTarget = i.relatedTarget || null; } }
    class MouseEvent extends UIEvent {
      constructor(t, i = {}) {
        super(t, i);
        for (const k of ['screenX', 'screenY', 'clientX', 'clientY', 'button', 'buttons', 'movementX', 'movementY']) this[k] = i[k] || 0;
        for (const k of ['ctrlKey', 'shiftKey', 'altKey', 'metaKey']) this[k] = !!i[k];
        this.button = short(this.button);
        this.pageX = this.clientX; this.pageY = this.clientY; this.x = this.clientX; this.y = this.clientY;
        this.offsetX = 0; this.offsetY = 0;
        this.relatedTarget = i.relatedTarget || null;
      }
      get which() { return this.button + 1; }
      getModifierState(k) { return modifier(this, String(k)); }
      initMouseEvent(type, bubbles = false, cancelable = false, view = null, detail = 0, screenX = 0, screenY = 0, clientX = 0, clientY = 0, ctrlKey = false, altKey = false, shiftKey = false, metaKey = false, button = 0, relatedTarget = null) {
        given(arguments, 'initMouseEvent', 'MouseEvent');
        if (this.__dispatching) return;
        this.initUIEvent(...arguments);
        Object.assign(this, { screenX: +screenX || 0, screenY: +screenY || 0, clientX: +clientX || 0, clientY: +clientY || 0, ctrlKey: !!ctrlKey, altKey: !!altKey, shiftKey: !!shiftKey, metaKey: !!metaKey, button: short(button), relatedTarget });
        this.pageX = this.x = this.clientX; this.pageY = this.y = this.clientY;
      }
    }
    class PointerEvent extends MouseEvent {
      constructor(t, i = {}) { super(t, i); this.pointerId = i.pointerId || 1; this.pointerType = i.pointerType || 'mouse'; this.isPrimary = i.isPrimary !== false; this.width = i.width || 1; this.height = i.height || 1; this.pressure = i.pressure || 0; }
    }
    class WheelEvent extends MouseEvent { constructor(t, i = {}) { super(t, i); this.deltaX = i.deltaX || 0; this.deltaY = i.deltaY || 0; this.deltaZ = i.deltaZ || 0; this.deltaMode = i.deltaMode || 0; } }
    class DragEvent extends MouseEvent { constructor(t, i = {}) { super(t, i); this.dataTransfer = i.dataTransfer || null; } }
    class KeyboardEvent extends UIEvent {
      constructor(t, i = {}) {
        super(t, i);
        this.key = i.key || ''; this.code = i.code || ''; this.location = i.location || 0; this.repeat = !!i.repeat;
        this.keyCode = i.keyCode || 0; this.which = i.which || this.keyCode; this.charCode = i.charCode || 0; this.isComposing = !!i.isComposing;
        for (const k of ['ctrlKey', 'shiftKey', 'altKey', 'metaKey']) this[k] = !!i[k];
      }
      getModifierState(k) { return modifier(this, String(k)); }
      initKeyboardEvent(type, bubbles = false, cancelable = false, view = null, key = '', location = 0, ctrlKey = false, altKey = false, shiftKey = false, metaKey = false) {
        given(arguments, 'initKeyboardEvent', 'KeyboardEvent');
        if (this.__dispatching) return;
        this.initUIEvent(type, bubbles, cancelable, view);
        Object.assign(this, { key: String(key), location: location >>> 0, ctrlKey: !!ctrlKey, altKey: !!altKey, shiftKey: !!shiftKey, metaKey: !!metaKey });
      }
    }
    class InputEvent extends UIEvent { constructor(t, i = {}) { super(t, i); this.data = i.data === undefined ? null : i.data; this.inputType = i.inputType || ''; this.isComposing = !!i.isComposing; } }
    class CompositionEvent extends UIEvent { constructor(t, i = {}) { super(t, i); this.data = i.data || ''; }
      initCompositionEvent(type, bubbles = false, cancelable = false, view = null, data = '') { given(arguments, 'initCompositionEvent', 'CompositionEvent'); if (this.__dispatching) return; this.initUIEvent(type, bubbles, cancelable, view); this.data = String(data); }
    }
    class SubmitEvent extends Event {
      constructor(t, i = {}) {
        if (!arguments.length) throw new TypeError("Failed to construct 'SubmitEvent': 1 argument required, but only 0 present.");
        super(t, i);
        const by = i?.submitter ?? null;
        if (by !== null && !(by instanceof HTMLElement)) throw new TypeError("Failed to construct 'SubmitEvent': Failed to read the 'submitter' property from 'SubmitEventInit': Failed to convert value to 'HTMLElement'.");
        this.submitter = by;
      }
    }
    class FormDataEvent extends Event { constructor(t, i) { if (!i || !(i.formData instanceof FormData)) throw new TypeError("Failed to construct 'FormDataEvent': Failed to read the 'formData' property from 'FormDataEventInit': Failed to convert value to 'FormData'."); super(t, i); this.formData = i.formData; } }
    def('FormDataEvent', FormDataEvent);
    class PopStateEvent extends Event { constructor(t, i = {}) { super(t, i); this.state = i.state === undefined ? null : i.state; } }
    class HashChangeEvent extends Event { constructor(t, i = {}) { super(t, i); this.oldURL = i.oldURL || ''; this.newURL = i.newURL || ''; } }
    class ToggleEvent extends Event { constructor(t, i = {}) { super(t, i); this.oldState = i.oldState === undefined ? '' : String(i.oldState); this.newState = i.newState === undefined ? '' : String(i.newState); this.source = i.source ?? null; } }
    def('ToggleEvent', ToggleEvent);
    def('PopStateEvent', PopStateEvent); def('HashChangeEvent', HashChangeEvent); def('UIEvent', UIEvent); def('FocusEvent', FocusEvent);
    def('MouseEvent', MouseEvent); def('PointerEvent', PointerEvent); def('WheelEvent', WheelEvent); def('DragEvent', DragEvent);
    def('KeyboardEvent', KeyboardEvent); def('InputEvent', InputEvent); def('CompositionEvent', CompositionEvent); def('SubmitEvent', SubmitEvent);
    def('CookieChangeEvent', class CookieChangeEvent extends Event {
      constructor(t, i = {}) { super(t, i); this.changed = i.changed || []; this.deleted = i.deleted || []; }
    });
    return classes;
  }`;
