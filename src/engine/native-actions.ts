import { choose, focusedElement, getAttr, hasAttr, removeAttr, setAttr } from '../dom/node.js';
// Agent actions on the native engine (EngineAgentAPI.act): the event sequences a real browser fires
// for a person's mouse and keyboard, dispatched through the page's DOM, with the page's default
// actions (links, form submission, checkboxes, <option>s) run by MemoraPage.activate().
import type { MemoraElement } from '../dom/node.js';
import type { MemoraPage, ClickInit } from './page.js';
import type { ActionType, ActOptions, KeyModifier } from './agent-api.js';
import { fire, activeEditable, currentText, editText, implicitSubmit, pointerTarget } from '../cdp/input.js';
import { clickedFocus, focusNow, isFocusable, setTextValue, isElementRendered } from '../cdp/dom-compat.js';
import { tabFrom } from './tab-order.js';
import { cancelTopModal, isDetailsSummary } from '../dom/html-members.js';
import { pointerUp } from '../dom/pointer-capture.js';

type Mods = { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean };

const BUTTON_NUM = { left: 0, middle: 1, right: 2 } as const;
const BUTTONS_MASK = { left: 1, middle: 4, right: 2 } as const;

const hoverState: WeakMap<MemoraPage, MemoraElement | null> = new WeakMap();

function modsOf(list: KeyModifier[] | undefined): Mods {
  const set = new Set(list || []);
  return { altKey: set.has('Alt'), ctrlKey: set.has('Control'), metaKey: set.has('Meta'), shiftKey: set.has('Shift') };
}

// Element center in the synthetic layout (clientX/clientY of mouse events)
function point(el: MemoraElement): { clientX: number; clientY: number; screenX: number; screenY: number } {
  try {
    const r = el.getBoundingClientRect();
    const x = Math.round(r.x + r.width / 2);
    const y = Math.round(r.y + r.height / 2);
    return { clientX: x, clientY: y, screenX: x, screenY: y };
  } catch {
    return { clientX: 0, clientY: 0, screenX: 0, screenY: 0 };
  }
}

function ancestors(el: MemoraElement | null): MemoraElement[] {
  const out: MemoraElement[] = [];
  for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentNode) out.push(cur);
  return out;
}

function isDisabled(el: MemoraElement): boolean {
  if (!['button', 'input', 'select', 'textarea', 'option', 'optgroup', 'fieldset'].includes(el.localName)) return false;
  if (hasAttr(el, 'disabled')) return true;
  // a disabled <fieldset> disables its controls
  for (let cur = el.parentNode; cur && cur.nodeType === 1; cur = cur.parentNode) {
    if (cur.localName === 'fieldset' && hasAttr(cur, 'disabled')) return true;
  }
  return false;
}

// Mouse moves onto el: out/leave on what it leaves, over/enter on what it enters, then move
export function hover(page: MemoraPage, el: MemoraElement, mods: Partial<Mods> & { buttons?: number } = {}): void {
  const prev = hoverState.get(page) ?? null;
  const init = { ...point(el), buttons: 0, ...mods };
  el = pointerTarget(page, el, init);
  if (prev !== el) {
    (page.document as any).__memoraHover = el;
    const oldChain = prev && prev.isConnected ? ancestors(prev) : [];
    const newChain = ancestors(el);
    if (prev && prev.isConnected) {
      fire(page, prev, 'PointerEvent', 'pointerout', { ...init, relatedTarget: el });
      fire(page, prev, 'MouseEvent', 'mouseout', { ...init, relatedTarget: el });
      for (const a of oldChain.filter(a => !newChain.includes(a))) {
        fire(page, a, 'PointerEvent', 'pointerleave', { ...init, bubbles: false, cancelable: false, relatedTarget: el });
        fire(page, a, 'MouseEvent', 'mouseleave', { ...init, bubbles: false, cancelable: false, relatedTarget: el });
      }
    }
    fire(page, el, 'PointerEvent', 'pointerover', { ...init, relatedTarget: prev });
    for (const a of newChain.filter(a => !oldChain.includes(a)).reverse()) {
      fire(page, a, 'PointerEvent', 'pointerenter', { ...init, bubbles: false, cancelable: false, relatedTarget: prev });
    }
    fire(page, el, 'MouseEvent', 'mouseover', { ...init, relatedTarget: prev });
    for (const a of newChain.filter(a => !oldChain.includes(a)).reverse()) {
      fire(page, a, 'MouseEvent', 'mouseenter', { ...init, bubbles: false, cancelable: false, relatedTarget: prev });
    }
    hoverState.set(page, el);
  }
  fire(page, el, 'PointerEvent', 'pointermove', init);
  fire(page, el, 'MouseEvent', 'mousemove', init);
}

