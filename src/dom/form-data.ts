import { MemoraDocument, MemoraElement, chosenOptions, getAttr, hasAttr } from './node.js';
import { formOf } from './form-owner.js';
import { directionOf } from './fast-selector.js';
import { inputType } from './form-controls.js';
import { faceEntries } from './element-internals.js';
import { isFace } from './faces.js';
import { elementsWhere } from './document-api.js';
import { isDisabledControl } from '../engine/activation.js';

export type FormEntries = Array<[string, string | File]>;

// Forms whose entries are being collected: a listener of "formdata" cannot ask for them again
const collecting = new WeakSet<MemoraElement>();
export const isCollecting = (form: MemoraElement): boolean => collecting.has(form);

// Lets the page's "formdata" listeners change the entries; set by the layer that has the classes of the page
let formdata: (form: MemoraElement, entries: FormEntries) => FormEntries = (_form, entries) => entries;
export function setFormDataEvent(fn: typeof formdata): void { formdata = fn; }

const WITH_DIRECTION = /^(hidden|text|search|tel|url|email|password|submit|reset|button)$/;
const isOff = (option: MemoraElement) => hasAttr(option, 'disabled') || (option.parentNode?.localName === 'optgroup' && hasAttr(option.parentNode, 'disabled'));
const inDatalist = (el: MemoraElement) => { for (let p: any = el.parentNode; p; p = p.parentNode) if (p.localName === 'datalist') return true; return false; };

// The entry list of the HTML Standard ("Constructing the entry list"). File inputs yield File entries
export function collectFormData(form: MemoraElement, doc: MemoraDocument, submitter?: MemoraElement, encoding = 'UTF-8'): FormEntries {
  const entries: FormEntries = [];
  for (const el of elementsWhere(form.getRootNode(), e => /^(input|select|textarea|button)$/.test(e.localName) || isFace(e))) {
    if (formOf(el) !== form || isDisabledControl(el) || inDatalist(el)) continue;
    if (isFace(el)) { entries.push(...faceEntries(el)); continue; }
    const name = getAttr(el, 'name');
    const type = el.localName === 'input' ? inputType(el) : el.localName === 'button' ? (getAttr(el, 'type') || 'submit').toLowerCase() : '';
    const button = el.localName === 'button' || /^(submit|image|reset|button)$/.test(type);
    if (button && (el !== submitter || type === 'reset' || type === 'button')) continue;
    if (type === 'image') {
      // Where it was clicked; without a layout that is its corner
      entries.push([name ? `${name}.x` : 'x', '0'], [name ? `${name}.y` : 'y', '0']);
      continue;
    }
    if (!name) continue;
    if (el.localName === 'select') {
      for (const o of chosenOptions(el)) if (!isOff(o)) entries.push([name, o.value]);
      continue;
    }
    if (type === 'checkbox' || type === 'radio') {
      if (hasAttr(el, 'checked')) entries.push([name, getAttr(el, 'value') ?? 'on']);
      continue;
    }
    if (type === 'file') {
      const files = el.files || [];
      // No selection: browsers still send an empty part (filename="", application/octet-stream)
      if (!files.length) entries.push([name, new File([], '', { type: 'application/octet-stream' })]);
      for (const f of files) entries.push([name, f]);
      continue;
    }
    if (button) entries.push([name, getAttr(el, 'value') || '']);
    else if (type === 'hidden' && name.toLowerCase() === '_charset_') entries.push([name, encoding]);
    else entries.push([name, el.value]);
    const direction = getAttr(el, 'dirname');
    if (direction && (el.localName === 'textarea' || WITH_DIRECTION.test(type))) entries.push([direction, directionOf(el)]);
  }
  if (collecting.has(form)) return entries;
  collecting.add(form);
  try { return formdata(form, entries); } finally { collecting.delete(form); }
}
