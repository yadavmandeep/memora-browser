import { MemoraDocument, MemoraElement } from './node.js';

// Successful controls per the HTML form submission algorithm (file inputs yield File entries)
export function collectFormData(form: MemoraElement, doc: MemoraDocument, submitter?: MemoraElement): Array<[string, string | File]> {
  const entries: Array<[string, string | File]> = [];
  const formId = form.getAttribute('id');
  const controls = form.querySelectorAll('input, select, textarea, button');
  if (formId) {
    for (const el of doc.querySelectorAll(`[form="${formId.replace(/"/g, '\\"')}"]`)) {
      if (!controls.includes(el)) controls.push(el);
    }
  }

  for (const el of controls) {
    const name = el.getAttribute('name');
    if (!name || el.hasAttribute('disabled')) continue;
    const type = (el.getAttribute('type') || '').toLowerCase();

    if (el.localName === 'button' || (el.localName === 'input' && ['submit', 'image', 'reset', 'button'].includes(type))) {
      if (el === submitter && type !== 'reset' && type !== 'button') entries.push([name, el.getAttribute('value') || '']);
      continue;
    }
    if (el.localName === 'input') {
      if (type === 'file') {
        const files = el.files || [];
        // No selection: browsers still send an empty part (filename="", application/octet-stream)
        if (!files.length) entries.push([name, new File([], '', { type: 'application/octet-stream' })]);
        for (const f of files) entries.push([name, f]);
        continue;
      }
      if (type === 'checkbox' || type === 'radio') {
        if (el.hasAttribute('checked')) entries.push([name, el.getAttribute('value') ?? 'on']);
        continue;
      }
      entries.push([name, el.value]);
    } else if (el.localName === 'select') {
      const options = el.querySelectorAll('option');
      const selected = options.filter(o => o.hasAttribute('selected'));
      const picked = selected.length ? selected : (el.hasAttribute('multiple') ? [] : options.slice(0, 1));
      for (const o of picked) entries.push([name, o.getAttribute('value') ?? o.textContent.trim()]);
    } else if (el.localName === 'textarea') {
      entries.push([name, el.hasAttribute('value') ? el.value : el.textContent]);
    }
  }
  return entries;
}
