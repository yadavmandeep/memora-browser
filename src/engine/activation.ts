import { REALM, forgetChoice, getAttr, hasAttr, optionsOf, removeAttr, setAttr, type MemoraElement } from '../dom/node.js';
import { focusClicked, runInvoker, toggleDetails } from '../dom/html-members.js';
import { isFace } from '../dom/faces.js';
import { react } from '../dom/custom-elements.js';
import type { MemoraPage } from './page.js';

// What a click does besides telling the listeners ("activation behavior" in the HTML Standard): it follows links, checks
// boxes, submits and resets forms, opens <details>. The same for a click of the engine and one that page code makes
// with click() or dispatchEvent()

const typeOf = (el: MemoraElement) => (getAttr(el, 'type') || '').toLowerCase();
const BUTTON_TYPES = new Set(['submit', 'image', 'reset', 'button']);

function isActivatable(el: MemoraElement): boolean {
  switch (el.localName) {
    case 'a': case 'area': return hasAttr(el, 'href');
    // Every <input> ends the search: a click on one never is a click on the link around it
    case 'button': case 'input': case 'label': return true;
    case 'select': case 'textarea': return true;
    case 'summary': return el.parentNode?.localName === 'details' && el.parentNode.children.find(c => c.localName === 'summary') === el;
  }
  return false;
}

const hasOwnUse = (el: MemoraElement) => /^(details|embed|iframe)$/.test(el.localName) || (/^(audio|video)$/.test(el.localName) && hasAttr(el, 'controls')) || (el.localName === 'img' && hasAttr(el, 'usemap'));
const isControl = (el: MemoraElement) => /^(button|input|select|textarea)$/.test(el.localName) || isFace(el);
export function isDisabledControl(el: MemoraElement): boolean {
  if (!isControl(el)) return false;
  if (hasAttr(el, 'disabled')) return true;
  for (let child = el, p = el.parentNode; p && p.nodeType === 1; child = p, p = p.parentNode) {
    if (p.localName === 'fieldset' && hasAttr(p, 'disabled') && child !== p.children.find(c => c.localName === 'legend')) return true;
  }
  return false;
}

// Checks or unchecks a box; a radio button takes the mark from its group. Returns what undoes it
function check(page: MemoraPage, el: MemoraElement): () => void {
  const before = hasAttr(el, 'checked');
  if (typeOf(el) === 'checkbox') {
    const indeterminate = (el as any).indeterminate;
    // Not through the property: React replaces it on the element, and takes what is written there for its own change
    page.setChecked(el, !before);
    if (indeterminate) (el as any).indeterminate = false;
    return () => { page.setChecked(el, before); if (indeterminate) (el as any).indeterminate = true; };
  }
  const others = page.radioGroup(el).filter(o => o !== el && hasAttr(o, 'checked'));
  page.setChecked(el, true);
  return () => { page.setChecked(el, before); for (const o of others) page.setChecked(o, true); };
}

