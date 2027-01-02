import { MemoraElement, MemoraNode, MemoraShadowRoot, REALM, bumpDomVersion, getAttr, hasAttr, isTag, make } from './node.js';
import { definitionOf, react, registryOf } from './custom-elements.js';
import { installInternalsAria } from './aria.js';
import { faceOf, providers, states as stateSets, type Face } from './faces.js';
import { formOf } from './form-owner.js';
import type { FormEntries } from './form-data.js';
import { isDisabledControl } from '../engine/activation.js';
import { isVisibleFrom } from './event-path.js';

// What a custom element can do that page code around it cannot: be a control of a form, have states for CSS and an ARIA
// role of its own (HTML Standard, "ElementInternals")

export const faceEntries = (el: MemoraElement): FormEntries => {
  const value = faceOf(el)?.value ?? null;
  if (value === null || Array.isArray(value)) return value ?? [];
  const name = getAttr(el, 'name');
  return name ? [[name, value]] : [];
};

// ---- Callbacks when the form or the state of a control changes
function refresh(el: MemoraElement): void {
  const face = faceOf(el);
  if (!face) return;
  const form = formOf(el);
  if (form !== face.form) { face.form = form; react(el, 'formAssociatedCallback', [form]); }
  const disabled = isDisabledControl(el);
  if (disabled !== face.disabled) { face.disabled = disabled; react(el, 'formDisabledCallback', [disabled]); }
}
const each = (root: MemoraNode, fn: (el: MemoraElement) => void): void => { for (const k of [...root._kids]) if (isTag(k)) { fn(k); each(k, fn); } };
// Those that name their form: it came, left or has another id
const refreshNamed = (at: MemoraNode) => each(at.getRootNode() as MemoraNode, el => { if (el._ce && hasAttr(el, 'form')) refresh(el); });
const named = (el: MemoraElement) => el.localName === 'form' && hasAttr(el, 'id');
providers.forms = {
  upgraded: refresh,
  inserted(el) { if (el._ce) refresh(el); else if (named(el)) refreshNamed(el); },
  removed(el, from) { if (el._ce) refresh(el); else if (named(el)) refreshNamed(from); },
  attribute(el, name) {
    if (name === 'form' || name === 'disabled') { if (el._ce) refresh(el); else if (name === 'disabled' && el.localName === 'fieldset') each(el, refresh); }
    else if (name === 'id' && el.localName === 'form') refreshNamed(el);
  },
};

// ---- ElementInternals
const attached = new WeakSet<MemoraElement>();
const targets = new WeakMap<MemoraInternals, MemoraElement>();
const targetOf = (self: MemoraInternals): MemoraElement => { const el = targets.get(self); if (!el) throw new TypeError('Illegal invocation'); return el; };
const refuse = (method: string, why: string, name = 'NotSupportedError') => new DOMException(`Failed to execute '${method}' on 'ElementInternals': ${why}`, name);
const faced = (self: MemoraInternals, what: string): Face => {
  const face = faceOf(targetOf(self));
  if (!face) throw refuse(what, 'The target element is not a form-associated custom element.');
  return face;
};
const FLAGS = ['valueMissing', 'typeMismatch', 'patternMismatch', 'tooLong', 'tooShort', 'rangeUnderflow', 'rangeOverflow', 'stepMismatch', 'badInput', 'customError'];