// Focus like a browser: blur/focusout on the old element, focus/focusin on the new one
export function focusElement(page: MemoraPage, el: MemoraElement): void {
  const doc: any = page.document;
  if (doc.__memoraActive === el && el.isConnected) return;
  focusNow(el);
}

export const focusTargetFor = clickedFocus;

// One press+release of a mouse button on el. Returns whether the page navigated.
async function mouseClick(page: MemoraPage, el: MemoraElement, opts: ActOptions, detail: number): Promise<boolean> {
  const button = opts.button ?? 'left';
  const mods = modsOf(opts.modifiers);
  const base = { ...point(el), ...mods, button: BUTTON_NUM[button], detail };
  const downNotPrevented = fire(page, el, 'PointerEvent', 'pointerdown', { ...base, buttons: BUTTONS_MASK[button], pressure: 0.5 })
    && fire(page, el, 'MouseEvent', 'mousedown', { ...base, buttons: BUTTONS_MASK[button] });
  if (downNotPrevented) {
    // mousedown's default action moves focus to the nearest focusable ancestor (or clears it)
    const target = focusTargetFor(el);
    const doc: any = page.document;
    if (target) { doc.__memoraPointing = true; try { focusElement(page, target); } finally { doc.__memoraPointing = false; } }
    else if (doc.__memoraActive && typeof doc.__memoraActive.blur === 'function') doc.__memoraActive.blur();
  }
  if (!el.isConnected) { pointerUp(page.document, () => {}); return false; }
  el = pointerTarget(page, el, { ...base, buttons: 0 });
  fire(page, el, 'PointerEvent', 'pointerup', { ...base, buttons: 0 });
  fire(page, el, 'MouseEvent', 'mouseup', { ...base, buttons: 0 });
  if (!el.isConnected) return false;
  if (button === 'right') {
    fire(page, el, 'MouseEvent', 'contextmenu', { ...base, buttons: 0 });
    fire(page, el, 'PointerEvent', 'auxclick', { ...base, buttons: 0 });
    return false;
  }
  if (button === 'middle') {
    fire(page, el, 'PointerEvent', 'auxclick', { ...base, buttons: 0 });
    // middle-click on a link opens it in a background tab
    const link = ancestors(el).find(a => a.localName === 'a' && hasAttr(a, 'href'));
    const href = link?.getAttribute('href') || '';
    if (link && page.onPopup && !href.startsWith('#') && !/^javascript:/i.test(href)) {
      page.onPopup(new URL(href, page.url).toString(), { foreground: false, opener: page, initiator: page.initiator() });
    }
    return false;
  }
  const clickInit: ClickInit = { ...base, buttons: 0 };
  const before = page.document;
  await page.activate(el, clickInit);
  return page.document !== before;
}

async function click(page: MemoraPage, el: MemoraElement, opts: ActOptions): Promise<void> {
  if (isDisabled(el)) throw new Error('Element is disabled');
  hover(page, el, modsOf(opts.modifiers));
  const count = Math.max(1, opts.clickCount ?? 1);
  for (let i = 1; i <= count; i++) {
    const navigated = await mouseClick(page, el, opts, i);
    if (navigated || !el.isConnected) return;
  }
  if (count >= 2 && (opts.button ?? 'left') === 'left') {
    fire(page, el, 'MouseEvent', 'dblclick', { ...point(el), ...modsOf(opts.modifiers), button: 0, buttons: 0, detail: count });
  }
}

