import vm from 'node:vm';
import { MemoraElement, REALM, chosenOptions, getAttr, hasAttr, insertNode, make, makeElement, optionsOf, readValue, removeNode, setAttr, writeValue } from './node.js';
import { HTML_NS } from './names.js';
import { radioGroupOf } from './form-owner.js';
import { faceOf, providers } from './faces.js';
import { NUMERIC, rangeLimits, sanitize, stepOf, stepped, steps } from './input-values.js';
import { initialOf, isDisabledControl, outputDefault, setOutputDefault, undoState, writeOutput } from '../engine/activation.js';

// Form controls as page scripts see them: values by type, the selection inside a text field, and the checks a form
// makes before it is sent (HTML Standard, "Constraints")

type Members = Record<string, PropertyDescriptor>;
const accessor = (get: (this: any) => any, set?: (this: any, v: any) => void): PropertyDescriptor => ({ get, set, configurable: true, enumerable: true });
const methods = (fns: Record<string, (this: any, ...args: any[]) => any>): Members =>
  Object.fromEntries(Object.entries(fns).map(([name, value]) => [name, { value, writable: true, configurable: true, enumerable: true }]));

const TYPES = new Set('hidden text search tel url email password date month week time datetime-local number range color checkbox radio file submit image reset button'.split(' '));
export const inputType = (el: MemoraElement): string => { const t = (getAttr(el, 'type') ?? '').toLowerCase(); return TYPES.has(t) ? t : 'text'; };
const isInput = (el: MemoraElement) => el.localName === 'input';
const kindOf = (el: MemoraElement) => (isInput(el) ? inputType(el) : el.localName);
const attrOf = (el: MemoraElement) => (name: string) => (name === 'value' ? initialOf(el, 'value') : getAttr(el, name));
const invalidState = (what: string) => new DOMException(what, 'InvalidStateError');
const later = (el: MemoraElement, fn: () => void) => { const realm = el[REALM] as any; if (realm?.attached) realm.host.task(fn); };

// ---- Values

const NO_STATE = /^(hidden|submit|image|reset|button|checkbox|radio)$/;
// Fields whose value came from a person's input: only those can be too long or too short
const typed = new WeakSet<MemoraElement>();
export function markTyped(el: MemoraElement): void { typed.add(el); }

const inputValue = accessor(function () { return readValue(this); }, function (v) {
  const text = v === null ? '' : String(v);
  const type = inputType(this);
  if (type === 'file') { if (text) throw invalidState("Failed to set the 'value' property on 'HTMLInputElement': This input element accepts a filename, which may only be programmatically set to the empty string."); writeValue(this, ''); return; }
  if (NO_STATE.test(type)) { setAttr(this, 'value', text); return; }
  const before = readValue(this);
  typed.delete(this);
  writeValue(this, sanitize(type, text, attrOf(this)));
  if (readValue(this) !== before) caretToEnd(this);
});
const textareaValue = accessor(function () { return readValue(this); }, function (v) {
  const before = readValue(this);
  typed.delete(this);
  writeValue(this, (v === null ? '' : String(v)).replace(/\r\n?/g, '\n'));
  if (readValue(this) !== before) caretToEnd(this);
});

// The three kinds of value: a state of its own, the attribute, or a file name
const mode = (type: string) => { const t = TYPES.has(type.toLowerCase()) ? type.toLowerCase() : 'text'; return t === 'file' ? 'file' : NO_STATE.test(t) ? 'attribute' : 'state'; };
export function inputTypeChanged(el: MemoraElement, from: string, to: string, value: string): void {
  const [a, b] = [mode(from), mode(to)];
  if (a === 'state' && b === 'attribute') { undoState(el, 'value'); if (value !== '') setAttr(el, 'value', value); }
  else if (b === 'state' && a !== 'state') undoState(el, 'value');
  else if (a === 'state' && b === 'file') undoState(el, 'value');
  if (!SELECTABLE.test(from.toLowerCase() || 'text') && SELECTABLE.test(inputType(el))) { (el as any).__selStart = (el as any).__selEnd = 0; (el as any).__selDirection = 'none'; }
}