export class MemoraInternals {
  constructor(el: MemoraElement) { targets.set(this, el); }
  get [Symbol.toStringTag](): string { return 'ElementInternals'; }
  get shadowRoot(): MemoraShadowRoot | null { const root = targetOf(this)._shadow; return root?._forInternals ? root : null; }
  get states(): CustomStates { return statesOf(targetOf(this)); }
  get form(): MemoraElement | null { faced(this, 'form'); return formOf(targetOf(this)); }
  get willValidate(): boolean { faced(this, 'willValidate'); return providers.checks!.willValidate(targetOf(this)); }
  get validity(): any { faced(this, 'validity'); return providers.checks!.validity(targetOf(this)); }
  get validationMessage(): string { return faced(this, 'validationMessage').message; }
  get labels(): MemoraElement[] { faced(this, 'labels'); return (targetOf(this)[REALM] as any).live(targetOf(this), 'labels', () => providers.labelsOf!(targetOf(this)), false); }
  setFormValue(value: any, state?: any): void {
    if (!arguments.length) throw new TypeError("Failed to execute 'setFormValue' on 'ElementInternals': 1 argument required, but only 0 present.");
    const face = faced(this, 'setFormValue');
    face.value = value === null || value === undefined ? null : value instanceof File ? value
      : typeof value === 'object' && typeof value.entries === 'function' && Object.prototype.toString.call(value) === '[object FormData]' ? [...value.entries()] as FormEntries : String(value);
  }
  setValidity(flags?: any, message?: any, anchor?: any): void {
    const el = targetOf(this);
    const face = faced(this, 'setValidity');
    const next: Record<string, boolean> = {};
    for (const name of FLAGS) if (flags?.[name]) next[name] = true;
    const wrong = Object.keys(next).length > 0;
    const text = message === undefined ? '' : String(message).replace(/\r\n?/g, '\n');
    if (wrong && !text) throw new TypeError("Failed to execute 'setValidity' on 'ElementInternals': The second argument should not be empty if one or more flags in the first argument are true.");
    if (anchor !== undefined && !(MemoraNode.isNode(anchor ?? {}) && anchor.nodeType === 1)) throw new TypeError("Failed to execute 'setValidity' on 'ElementInternals': parameter 3 is not of type 'HTMLElement'.");
    if (anchor && (anchor === el ? false : !isVisibleFrom(el, anchor) || !holds(el, anchor))) throw refuse('setValidity', 'The Element argument should be a shadow-including descendant of the target element.', 'NotFoundError');
    face.flags = next;
    face.message = wrong ? text : '';
    face.anchor = anchor;
    bumpDomVersion();
  }
  checkValidity(): boolean { faced(this, 'checkValidity'); return providers.checks!.check(targetOf(this)); }
  reportValidity(): boolean { faced(this, 'reportValidity'); return providers.checks!.report(targetOf(this)); }
}
export function completeInternals(): void { installInternalsAria(MemoraInternals.prototype, targetOf); }
const holds = (el: MemoraElement, inner: any): boolean => { for (let n = inner; n; n = n.parentNode ?? n.host) if (n === el) return true; return false; };

export function attachInternals(el: MemoraElement): MemoraInternals {
  const failed = (why: string) => new DOMException(`Failed to execute 'attachInternals' on 'HTMLElement': ${why}`, 'NotSupportedError');
  if (el._is) throw failed('Unable to attach ElementInternals to a customized built-in element.');
  const def = definitionOf(el) ?? registryOf(el)?.definitionFor(el.localName, null);
  if (!def || def.name !== el.localName) throw failed('Unable to attach ElementInternals to non-custom elements.');
  if (def.noInternals) throw failed('ElementInternals is disabled by disabledFeature static field.');
  if (attached.has(el)) throw failed('ElementInternals for the specified element was already attached.');
  if (!definitionOf(el)) throw failed('The attachInternals() function cannot be called prior to the execution of the custom element constructor.');
  attached.add(el);
  return make(el, MemoraInternals, el);
}

// ---- internals.states and :state()
const states = new WeakMap<MemoraElement, CustomStates>();
const statesOf = (el: MemoraElement): CustomStates => { let own = states.get(el); if (!own) states.set(el, (own = make(el, CustomStates, el))); return own; };
export class CustomStates {
  readonly #set = new Set<string>();
  constructor(el: MemoraElement) { stateSets.set(el, this.#set); }
  get [Symbol.toStringTag](): string { return 'CustomStateSet'; }
  get size(): number { return this.#set.size; }
  has(name: string): boolean { return this.#set.has(String(name)); }
  add(name: string): this { this.#set.add(String(name)); bumpDomVersion(); return this; }
  delete(name: string): boolean { bumpDomVersion(); return this.#set.delete(String(name)); }
  clear(): void { this.#set.clear(); bumpDomVersion(); }
  forEach(fn: (value: string, key: string, set: CustomStates) => void, thisArg?: any): void { this.#set.forEach(v => fn.call(thisArg, v, v, this)); }
  keys() { return this.#set.keys(); }
  values() { return this.#set.values(); }
  entries() { return this.#set.entries(); }
  [Symbol.iterator]() { return this.#set.values(); }
}
