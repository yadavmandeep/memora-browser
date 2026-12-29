import { MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, getAttr, isElement, isText } from './node.js';

// The tree a person sees: a shadow host shows its shadow tree, and a <slot> in it shows the host's children assigned
// to that slot. The DOM itself keeps the two apart (selectors, textContent and innerHTML of the page do not cross over).

const shadowOf = (node: MemoraNode | null): MemoraShadowRoot | undefined => (node as MemoraElement | null)?._shadow;
const slotName = (node: MemoraNode) => (isElement(node) ? getAttr(node, 'slot') ?? '' : '');

function findSlot(root: MemoraNode, name: string): MemoraElement | null {
  for (const n of root._kids) {
    if (!isElement(n)) continue;
    if (n.localName === 'slot' && (getAttr(n, 'name') ?? '') === name) return n;
    const inner = findSlot(n, name);
    if (inner) return inner;
  }
  return null;
}

// The slot showing a child of a shadow host; null when nothing shows it. Undefined: the parent is no shadow host
export function assignedSlot(node: MemoraNode): MemoraElement | null | undefined {
  const shadow = shadowOf(node.parentNode);
  return shadow && (isElement(node) || isText(node) ? findSlot(shadow, slotName(node)) : null);
}

export function assignedNodes(slot: MemoraElement): MemoraNode[] {
  if (slot.localName !== 'slot') return [];
  let root: MemoraNode = slot;
  while (root.parentNode) root = root.parentNode;
  if (!(root instanceof MemoraShadowRoot)) return [];
  const name = getAttr(slot, 'name') ?? '';
  // The first slot of a name takes its nodes
  if (findSlot(root, name) !== slot) return [];
  return root.host._kids.filter(n => (isElement(n) || isText(n)) && slotName(n) === name);
}

export function flatKids(node: MemoraNode): MemoraNode[] {
  const shadow = shadowOf(node);
  if (shadow) return shadow._kids;
  if ((node as MemoraElement).localName === 'slot') {
    const nodes = assignedNodes(node as MemoraElement);
    if (nodes.length) return nodes;
  }
  return node._kids;
}

// Undefined for a child of a shadow host that no slot shows
export function flatParent(node: MemoraNode): MemoraElement | null | undefined {
  const slot = assignedSlot(node);
  if (slot !== undefined) return slot ?? undefined;
  const parent = node.parentNode;
  return parent instanceof MemoraShadowRoot ? parent.host : parent;
}

const NO_TEXT = new Set(['script', 'style', 'template']);
export function flatText(node: MemoraNode): string {
  if (isText(node)) return node.data;
  if (!isElement(node)) return '';
  let text = '';
  for (const kid of flatKids(node)) if (!NO_TEXT.has((kid as MemoraElement).localName)) text += flatText(kid);
  return text;
}

// Root of the tree a node is in: its document, or the shadow root around it
export function treeRoot(node: MemoraNode): MemoraNode {
  let n = node;
  while (n.parentNode) n = n.parentNode;
  return n;
}

// Shadow roots below a node, in document order, nested ones included
export function shadowRoots(root: MemoraNode, out: MemoraShadowRoot[] = []): MemoraShadowRoot[] {
  for (const n of root._kids) {
    if (!isElement(n)) continue;
    if (n._shadow) { out.push(n._shadow); shadowRoots(n._shadow, out); }
    shadowRoots(n, out);
  }
  return out;
}

// "my-app >>> .card >>> button": each part is looked up in the shadow root of the previous part's match. Without `>>>`
// the selector is tried in the document first, then in its shadow roots
export const PIERCE = ' >>> ';
export function deepQueryAll(selector: string, doc: MemoraDocument | MemoraElement, first = false): MemoraElement[] {
  if (selector.includes('>>>')) {
    let scopes: MemoraElement[] = [doc];
    const parts = selector.split('>>>').map(p => p.trim());
    for (let i = 0; i < parts.length; i++) {
      const found = scopes.flatMap(s => s.querySelectorAll(parts[i]));
      if (i === parts.length - 1) return found;
      scopes = found.flatMap(e => (e._shadow ? [e._shadow] : []));
    }
    return [];
  }
  const found = first ? [doc.querySelector(selector)].filter(e => e !== null) : doc.querySelectorAll(selector);
  if (first && found.length) return found;
  for (const root of shadowRoots(doc)) {
    found.push(...root.querySelectorAll(selector));
    if (first && found.length) return found;
  }
  return found;
}
export const deepQuery = (selector: string, doc: MemoraDocument | MemoraElement): MemoraElement | null => deepQueryAll(selector, doc, true)[0] ?? null;