const numeric = (el: MemoraElement) => NUMERIC[inputType(el)];
const read = (el: MemoraElement): number | null => (readValue(el) === '' ? null : numeric(el)?.read(readValue(el)) ?? null);
const limit = (el: MemoraElement, name: 'min' | 'max'): number | null => {
  if (inputType(el) === 'range') return rangeLimits(attrOf(el))[name];
  const text = getAttr(el, name);
  return text === null ? null : numeric(el)?.read(text) ?? null;
};
const stepBase = (el: MemoraElement): number => {
  const kind = numeric(el);
  for (const text of [getAttr(el, 'min'), initialOf(el, 'value')]) { const n = text === null ? null : kind.read(text); if (n !== null) return n; }
  return kind.base;
};
const dateOf = (el: MemoraElement, ms: number) => { const D = (el[REALM] as any)?.attached ? (el.ownerDocument as any)?.defaultView?.Date : undefined; return new (D ?? Date)(ms); };

function step(el: MemoraElement, count: number, method: string): void {
  const kind = numeric(el);
  if (!kind) throw invalidState(`Failed to execute '${method}' on 'HTMLInputElement': This form element is not steppable.`);
  const size = stepOf(inputType(el), attrOf(el));
  if (size === null) throw invalidState(`Failed to execute '${method}' on 'HTMLInputElement': This form element does not have an allowed value step.`);
  const [min, max, base] = [limit(el, 'min'), limit(el, 'max'), stepBase(el)];
  if (min !== null && max !== null && min > max) return;
  const lowest = min === null ? -Infinity : Math.ceil(steps(min, base, size));
  const highest = max === null ? Infinity : Math.floor(steps(max, base, size));
  if (lowest > highest || !count) return;
  const before = read(el) ?? 0;
  const at = steps(before, base, size);
  let k = Number.isInteger(at) ? at + count : count > 0 ? Math.ceil(at) + count - 1 : Math.floor(at) + count + 1;
  k = Math.max(lowest, Math.min(highest, k));
  const value = stepped(base, size, k);
  if (count > 0 ? value < before : value > before) return;
  inputValue.set!.call(el, kind.write(value));
}
const times = (args: IArguments | any[]) => (args.length ? Number(args[0]) | 0 : 1);

// ---- Selection inside a text field. The engine's own typing uses the same two fields

