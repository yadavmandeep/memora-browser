import { MemoraElement, getAttr, hasAttr, type MemoraNode } from './node.js';

// Which form a control belongs to: the one its form attribute names, the one the parser had open (markup such as
// <table><form><tr>, where the form element itself ends up empty), or the one around it
const parsed = new WeakMap<MemoraElement, { form: MemoraElement; parent: MemoraNode | null; at: MemoraNode | null }>();
export function setParsedForm(el: MemoraElement, form: MemoraElement): void { parsed.set(el, { form, parent: el.parentNode, at: form.parentNode }); }

const around = (el: MemoraNode, name: string): MemoraElement | null => {
  for (let p: any = el.parentNode; p; p = p.parentNode) if (p.localName === name) return p;
  return null;
};
export const byId = (root: MemoraNode, id: string): MemoraElement | null => (root as MemoraElement).querySelector(`[id="${id.replace(/["\\]/g, '\\$&')}"]`);

export function formOf(el: MemoraElement): MemoraElement | null {
  if (el.localName === 'option') { const select = around(el, 'select'); return select && formOf(select); }
  if (el.localName === 'legend') return el.parentNode?.localName === 'fieldset' ? formOf(el.parentNode as MemoraElement) : null;
  const id = getAttr(el, 'form');
  if (id !== null && el.isConnected) {
    const named = id ? byId(el.getRootNode() as MemoraNode, id) : null;
    return named?.localName === 'form' ? named : null;
  }
  const own = parsed.get(el);
  if (own) {
    if (own.parent === el.parentNode && own.at === own.form.parentNode && own.form.getRootNode() === el.getRootNode()) return own.form;
    parsed.delete(el);
  }
  return around(el, 'form');
}

const isRadio = (el: MemoraElement) => el.localName === 'input' && (getAttr(el, 'type') ?? '').toLowerCase() === 'radio';
// The radio buttons of which only one can be checked
export function radioGroupOf(el: MemoraElement): MemoraElement[] {
  const name = getAttr(el, 'name');
  if (!name) return [el];
  const form = formOf(el);
  const root = el.getRootNode() as MemoraElement;
  const all = root.querySelectorAll('input');
  return (root.localName === 'input' ? [root, ...all] : all).filter(o => o === el || (getAttr(o, 'name') === name && isRadio(o) && formOf(o) === form));
}

// After parsing: of several radio buttons the markup checks in one group, the last one is
export function settleRadios(checked: MemoraElement[], drop: (el: MemoraElement) => void): void {
  const last = new Map<MemoraElement | null, Map<string, MemoraElement>>();
  for (const el of checked) {
    const name = getAttr(el, 'name');
    if (!name || !hasAttr(el, 'checked')) continue;
    const form = formOf(el);
    let group = last.get(form);
    if (!group) last.set(form, (group = new Map()));
    const before = group.get(name);
    if (before) drop(before);
    group.set(name, el);
  }
}
