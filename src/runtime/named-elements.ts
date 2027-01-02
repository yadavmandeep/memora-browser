import { domVersion, getAttr, type MemoraDocument, type MemoraElement, type MemoraNode } from '../dom/node.js';

// Elements as variables of the page: <div id="menu"> is window.menu, unless the page or the browser has something by that
// name. The names sit on an object at the end of the window's prototype chain, one getter each: a Proxy there would make
// every unknown variable look defined

// Elements that are found by their name attribute too
const BY_NAME = new Set(['embed', 'form', 'img', 'object']);
const isFrame = (el: MemoraElement) => el.localName === 'iframe' || el.localName === 'frame';

// document.search is <form name="search">
export const DOCUMENT_NAMES: Record<string, true> = { embed: true, form: true, iframe: true, img: true, object: true };
// An <object> by its id too, an <img> only when it has a name
export function documentNamesOf(el: MemoraElement): string[] {
  const name = getAttr(el, 'name');
  const id = el.localName === 'object' || (el.localName === 'img' && name) ? getAttr(el, 'id') : null;
  return [name, id].filter((n): n is string => !!n);
}
// form.email is the control of that name
export const isFormControl = (el: MemoraElement): boolean => /^(button|fieldset|input|object|output|select|textarea)$/.test(el.localName);

// The names an element answers to
export function namesOf(el: MemoraElement): string[] {
  const id = getAttr(el, 'id');
  const name = BY_NAME.has(el.localName) || isFrame(el) ? getAttr(el, 'name') : null;
  return [id, name].filter((n): n is string => !!n);
}

export interface NamedElementsHost {
  document: MemoraDocument;
  // In the page's context: puts an object below what the window inherits from
  extend(names: object): void;
  windowOf(frame: MemoraElement): unknown;
  collection(elements: MemoraElement[]): unknown;
}

// Returns the function that announces a name
export function namedElements(host: NamedElementsHost): (name: string) => void {
  const names = {};
  host.extend(names);
  let version = -1;
  const found = new Map<string, MemoraElement[]>();

  const find = (name: string): MemoraElement[] => {
    if (version !== domVersion()) { found.clear(); version = domVersion(); }
    let hits = found.get(name);
    if (hits) return hits;
    hits = [];
    const stack: MemoraNode[] = [host.document];
    while (stack.length) {
      const node = stack.pop()!;
      if (node.nodeType === 1 && (node as MemoraElement)._attrs && namesOf(node as MemoraElement).includes(name)) hits.push(node as MemoraElement);
      for (let i = node._kids.length - 1; i >= 0; i--) stack.push(node._kids[i]);
    }
    found.set(name, hits);
    return hits;
  };

  return name => {
    if (name in Object.prototype) return;
    Object.defineProperty(names, name, {
      configurable: true, enumerable: false,
      get() {
        const hits = find(name);
        const frame = hits.find(el => isFrame(el) && getAttr(el, 'name') === name);
        if (frame) return host.windowOf(frame);
        return hits.length > 1 ? host.collection(hits) : hits[0];
      },
      // Assigned to: an ordinary variable from now on
      set(this: any, value) { Object.defineProperty(this, name, { value, writable: true, configurable: true, enumerable: true }); },
    });
  };
}