const SELECTABLE = /^(text|search|tel|url|password|textarea)$/;
const NO_SELECT = /^(hidden|range|checkbox|radio|submit|image|reset|button)$/;
const lengthOf = (el: any): number => readValue(el).length;
const bounds = (el: any) => { const n = lengthOf(el); const end = Math.min(el.__selEnd ?? 0, n); return { start: Math.min(el.__selStart ?? 0, end), end, direction: (el.__selDirection as string) ?? 'none' }; };
function caretToEnd(el: any): void { el.__selStart = el.__selEnd = lengthOf(el); el.__selDirection = 'none'; }
function selectIn(el: any, start: number, end: number, direction?: unknown): void {
  const before = bounds(el);
  const n = lengthOf(el);
  el.__selEnd = Math.min(end, n);
  el.__selStart = Math.min(start, el.__selEnd);
  el.__selDirection = direction === 'forward' || direction === 'backward' ? direction : 'none';
  const now = bounds(el);
  if (now.start !== before.start || now.end !== before.end || now.direction !== before.direction) later(el, () => { el._emit({ type: 'select', target: el, bubbles: true, cancelable: false }); });
}
const selectable = (el: MemoraElement, what: string): void => {
  if (!SELECTABLE.test(kindOf(el))) throw invalidState(`${what} on '${isInput(el) ? 'HTMLInputElement' : 'HTMLTextAreaElement'}': The input element's type ('${kindOf(el)}') does not support selection.`);
};
const part = (name: 'start' | 'end' | 'direction', write: (el: any, v: any) => void) => {
  const property = `selection${name[0].toUpperCase()}${name.slice(1)}`;
  return accessor(function () { return SELECTABLE.test(kindOf(this)) ? bounds(this)[name] : null; }, function (v) { selectable(this, `Failed to set the '${property}' property`); write(this, v); });
};
const selection: Members = {
  selectionStart: part('start', (el, v) => { const b = bounds(el); selectIn(el, v >>> 0, Math.max(b.end, v >>> 0), b.direction); }),
  selectionEnd: part('end', (el, v) => { const b = bounds(el); selectIn(el, b.start, v >>> 0, b.direction); }),
  selectionDirection: part('direction', (el, v) => { const b = bounds(el); selectIn(el, b.start, b.end, String(v)); }),
  ...methods({
    select() { if (!NO_SELECT.test(kindOf(this))) selectIn(this, 0, lengthOf(this)); },
    setSelectionRange(start: any, end: any, direction?: any) {
      selectable(this, "Failed to execute 'setSelectionRange'");
      selectIn(this, start >>> 0, end >>> 0, direction === undefined ? undefined : String(direction));
    },
    setRangeText(replacement: any, start?: any, end?: any, mode: any = 'preserve') {
      if (!arguments.length) throw new TypeError("Failed to execute 'setRangeText': 1 argument required, but only 0 present.");
      selectable(this, "Failed to execute 'setRangeText'");
      if (!['select', 'start', 'end', 'preserve'].includes(String(mode))) throw new TypeError(`Failed to execute 'setRangeText': The provided value '${mode}' is not a valid enum value of type SelectionMode.`);
      const now = bounds(this);
      const text = String(replacement);
      const given = arguments.length > 1;
      if (given && start >>> 0 > end >>> 0) throw new DOMException(`Failed to execute 'setRangeText': The provided start value (${start >>> 0}) is larger than the provided end value (${end >>> 0}).`, 'IndexSizeError');
      const n = lengthOf(this);
      const from = given ? Math.min(start >>> 0, n) : now.start;
      const to = given ? Math.min(end >>> 0, n) : now.end;
      const value: string = readValue(this);
      typed.delete(this);
      writeValue(this, value.slice(0, from) + text + value.slice(to));
      const last = from + text.length;
      const delta = text.length - (to - from);
      const moved = (at: number, inside: number) => (at > to ? at + delta : at > from ? inside : at);
      if (mode === 'select') selectIn(this, from, last);
      else if (mode === 'start') selectIn(this, from, from);
      else if (mode === 'end') selectIn(this, last, last);
      else selectIn(this, moved(now.start, from), moved(now.end, last));
    },
  }),
};

// ---- Constraints

const custom = new WeakMap<MemoraElement, string>();
const READ_ONLY = /^(text|search|tel|url|email|password|date|month|week|time|datetime-local|number|textarea)$/;
// Whether the control takes part in the checks of its form
export function willValidate(el: MemoraElement): boolean {
  const face = faceOf(el);
  if (!(face || /^(input|select|textarea|button)$/.test(el.localName)) || isDisabledControl(el)) return false;
  if (el.localName === 'button') { const t = getAttr(el, 'type')?.toLowerCase(); if (t === 'reset' || t === 'button') return false; }
  const kind = kindOf(el);
  if (isInput(el) && /^(hidden|reset|button)$/.test(kind)) return false;
  if ((isInput(el) || kind === 'textarea' || face) && hasAttr(el, 'readonly')) return false;
  for (let p: any = el.parentNode; p; p = p.parentNode) if (p.localName === 'datalist') return false;
  return true;
}

const REQUIRABLE = /^(text|search|tel|url|email|password|date|month|week|time|datetime-local|number|checkbox|radio|file|select|textarea)$/;
function valueMissing(el: MemoraElement): boolean {
  const kind = kindOf(el);
  if (!REQUIRABLE.test(kind)) return false;
  if (kind === 'radio') { if (!getAttr(el, 'name')) return false; const group = radioGroupOf(el); return group.some(o => hasAttr(o, 'required')) && !group.some(o => hasAttr(o, 'checked')); }
  if (!hasAttr(el, 'required')) return false;
  if (kind === 'checkbox') return !hasAttr(el, 'checked');
  if (kind === 'select') {
    const options = optionsOf(el);
    const chosen = chosenOptions(el);
    if (hasAttr(el, 'multiple') || !chosen.length) return !chosen.length;
    const one = chosen[0];
    // The first option without a value is a hint, not a choice
    return one === options[0] && readValue(one) === '' && one.parentNode === el && !(Number(getAttr(el, 'size')) > 1);
  }
  // What cannot be changed is not missing
  return !(READ_ONLY.test(kind) && (hasAttr(el, 'readonly') || isDisabledControl(el))) && readValue(el) === '';
}

const EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const mails = (el: MemoraElement) => (inputType(el) === 'email' && hasAttr(el, 'multiple') ? readValue(el).split(',') : [readValue(el)]);
function typeMismatch(el: MemoraElement): boolean {
  const kind = kindOf(el);
  if (readValue(el) === '') return false;
  if (kind === 'url') { try { new URL(readValue(el)); return false; } catch { return true; } }
  return kind === 'email' && !mails(el).every(m => EMAIL.test(m));
}

// A pattern of the page may take for ever: it gets its own time limit
let matcher: { context: vm.Context; script: vm.Script } | null = null;
function matches(pattern: string, value: string): boolean {
  try { new RegExp(pattern, 'v'); } catch { return true; }
  matcher ??= { context: vm.createContext(Object.create(null)), script: new vm.Script("new RegExp('^(?:' + pattern + ')$', 'v').test(value)") };
  Object.assign(matcher.context, { pattern, value });
  try { return !!matcher.script.runInContext(matcher.context, { timeout: 250 }); } catch { return true; }
}
function patternMismatch(el: MemoraElement): boolean {
  const pattern = getAttr(el, 'pattern');
  return pattern !== null && /^(text|search|tel|url|email|password)$/.test(kindOf(el)) && readValue(el) !== '' && !mails(el).every(m => matches(pattern, m));
}
function lengthWrong(el: MemoraElement, attr: 'maxlength' | 'minlength'): boolean {
  const n = Number(getAttr(el, attr) ?? NaN);
  if (!typed.has(el) || !(n >= 0) || !/^(text|search|tel|url|email|password|textarea)$/.test(kindOf(el))) return false;
  return attr === 'maxlength' ? readValue(el).length > n : readValue(el) !== '' && readValue(el).length < n;
}
function outside(el: MemoraElement, side: 'min' | 'max'): boolean {
  if (!isInput(el) || !numeric(el)) return false;
  const value = read(el);
  if (value === null) return false;
  const min = limit(el, 'min');
  const max = limit(el, 'max');
  // A time may run over midnight
  if (inputType(el) === 'time' && min !== null && max !== null && min > max) return value > max && value < min;
  return side === 'min' ? min !== null && value < min : max !== null && value > max;
}
function stepMismatch(el: MemoraElement): boolean {
  if (!isInput(el) || !numeric(el)) return false;
  const value = read(el);
  const size = stepOf(inputType(el), attrOf(el));
  return value !== null && size !== null && !Number.isInteger(steps(value, stepBase(el), size));
}
const badInput = (el: MemoraElement) => typed.has(el) && isInput(el) && inputType(el) === 'number' && !!getAttr(el, 'value') && readValue(el) === '';

// Whether a value is inside its limits; null: there are none
export function inRange(el: MemoraElement): boolean | null {
  if (!isInput(el) || !numeric(el) || !willValidate(el) || (limit(el, 'min') === null && limit(el, 'max') === null)) return null;
  return !outside(el, 'min') && !outside(el, 'max');
}

