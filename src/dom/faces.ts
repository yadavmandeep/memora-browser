import type { MemoraElement, MemoraNode } from './node.js';
import { isCustomName } from './names.js';

// What selectors and forms ask about custom elements. Imports nothing at run time that needs the DOM classes, so that
// every module may ask

const settled = (el: MemoraElement) => { const c = el._ce; return c !== undefined && (c.state === 'custom' || c.state === 'precustomized') ? c.def : undefined; };
export const isDefined = (el: MemoraElement, html: boolean): boolean => (html && (isCustomName(el.localName) || el._is !== undefined) ? el._ce?.state === 'custom' : true);

// A form-associated element as its form sees it
export interface Face { flags: Record<string, boolean>; message: string; anchor?: MemoraElement; value: string | File | Array<[string, string | File]> | null; form: MemoraElement | null; disabled: boolean }
const faces = new WeakMap<MemoraElement, Face>();
export const isFace = (el: MemoraElement): boolean => { const def = settled(el); return !!def?.formAssociated && def.name === el.localName; };
export function faceOf(el: MemoraElement): Face | undefined {
  if (!isFace(el)) return undefined;
  let face = faces.get(el);
  if (!face) faces.set(el, (face = { flags: {}, message: '', value: null, form: null, disabled: false }));
  return face;
}

// internals.states
export const states = new WeakMap<MemoraElement, Set<string>>();

// Filled in by the modules that know how (element-internals.ts, form-controls.ts, cdp/dom-compat.ts)
export const providers: {
  forms?: { upgraded(el: MemoraElement): void; inserted(el: MemoraElement): void; removed(el: MemoraElement, from: MemoraNode): void; attribute(el: MemoraElement, name: string): void };
  checks?: { willValidate(el: MemoraElement): boolean; validity(el: MemoraElement): any; check(el: MemoraElement): boolean; report(el: MemoraElement): boolean };
  labelsOf?: (el: MemoraElement) => MemoraElement[];
} = {};
