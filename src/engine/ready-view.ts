import { MemoraDocument, MemoraElement, MemoraNode, getAttr, isElement, isText } from '../dom/node.js';

const NOT_SHOWN = new Set(['script', 'style', 'template', 'noscript', 'link', 'meta']);
const CONTROLS = new Set(['a', 'button', 'input', 'select', 'textarea']);
const STATE = ['class', 'hidden', 'disabled', 'href'];

// A fingerprint of what the page shows (text, controls, classes that may hide them), to notice when it stops changing.
// null while there is nothing to read or act on, or an element says it is loading (aria-busy)
export function describeView(doc: MemoraDocument): string | null {
  let hash = 0;
  let text = 0;
  let controls = 0;
  const add = (s: string) => { for (let i = 0; i < s.length; i++) hash = (Math.imul(hash, 31) + s.charCodeAt(i)) | 0; };
  const stack: MemoraNode[] = doc.body ? [doc.body] : [];
  while (stack.length) {
    const node = stack.pop()!;
    if (isText(node)) {
      const shown = node.data.trim();
      text += shown.length;
      add(shown);
    } else if (isElement(node)) {
      const el = node as MemoraElement;
      if (NOT_SHOWN.has(el.localName)) continue;
      if (getAttr(el, 'aria-busy') === 'true') return null;
      if (CONTROLS.has(el.localName)) controls++;
      add(el.localName);
      if (el._attrs) for (const name of STATE) { const v = getAttr(el, name); if (v !== null) add(v); }
      if (el._shadow) stack.push(...el._shadow._kids);
      for (let i = el._kids.length - 1; i >= 0; i--) stack.push(el._kids[i]);
    }
  }
  return text || controls ? `${hash}:${text}:${controls}` : null;
}