const CHECKS: [name: string, test: (el: MemoraElement) => boolean, message: (el: MemoraElement) => string][] = [
  ['valueMissing', valueMissing, el => ({ checkbox: 'Please check this box if you want to proceed.', radio: 'Please select one of these options.', select: 'Please select an item in the list.', file: 'Please select a file.' } as Record<string, string>)[kindOf(el)] ?? 'Please fill out this field.'],
  ['typeMismatch', typeMismatch, el => (inputType(el) === 'url' ? 'Please enter a URL.' : 'Please enter an email address.')],
  ['patternMismatch', patternMismatch, () => 'Please match the requested format.'],
  ['tooLong', el => lengthWrong(el, 'maxlength'), el => `Please shorten this text to ${getAttr(el, 'maxlength')} characters or less (you are currently using ${readValue(el).length} characters).`],
  ['tooShort', el => lengthWrong(el, 'minlength'), el => `Please lengthen this text to ${getAttr(el, 'minlength')} characters or more (you are currently using ${readValue(el).length} characters).`],
  ['rangeUnderflow', el => outside(el, 'min'), el => `Value must be greater than or equal to ${getAttr(el, 'min')}.`],
  ['rangeOverflow', el => outside(el, 'max'), el => `Value must be less than or equal to ${getAttr(el, 'max')}.`],
  ['stepMismatch', stepMismatch, () => 'Please enter a valid value.'],
  ['badInput', badInput, () => 'Please enter a number.'],
  ['customError', el => !!custom.get(el), el => custom.get(el)!],
];
// A form-associated custom element says itself what is wrong with it
const fails = (el: MemoraElement, name: string, test: (el: MemoraElement) => boolean): boolean => { const face = faceOf(el); return face ? !!face.flags[name] : test(el); };
export const isValid = (el: MemoraElement): boolean => !CHECKS.some(([name, test]) => fails(el, name, test));
export function validationMessage(el: MemoraElement): string {
  if (!willValidate(el)) return '';
  const face = faceOf(el);
  if (face) return face.message;
  return custom.get(el) || CHECKS.find(([, test]) => test(el))?.[2](el) || '';
}

