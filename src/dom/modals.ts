import { hasAttr, type MemoraDocument, type MemoraElement } from './node.js';

// The modal dialogs of each document, the topmost one last
export const modals = new WeakMap<MemoraDocument, MemoraElement[]>();

// The modal dialog that keeps the rest of the page out of reach
export function topModal(doc: MemoraDocument | null): MemoraElement | undefined {
  return doc ? modals.get(doc)?.filter(d => d.isConnected && hasAttr(d, 'open')).at(-1) : undefined;
}
export const isModal = (el: MemoraElement): boolean => el.isConnected && !!el.ownerDocument && !!modals.get(el.ownerDocument)?.includes(el) && hasAttr(el, 'open');