// ── Keyboard ───────────────────────────────────────────────────────────────────────────────────

interface KeyDef { key: string; code: string; keyCode: number; text?: string; location?: number }

const NAMED_KEYS: Record<string, [string, number, string?]> = {
  Enter: ['Enter', 13, '\r'], Tab: ['Tab', 9], Backspace: ['Backspace', 8], Delete: ['Delete', 46],
  Escape: ['Escape', 27], ' ': ['Space', 32, ' '], Space: ['Space', 32, ' '],
  ArrowLeft: ['ArrowLeft', 37], ArrowUp: ['ArrowUp', 38], ArrowRight: ['ArrowRight', 39], ArrowDown: ['ArrowDown', 40],
  Home: ['Home', 36], End: ['End', 35], PageUp: ['PageUp', 33], PageDown: ['PageDown', 34], Insert: ['Insert', 45],
  Shift: ['ShiftLeft', 16], Control: ['ControlLeft', 17], Alt: ['AltLeft', 18], Meta: ['MetaLeft', 91],
  CapsLock: ['CapsLock', 20], ContextMenu: ['ContextMenu', 93],
};
const PUNCT_CODES: Record<string, [string, number]> = {
  ';': ['Semicolon', 186], '=': ['Equal', 187], ',': ['Comma', 188], '-': ['Minus', 189], '.': ['Period', 190],
  '/': ['Slash', 191], '`': ['Backquote', 192], '[': ['BracketLeft', 219], '\\': ['Backslash', 220], ']': ['BracketRight', 221], "'": ['Quote', 222],
};

function keyDef(name: string, shift: boolean): KeyDef {
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(name)) return { key: name, code: name, keyCode: 111 + Number(name.slice(1)) };
  const named = NAMED_KEYS[name];
  if (named) {
    const key = name === 'Space' ? ' ' : name;
    return { key, code: named[0], keyCode: named[1], text: named[2], location: /Left$/.test(named[0]) && name.length > 1 && ['Shift', 'Control', 'Alt', 'Meta'].includes(name) ? 1 : 0 };
  }
  if (/^Key[A-Z]$/.test(name)) name = name.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(name)) name = name.slice(5);
  if ([...name].length === 1) {
    const ch = name;
    if (/[a-z]/i.test(ch)) {
      const key = shift ? ch.toUpperCase() : ch;
      return { key, code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0), text: key };
    }
    if (/[0-9]/.test(ch)) return { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0), text: ch };
    const p = PUNCT_CODES[ch];
    return { key: ch, code: p ? p[0] : '', keyCode: p ? p[1] : 0, text: ch };
  }
  // Any other key name (MediaPlayPause, AudioVolumeUp...) is sent as given
  return { key: name, code: name, keyCode: 0 };
}

// "Control+Shift+A" -> modifiers + key; "Control++" is Control and "+"
function parseChord(chord: string): { mods: KeyModifier[]; key: string } {
  const parts: string[] = [];
  let rest = chord;
  while (rest.length) {
    const i = rest.indexOf('+', 1);
    if (i < 0) { parts.push(rest); break; }
    parts.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }
  const key = parts.pop() || '';
  const mods: KeyModifier[] = [];
  for (const p of parts) {
    const m = p === 'ControlOrMeta' ? (process.platform === 'darwin' ? 'Meta' : 'Control') : p === 'Ctrl' ? 'Control' : p === 'Cmd' || p === 'Command' ? 'Meta' : p === 'Option' ? 'Alt' : p;
    if (m !== 'Alt' && m !== 'Control' && m !== 'Meta' && m !== 'Shift') throw new Error(`Unknown modifier "${p}" in "${chord}"`);
    mods.push(m);
  }
  if (!key) throw new Error(`No key in "${chord}"`);
  return { mods, key };
}

const inTabOrder = (el: MemoraElement): boolean => isFocusable(el) && !isDisabled(el) && isElementRendered(el);