export class MemoraValidityState {
  readonly #el: MemoraElement;
  constructor(el: MemoraElement) { this.#el = el; }
  get [Symbol.toStringTag](): string { return 'ValidityState'; }
  get valid(): boolean { return isValid(this.#el); }
  static {
    for (const [name, test] of CHECKS) Object.defineProperty(this.prototype, name, { get(this: MemoraValidityState) { return fails(this.#el, name, test); }, configurable: true, enumerable: true });
  }
}
const states = new WeakMap<MemoraElement, MemoraValidityState>();

function check(el: MemoraElement): { ok: boolean; handled: boolean } {
  if (!willValidate(el) || isValid(el)) return { ok: true, handled: true };
  return { ok: false, handled: !el._emit({ type: 'invalid', target: el, bubbles: false, cancelable: true }) };
}
// Tells every invalid control; returns those whose "invalid" event nobody cancelled, or null when all are fine
export function invalidControls(form: MemoraElement): MemoraElement[] | null {
  const wrong = ((form as any).elements as MemoraElement[]).filter(el => willValidate(el) && !isValid(el));
  return wrong.length ? wrong.filter(el => !check(el).handled) : null;
}

const validityOf = (el: MemoraElement) => { let s = states.get(el); if (!s) states.set(el, (s = make(el, MemoraValidityState, el))); return s; };
const report = (el: MemoraElement) => { const { ok, handled } = check(el); if (!handled) el.focus(); return ok; };
providers.checks = { willValidate, validity: validityOf, check: el => check(el).ok, report };
const validation: Members = {
  willValidate: accessor(function () { return willValidate(this); }),
  validity: accessor(function () { return validityOf(this); }),
  validationMessage: accessor(function () { return validationMessage(this); }),
  ...methods({
    checkValidity() { return check(this).ok; },
    reportValidity() { return report(this); },
    setCustomValidity(message: any) {
      if (!arguments.length) throw new TypeError("Failed to execute 'setCustomValidity': 1 argument required, but only 0 present.");
      custom.set(this, String(message).replace(/\r\n?/g, '\n'));
    },
  }),
};

export const CONTROL_MEMBERS: Record<string, Members> = {
  HTMLInputElement: {
    ...validation, ...selection, value: inputValue,
    valueAsNumber: accessor(function () { return read(this) ?? NaN; }, function (v) {
      const n = Number(v);
      if (Math.abs(n) === Infinity) throw new TypeError("Failed to set the 'valueAsNumber' property on 'HTMLInputElement': The value provided is infinite.");
      if (!numeric(this)) throw invalidState("Failed to set the 'valueAsNumber' property on 'HTMLInputElement': This input element does not support Number values.");
      inputValue.set!.call(this, Number.isNaN(n) ? '' : numeric(this).write(n));
    }),
    valueAsDate: accessor(function () {
      const n = numeric(this)?.date ? read(this) : null;
      return n === null ? null : dateOf(this, inputType(this) === 'month' ? Date.UTC(1970, n) : n);
    }, function (v) {
      if (!numeric(this)?.date) throw invalidState("Failed to set the 'valueAsDate' property on 'HTMLInputElement': This input element does not support Date values.");
      if (v !== null && Object.prototype.toString.call(v) !== '[object Date]') throw new TypeError("Failed to set the 'valueAsDate' property on 'HTMLInputElement': The provided value is not a Date.");
      const ms = v === null ? NaN : Number(v);
      const d = new Date(ms);
      inputValue.set!.call(this, Number.isNaN(ms) ? '' : numeric(this).write(inputType(this) === 'month' ? (d.getUTCFullYear() - 1970) * 12 + d.getUTCMonth() : ms));
    }),
    list: accessor(function () { const id = getAttr(this, 'list'); const hit = id && (this.getRootNode() as MemoraElement).querySelector(`[id="${id.replace(/["\\]/g, '\\$&')}"]`); return hit && hit.localName === 'datalist' ? hit : null; }),
    ...methods({ stepUp() { step(this, times(arguments), 'stepUp'); }, stepDown() { step(this, -times(arguments), 'stepDown'); } }),
  },
  HTMLTextAreaElement: { ...validation, ...selection, value: textareaValue, textLength: accessor(function () { return lengthOf(this); }) },
  HTMLSelectElement: {
    ...validation,
    length: accessor(function () { return optionsOf(this).length; }, function (v) {
      const all = optionsOf(this);
      const n = v >>> 0;
      for (const o of all.slice(n)) removeNode(o.parentNode, o);
      if (n > all.length && n <= 100000) for (let i = all.length; i < n; i++) insertNode(this, makeElement(this, HTML_NS, 'option', null));
    }),
    ...methods({
      item(i: any) { return optionsOf(this)[i >>> 0] ?? null; },
      namedItem(name: any) { const n = String(name); return (n && optionsOf(this).find(o => getAttr(o, 'id') === n || getAttr(o, 'name') === n)) || null; },
      add(el: any, before: any = null) {
        if (!(el instanceof MemoraElement) || !/^(option|optgroup)$/.test(el.localName)) throw new TypeError("Failed to execute 'add' on 'HTMLSelectElement': The provided value is not of type '(HTMLOptGroupElement or HTMLOptionElement)'.");
        const at: any = before === null || before === undefined ? null : before instanceof MemoraElement ? before : optionsOf(this)[Number(before) | 0] ?? null;
        if (at && !this.contains(at)) throw new DOMException("Failed to execute 'add' on 'HTMLSelectElement': The node before which the new node is to be inserted is not a child of this node.", 'NotFoundError');
        if (el.contains(this)) throw new DOMException("Failed to execute 'add' on 'HTMLSelectElement': The new child element contains the parent.", 'HierarchyRequestError');
        if (at !== el) (at?.parentNode ?? this).insertBefore(el, at);
      },
      // Without an index: the element itself
      remove(i?: any) { const gone: any = arguments.length ? optionsOf(this)[Number(i) | 0] : this; if (gone?.parentNode) removeNode(gone.parentNode, gone); },
    }),
  },
  HTMLButtonElement: validation, HTMLOutputElement: {
    ...validation, value: accessor(function () { return this.textContent; }, function (v) { writeOutput(this, String(v)); }),
    defaultValue: accessor(function () { return outputDefault(this); }, function (v) { setOutputDefault(this, String(v)); }),
  },
  HTMLObjectElement: validation, HTMLFieldSetElement: validation,
  HTMLFormElement: { length: accessor(function () { return this.elements.length; }), ...methods({
    checkValidity() { return !invalidControls(this); },
    reportValidity() { const wrong = invalidControls(this); (wrong?.[0] as any)?.focus(); return !wrong; },
  }) },
};