// Dispatches a click and does what belongs to it. False when a listener called preventDefault()
export function activate(page: MemoraPage, el: MemoraElement, event: any, dispatch: () => boolean): boolean {
  let target: MemoraElement | null = el;
  while (target && !(target.nodeType === 1 && isActivatable(target))) target = event.bubbles === false ? null : target.parentNode ?? (target as any).host ?? null;
  // Content with a use of its own inside a label: a click on it is not one on the label
  if (target?.localName === 'label') for (let p = el; p !== target; p = p.parentNode ?? (p as any).host) if (hasOwnUse(p)) { target = null; break; }
  if (target && isDisabledControl(target)) target = null;
  const box = target?.localName === 'input' && /^(checkbox|radio)$/.test(typeOf(target));
  const was = box && hasAttr(target!, 'checked');
  const undo = box ? check(page, target!) : null;
  if (!dispatch()) { undo?.(); return false; }
  if (!target) return true;
  if (box) {
    if (target.isConnected && hasAttr(target, 'checked') !== was) {
      target._emit({ type: 'input', target, bubbles: true, composed: true });
      target._emit({ type: 'change', target, bubbles: true });
    }
    return true;
  }
  switch (target.localName) {
    case 'a': case 'area': page.followLink(target, event); break;
    case 'summary': toggleDetails(target.parentNode!); break;
    case 'label': {
      const control = (target as any).control as MemoraElement | null;
      if (!control || control === el || control.contains(el)) break;
      if (event.isTrusted !== false) focusClicked(control);
      clickOn(page, control, event.isTrusted !== false);
      break;
    }
    case 'button': case 'input': {
      const type = typeOf(target);
      const does = target.localName === 'button' ? (type === 'reset' || type === 'button' ? type : type !== 'submit' && (hasAttr(target, 'command') || hasAttr(target, 'commandfor')) ? 'button' : 'submit') : BUTTON_TYPES.has(type) ? type : 'button';
      const form = page.formOwner(target);
      // Without a type it is no longer a submit button, and in a form it does nothing at all
      if (does === 'button' && (type === 'button' || !form)) runInvoker(target);
      if (does === 'button') break;
      if (!form) runInvoker(target);
      else if (form.isConnected) { if (does === 'reset') resetForm(form); else page.requestFormSubmit(form, target, true); }
    }
  }
  return true;
}

const clicking = new WeakSet<MemoraElement>();

// element.click(): a click without a mouse
export function clickOn(page: MemoraPage, el: MemoraElement, trusted: boolean, init: object = {}): boolean {
  if (isDisabledControl(el) || clicking.has(el)) return true;
  clicking.add(el);
  try {
    const event = { type: 'click', target: el, bubbles: true, cancelable: true, composed: true, detail: 0, ...init, isTrusted: trusted };
    return activate(page, el, event, () => el._emit(event));
  } finally { clicking.delete(el); }
}

// form.reset() and <button type=reset>
export function resetForm(form: MemoraElement): void {
  if (!form._emit({ type: 'reset', target: form, bubbles: true, cancelable: true })) return;
  for (const el of (form as any).elements as MemoraElement[]) resetControl(el);
}

// ---- What a control held before the user or page code changed it. Orbis keeps the current state in the same attributes

const initial = new WeakMap<MemoraElement, Map<string, string | null>>();
const TEXT = '#text';
// What a user or a script changed itself: writing the attribute no longer changes the state
const touched = new WeakMap<MemoraElement, Set<string>>();
export function keepInitial(el: MemoraElement, attr: string, own = true): void {
  if (own) { const set = touched.get(el); if (set) set.add(attr); else touched.set(el, new Set([attr])); }
  let kept = initial.get(el);
  if (!kept) initial.set(el, (kept = new Map()));
  if (!kept.has(attr)) kept.set(attr, getAttr(el, attr));
  if (el.localName === 'textarea' && !kept.has(TEXT)) kept.set(TEXT, el.textContent);
}
// The attribute as the page wrote it
export const initialOf = (el: MemoraElement, attr: string): string | null => {
  const kept = initial.get(el);
  return kept?.has(attr) ? kept.get(attr)! : getAttr(el, attr);
};
// The page writes the attribute itself. Whether that is all there is to do: a changed control keeps its current state
export function setInitial(el: MemoraElement, attr: string, value: string | null): boolean {
  const kept = initial.get(el);
  if (!kept?.has(attr)) return false;
  // Writing "checked" again where the HTML had it already changes nothing either
  if (touched.get(el)?.has(attr) || (attr !== 'value' && value !== null && kept.get(attr) !== null)) { kept.set(attr, value); return true; }
  kept.delete(attr);
  return false;
}