function moveCaret(el: MemoraElement, to: (len: number, pos: number) => number, extend: boolean): void {
  const a = el as any;
  const len = currentText(el).length;
  const pos = Math.min(a.__selEnd ?? len, len);
  const next = Math.max(0, Math.min(len, to(len, pos)));
  if (extend) a.__selEnd = next;
  else a.__selStart = a.__selEnd = next;
}

async function pressKey(page: MemoraPage, chord: string): Promise<void> {
  (page.document as any).__memoraQuietFocus = false;
  const { mods, key } = parseChord(chord);
  const state: Mods = { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
  const doc: any = page.document;
  const targetNow = (): MemoraElement => focusedElement(doc)!;
  const modKey: Record<KeyModifier, keyof Mods> = { Alt: 'altKey', Control: 'ctrlKey', Meta: 'metaKey', Shift: 'shiftKey' };

  for (const m of mods) {
    state[modKey[m]] = true;
    const d = keyDef(m, false);
    fire(page, targetNow(), 'KeyboardEvent', 'keydown', { key: d.key, code: d.code, keyCode: d.keyCode, location: 1, ...state });
  }
  const def = keyDef(key, state.shiftKey);
  const init = { key: def.key, code: def.code, keyCode: def.keyCode, which: def.keyCode, location: def.location || 0, ...state };
  const target = targetNow();
  const notPrevented = fire(page, target, 'KeyboardEvent', 'keydown', init);
  const editable = activeEditable(page);
  const shortcut = state.ctrlKey || state.metaKey;
  let activateOnKeyUp: MemoraElement | null = null;

  if (notPrevented) {
    const k = def.key;
    if (editable && shortcut && (k === 'a' || k === 'A')) {
      const a = editable as any;
      a.__selStart = 0;
      a.__selEnd = currentText(editable).length;
    } else if (k === 'Enter') {
      // A page that cancels keypress ("don't submit on Enter") stops the newline / implicit submission
      const pressed = def.text && !shortcut ? fire(page, target, 'KeyboardEvent', 'keypress', { ...init, charCode: 13 }) : true;
      if (!pressed) { /* cancelled by the page */ }
      else if (editable && editable.localName === 'textarea') editText(page, editable, '\n', 'insert');
      else if (editable && (editable as any).isContentEditable) editText(page, editable, '\n', 'insert');
      else if (editable && editable.localName === 'input') await implicitSubmit(page, editable);
      else if (target.localName === 'a' || target.localName === 'button' || isDetailsSummary(target) || (target.localName === 'input' && /^(submit|button|reset|image)$/i.test(getAttr(target, 'type') || ''))) await page.activate(target, { detail: 0 });
    } else if (k === 'Escape') {
      cancelTopModal(doc);
    } else if (k === 'Tab') {
      const next = tabFrom(doc, target, state.shiftKey, inTabOrder);
      if (next) focusElement(page, next);
    } else if (k === 'Backspace' && editable) {
      editText(page, editable, '', 'backspace');
    } else if (k === 'Delete' && editable) {
      editText(page, editable, '', 'delete');
    } else if (editable && (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Home' || k === 'End')) {
      const multiline = editable.localName === 'textarea' || (editable as any).isContentEditable;
      moveCaret(editable, (len, pos) => k === 'ArrowLeft' ? pos - 1 : k === 'ArrowRight' ? pos + 1 : k === 'Home' ? (multiline ? pos - (currentText(editable).slice(0, pos).split('\n').pop() || '').length : 0) : len, state.shiftKey);
    } else if (k === ' ' && !editable && (target.localName === 'button' || isDetailsSummary(target) || (target.localName === 'input' && /^(checkbox|radio|submit|button|reset|image)$/i.test(getAttr(target, 'type') || '')))) {
      // Space activates buttons and checkboxes when the key is released
      activateOnKeyUp = target;
    } else if (def.text && def.text !== '\r' && !shortcut && !state.altKey) {
      const charCode = def.text.charCodeAt(0);
      if (fire(page, target, 'KeyboardEvent', 'keypress', { ...init, charCode, keyCode: charCode }) && editable) {
        editText(page, editable, def.text, 'insert');
      }
    }
  }
  fire(page, targetNow(), 'KeyboardEvent', 'keyup', init);
  if (activateOnKeyUp && activateOnKeyUp.isConnected) await page.activate(activateOnKeyUp, { detail: 0 });
  for (const m of [...mods].reverse()) {
    state[modKey[m]] = false;
    const d = keyDef(m, false);
    fire(page, targetNow(), 'KeyboardEvent', 'keyup', { key: d.key, code: d.code, keyCode: d.keyCode, location: 1, ...state });
  }
}

// ── Form controls ──────────────────────────────────────────────────────────────────────────────

function isEditable(el: MemoraElement): boolean {
  if (el.localName === 'textarea') return true;
  if ((el as any).isContentEditable) return true;
  if (el.localName !== 'input') return false;
  const t = (getAttr(el, 'type') || 'text').toLowerCase();
  return !['checkbox', 'radio', 'file', 'submit', 'button', 'reset', 'image', 'hidden', 'range', 'color'].includes(t);
}

function assertWritable(el: MemoraElement): void {
  if (isDisabled(el)) throw new Error('Element is disabled');
  if (hasAttr(el, 'readonly') && el.localName !== 'div') throw new Error('Element is read-only');
}

async function fill(page: MemoraPage, el: MemoraElement, value: string): Promise<void> {
  if (el.localName === 'select') throw new Error('Element is a <select>: use the "select" action');
  const type = (getAttr(el, 'type') || '').toLowerCase();
  const settable = el.localName === 'input' && ['range', 'color', 'hidden'].includes(type);
  if (!isEditable(el) && !settable) throw new Error(`Element is not an <input>, <textarea> or [contenteditable] element that can be filled`);
  assertWritable(el);
  focusElement(page, el);
  const inputType = value ? 'insertText' : 'deleteContentBackward';
  if (!fire(page, el, 'InputEvent', 'beforeinput', { data: value || null, inputType })) return;
  if ((el as any).isContentEditable && el.localName !== 'input' && el.localName !== 'textarea') el.textContent = value;
  else setTextValue(el, value);
  const a = el as any;
  a.__selStart = a.__selEnd = value.length;
  fire(page, el, 'InputEvent', 'input', { data: value || null, inputType, cancelable: false });
  fire(page, el, 'Event', 'change', { cancelable: false, composed: false });
}

// Key by key (keydown, keypress, beforeinput, input, keyup), replacing the current value: what
// act(type) always did here, and what the chrome engine does
async function typeText(page: MemoraPage, el: MemoraElement, text: string): Promise<void> {
  if (el.localName === 'select') {
    if (!page.selectDropdownOption(el, text)) throw new Error(`No option "${text}" in the <select>`);
    return;
  }
  if (!isEditable(el)) {
    // Not a text control (custom widget): set its value like earlier versions did
    setTextValue(el, text);
    fire(page, el, 'Event', 'input', { cancelable: false });
    fire(page, el, 'Event', 'change', { cancelable: false, composed: false });
    return;
  }
  assertWritable(el);
  focusElement(page, el);
  const a = el as any;
  const before = currentText(el);
  a.__selStart = 0;
  a.__selEnd = before.length;
  if (!text && before) editText(page, el, '', 'delete');
  for (const ch of text) {
    if (!el.isConnected) break;
    if (ch === '\n' || ch === '\r') { await pressKey(page, 'Enter'); continue; }
    if (ch === '\t') { await pressKey(page, 'Tab'); continue; }
    const shift = ch !== ch.toLowerCase();
    const def = keyDef(ch, shift);
    const init = { key: ch, code: def.code, keyCode: def.keyCode, which: def.keyCode, shiftKey: shift };
    const target = focusedElement(page.document) || el;
    if (fire(page, target, 'KeyboardEvent', 'keydown', init)
      && fire(page, target, 'KeyboardEvent', 'keypress', { ...init, charCode: ch.codePointAt(0), keyCode: ch.codePointAt(0) })) {
      const editable = activeEditable(page);
      if (editable) editText(page, editable, ch, 'insert');
    }
    fire(page, target, 'KeyboardEvent', 'keyup', init);
  }
  // Browsers commit the value (change) on blur; agents read the page right after typing
  if (el.isConnected && currentText(el) !== before && el.localName !== 'div') fire(page, el, 'Event', 'change', { cancelable: false, composed: false });
}

function selectElementFor(el: MemoraElement): MemoraElement | null {
  if (el.localName === 'select') return el;
  if (el.localName === 'option') {
    for (let cur = el.parentNode; cur && cur.nodeType === 1; cur = cur.parentNode) if (cur.localName === 'select') return cur;
  }
  if (el.localName === 'label') {
    const ctl = (el as any).control as MemoraElement | null;
    if (ctl && ctl.localName === 'select') return ctl;
  }
  return null;
}

async function selectOptions(page: MemoraPage, el: MemoraElement, wanted: string[]): Promise<void> {
  const select = selectElementFor(el);
  if (!select) {
    // custom dropdown (combobox, listbox...): open it and click the matching option
    for (const w of wanted) if (!page.selectDropdownOption(el, w)) throw new Error(`No option "${w}" found`);
    return;
  }
  if (isDisabled(select)) throw new Error('Element is disabled');
  const multiple = hasAttr(select, 'multiple');
  if (!multiple && wanted.length > 1) throw new Error('Cannot select multiple options in a single <select>');
  const options = select.querySelectorAll('option');
  const chosen: MemoraElement[] = [];
  for (const w of wanted) {
    const norm = w.trim();
    const match = options.find(o => o.value === w)
      ?? options.find(o => (o as any).label === norm || o.textContent.replace(/\s+/g, ' ').trim() === norm)
      ?? options.find(o => o.textContent.replace(/\s+/g, ' ').trim().toLowerCase() === norm.toLowerCase());
    if (!match) throw new Error(`No option with value or label "${w}" (options: ${options.map(o => JSON.stringify(o.value)).join(', ')})`);
    if (isDisabled(match)) throw new Error(`Option "${w}" is disabled`);
    chosen.push(match);
  }
  focusElement(page, select);
  choose(select, chosen);
  fire(page, select, 'Event', 'input', { cancelable: false });
  fire(page, select, 'Event', 'change', { cancelable: false, composed: false });
}

function checkable(el: MemoraElement): { el: MemoraElement; kind: 'checkbox' | 'radio' | 'aria' } {
  let target = el;
  if (el.localName === 'label') {
    const ctl = (el as any).control as MemoraElement | null;
    if (ctl) target = ctl;
  }
  const type = (getAttr(target, 'type') || '').toLowerCase();
  if (target.localName === 'input' && (type === 'checkbox' || type === 'radio')) return { el: target, kind: type };
  const role = (getAttr(target, 'role') || '').toLowerCase();
  if (['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio', 'option'].includes(role) || hasAttr(target, 'aria-checked')) {
    return { el: target, kind: role === 'radio' || role === 'menuitemradio' ? 'radio' : 'aria' };
  }
  const inner = el.querySelector('input[type="checkbox"], input[type="radio"]');
  if (inner) return checkable(inner);
  throw new Error('Not a checkbox or radio button');
}

function isChecked(c: { el: MemoraElement; kind: string }): boolean {
  if (c.el.localName === 'input') return hasAttr(c.el, 'checked');
  return (getAttr(c.el, 'aria-checked') || getAttr(c.el, 'aria-selected')) === 'true';
}

async function setChecked(page: MemoraPage, el: MemoraElement, want: boolean, opts: ActOptions): Promise<void> {
  const c = checkable(el);
  if (isChecked(c) === want) return;
  if (!want && c.kind === 'radio') throw new Error('Cannot uncheck a radio button: check another option of its group');
  // Through a real click, so the page's handlers run (the click lands on what was targeted, e.g. a label)
  await click(page, c.el, { ...opts, button: 'left', clickCount: 1 });
  if (isChecked(checkable(c.el)) !== want) throw new Error(`Clicking did not ${want ? 'check' : 'uncheck'} the element`);
}

// ── Scroll / drag / upload ─────────────────────────────────────────────────────────────────────

function scroll(page: MemoraPage, el: MemoraElement | null, opts: ActOptions): void {
  if (!opts.direction) {
    if (!el) throw new Error('scroll needs a target or a direction');
    (el as any).scrollIntoView?.();
    hover(page, el);
    return;
  }
  const vp = page.emulation?.viewport ?? { width: 1280, height: 720 };
  const vertical = opts.direction === 'up' || opts.direction === 'down';
  const amount = opts.amount ?? (vertical ? vp.height : vp.width);
  const sign = opts.direction === 'up' || opts.direction === 'left' ? -1 : 1;
  const dx = vertical ? 0 : sign * amount;
  const dy = vertical ? sign * amount : 0;
  const wheelTarget = el || (page.document as any).body || page.document.documentElement;
  // A wheel event first; preventDefault() on it cancels the scroll, as in browsers
  if (wheelTarget && !fire(page, wheelTarget, 'WheelEvent', 'wheel', { ...(el ? point(el) : {}), deltaX: dx, deltaY: dy, deltaMode: 0 })) return;
  if (el && el !== page.document.documentElement && el.localName !== 'body') {
    (el as any).scrollBy(dx, dy);
  } else {
    page.sandbox.scrollWindowBy(dx, dy);
  }
}

function isDraggable(el: MemoraElement): boolean {
  const d = getAttr(el, 'draggable');
  if (d !== null) return d.toLowerCase() === 'true';
  return (el.localName === 'a' && hasAttr(el, 'href')) || el.localName === 'img';
}

async function drag(page: MemoraPage, source: MemoraElement, dest: MemoraElement): Promise<void> {
  hover(page, source);
  const from = point(source);
  const to = point(dest);
  fire(page, source, 'PointerEvent', 'pointerdown', { ...from, button: 0, buttons: 1, pressure: 0.5 });
  const downOk = fire(page, source, 'MouseEvent', 'mousedown', { ...from, button: 0, buttons: 1, detail: 1 });
  if (downOk) {
    const f = focusTargetFor(source);
    if (f) focusElement(page, f);
  }
  const held = pointerTarget(page, source, { ...from, buttons: 1 });
  fire(page, held, 'PointerEvent', 'pointermove', { ...from, buttons: 1 });
  fire(page, held, 'MouseEvent', 'mousemove', { ...from, buttons: 1 });

  const dragged = ancestors(source).find(isDraggable);
  const dataTransfer = page.sandbox.evaluateRaw('new DataTransfer()');
  if (dragged && downOk) {
    if (dragged.localName === 'a') dataTransfer.setData('text/uri-list', (dragged as any).href || getAttr(dragged, 'href'));
    const dragInit = (p: typeof from, extra: Record<string, any> = {}) => ({ ...p, button: 0, buttons: 1, dataTransfer, ...extra });
    if (fire(page, dragged, 'DragEvent', 'dragstart', dragInit(from))) {
      // the pointer stream is taken over by the drag
      fire(page, source, 'PointerEvent', 'pointercancel', { ...from, buttons: 0, cancelable: false });
      pointerUp(page.document, (el, type) => { fire(page, el, 'PointerEvent', type, { ...from, buttons: 0, cancelable: false }); });
      fire(page, dragged, 'DragEvent', 'drag', dragInit(from));
      fire(page, dest, 'DragEvent', 'dragenter', dragInit(to));
      // A drop target accepts by cancelling dragover; otherwise nothing is dropped
      const accepted = !fire(page, dest, 'DragEvent', 'dragover', dragInit(to));
      if (accepted) {
        if (dataTransfer.dropEffect === 'none') dataTransfer.dropEffect = dataTransfer.effectAllowed === 'all' || dataTransfer.effectAllowed === 'uninitialized' ? 'move' : String(dataTransfer.effectAllowed).replace(/^(copy|move|link).*/i, '$1').toLowerCase();
        fire(page, dest, 'DragEvent', 'drop', dragInit(to, { buttons: 0 }));
      } else {
        fire(page, dest, 'DragEvent', 'dragleave', dragInit(to));
        dataTransfer.dropEffect = 'none';
      }
      fire(page, dragged, 'DragEvent', 'dragend', dragInit(to, { buttons: 0 }));
      hoverState.set(page, dest);
      (page.document as any).__memoraHover = dest;
      return;
    }
  }
  // Not draggable (or dragstart cancelled): a plain mouse drag
  hover(page, dest, { buttons: 1 });
  dest = pointerTarget(page, dest, { ...to, buttons: 1 });
  fire(page, dest, 'PointerEvent', 'pointermove', { ...to, buttons: 1 });
  fire(page, dest, 'MouseEvent', 'mousemove', { ...to, buttons: 1 });
  fire(page, dest, 'PointerEvent', 'pointerup', { ...to, button: 0, buttons: 0 });
  fire(page, dest, 'MouseEvent', 'mouseup', { ...to, button: 0, buttons: 0 });
}

function fileInputFor(el: MemoraElement): MemoraElement {
  if (el.isFileInput) return el;
  const ctl = el.localName === 'label' ? (el as any).control as MemoraElement | null : null;
  if (ctl?.isFileInput) return ctl;
  const inner = el.querySelector('input[type="file"]');
  if (inner) return inner;
  throw new Error('Not an <input type=file> (or a label/container of one)');
}

// ── Entry point ────────────────────────────────────────────────────────────────────────────────

export async function performAction(
  page: MemoraPage,
  target: string,
  type: ActionType,
  text: string | undefined,
  opts: ActOptions,
): Promise<void> {
  const resolve = (t: string): MemoraElement => {
    const el = page.resolveElement(t);
    if (!el) throw new Error(`Element "${t}" not found`);
    return el;
  };
  // press and scroll may act on the page itself
  const el = target ? resolve(target) : null;
  const need = (): MemoraElement => {
    if (!el) throw new Error(`Action "${type}" needs a target`);
    return el;
  };
  switch (type) {
    case 'click':
      return click(page, need(), opts);
    case 'dblclick':
      return click(page, need(), { ...opts, clickCount: Math.max(2, opts.clickCount ?? 2) });
    case 'rightclick':
      return click(page, need(), { ...opts, button: 'right', clickCount: 1 });
    case 'hover':
      hover(page, need(), modsOf(opts.modifiers));
      return;
    case 'focus':
      focusElement(page, need());
      return;
    case 'type':
      return typeText(page, need(), text ?? '');
    case 'fill':
      return fill(page, need(), text ?? (typeof opts.value === 'string' ? opts.value : ''));
    case 'press': {
      const key = opts.key ?? text;
      if (!key) throw new Error('press needs a key, e.g. "Enter" or "Control+A"');
      // On the page itself the key goes to what has the focus
      if (el && el !== page.document.body && el !== page.document.documentElement) focusElement(page, el);
      return pressKey(page, key);
    }
    case 'select': {
      const v = opts.value ?? text;
      if (v === undefined) throw new Error('select needs a value (or visible label)');
      return selectOptions(page, need(), Array.isArray(v) ? v : [v]);
    }
    case 'check':
      return setChecked(page, need(), true, opts);
    case 'uncheck':
      return setChecked(page, need(), false, opts);
    case 'scroll':
      scroll(page, el, opts);
      return;
    case 'upload': {
      const files = opts.files ?? (text ? [text] : []);
      if (!files.length) throw new Error('upload needs files');
      return page.setInputFiles(fileInputFor(need()), files);
    }
    case 'drag': {
      if (!opts.toTarget) throw new Error('drag needs toTarget');
      return drag(page, need(), resolve(opts.toTarget));
    }
    default:
      throw new Error(`Unknown action type "${type}"`);
  }
}