// A copy of a control holds the same, and goes back to the same
export function copyState(from: MemoraElement, to: MemoraElement): void {
  const kept = initial.get(from);
  if (kept) initial.set(to, new Map(kept));
  const own = touched.get(from);
  if (own) touched.set(to, new Set(own));
  if (from._files) to._files = [...from._files];
  if (hasAttr(from, 'data-memora-indeterminate')) setAttr(to, 'data-memora-indeterminate', '');
}
export const initialText = (el: MemoraElement): string => initial.get(el)?.get(TEXT) ?? el.textContent;
export function setInitialText(el: MemoraElement, text: string): boolean {
  const kept = initial.get(el);
  if (!kept?.has(TEXT)) return false;
  kept.set(TEXT, text);
  return true;
}
export const isDirty = (el: MemoraElement, attr: string): boolean => !!initial.get(el)?.has(attr);
export function undoState(el: MemoraElement, attr: string): void {
  const kept = initial.get(el);
  if (!kept?.has(attr)) return;
  const value = kept.get(attr)!;
  kept.delete(attr);
  touched.get(el)?.delete(attr);
  if (value === null) removeAttr(el, attr); else setAttr(el, attr, value);
}

// <output>: its text is the default until a script writes `value`
const outputs = new WeakMap<MemoraElement, string>();
export const outputDefault = (el: MemoraElement): string => outputs.get(el) ?? el.textContent;
export function writeOutput(el: MemoraElement, value: string): void { outputs.set(el, outputDefault(el)); el.textContent = value; }
export function setOutputDefault(el: MemoraElement, text: string): void { if (outputs.has(el)) outputs.set(el, text); else el.textContent = text; }
function resetOutput(el: MemoraElement): void { el.textContent = outputDefault(el); outputs.delete(el); }

function resetControl(el: MemoraElement): void {
  if (isFace(el)) { react(el, 'formResetCallback'); return; }
  if (el.isFileInput) { (el as any)._files = []; return; }
  if (el.localName === 'output') { resetOutput(el); return; }
  if (el.localName === 'select') { forgetChoice(el); for (const o of optionsOf(el)) resetControl(o); return; }
  const kept = initial.get(el);
  if (!kept) return;
  initial.delete(el);
  touched.delete(el);
  const text = kept.get(TEXT);
  for (const [attr, value] of kept) {
    if (attr === TEXT) continue;
    if (value === null) removeAttr(el, attr); else setAttr(el, attr, value);
  }
  if (typeof text === 'string' && el.textContent !== text) el.textContent = text;
}

// ---- Events of the engine, as the page's own classes. Built only for events somebody listens to

const CLASSES: Record<string, string> = {
  click: 'PointerEvent', auxclick: 'PointerEvent', dblclick: 'MouseEvent', contextmenu: 'MouseEvent', mousedown: 'MouseEvent', mouseup: 'MouseEvent',
  mousemove: 'MouseEvent', keydown: 'KeyboardEvent', keyup: 'KeyboardEvent', keypress: 'KeyboardEvent', focus: 'FocusEvent', blur: 'FocusEvent',
  focusin: 'FocusEvent', focusout: 'FocusEvent', toggle: 'ToggleEvent', beforetoggle: 'ToggleEvent', command: 'CommandEvent',
};
// Clicks whose default action the engine sees to
const own = new WeakSet<object>();
export const isEngineClick = (event: object): boolean => own.has(event);

export function pageEventOf(classes: any, plain: any): any {
  const name = CLASSES[plain.type] ?? (plain.type === 'input' && 'data' in plain ? 'InputEvent' : 'Event');
  const C = classes[name] ?? classes.Event;
  if (typeof C !== 'function') return plain;
  const event = new C(plain.type, { ...plain, view: undefined });
  event.isTrusted = plain.isTrusted !== false;
  event.target = plain.target;
  if (plain.type === 'click') own.add(event);
  return event;
}

// The page of an element that runs scripts
export const hasScripts = (el: MemoraElement): boolean => !!(el[REALM] as any)?.attached;
