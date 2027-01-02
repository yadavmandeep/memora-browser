import { MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, getAttr, isElement, isForeign, isText, shadowsSeen, type SlotHooks } from './node.js';
import { signalSlot } from './mutation-observer.js';
import { selectAll, selectOne } from './selector.js';

// The tree a person sees: a shadow host shows its shadow tree, and a <slot> in it shows the host's children assigned
// to that slot. The DOM itself keeps the two apart (selectors, textContent and innerHTML of the page do not cross over).

const shadowOf = (node: MemoraNode | null): MemoraShadowRoot | undefined => (node as MemoraElement | null)?._shadow;
const slotName = (node: MemoraNode) => (isElement(node) ? getAttr(node, 'slot') ?? '' : '');

const isSlot = (node: MemoraNode): node is MemoraElement => isElement(node) && node.localName === 'slot' && !isForeign(node);
const slottable = (node: MemoraNode) => node.nodeType === 1 || isText(node);
const isShadow = (node: MemoraNode): node is MemoraShadowRoot => node instanceof MemoraShadowRoot;

// Slots of a tree, in document order
function slotsIn(root: MemoraNode, out: MemoraElement[] = []): MemoraElement[] {
  for (const n of root._kids) if (n.nodeType === 1) { if (isSlot(n)) out.push(n); if (n._kids.length) slotsIn(n, out); }
  return out;
}
// The first slot of a name takes its nodes
function byName(slots: MemoraElement[]): Map<string, MemoraElement> {
  const out = new Map<string, MemoraElement>();
  for (const s of slots) { const name = getAttr(s, 'name') ?? ''; if (!out.has(name)) out.set(name, s); }
  return out;
}
const slotsOf = (root: MemoraShadowRoot): Map<string, MemoraElement> => (root._slots ??= byName(slotsIn(root)));

// slotAssignment "manual": what slot.assign() was given, and the slot a node was given to
const given = new WeakMap<MemoraElement, MemoraNode[]>();
const givenTo = new WeakMap<MemoraNode, MemoraElement>();

function slotFor(node: MemoraNode, root: MemoraShadowRoot): MemoraElement | null {
  if (!slottable(node)) return null;
  if (root.slotAssignment === 'named') return slotsOf(root).get(slotName(node)) ?? null;
  const slot = givenTo.get(node);
  return slot && treeRoot(slot) === root ? slot : null;
}
const nodesOf = (slot: MemoraElement, root: MemoraNode): MemoraNode[] => {
  if (!isShadow(root)) return [];
  if (root.slotAssignment === 'manual') return (given.get(slot) ?? []).filter(n => n.parentNode === root.host);
  const name = getAttr(slot, 'name') ?? '';
  return slotsOf(root).get(name) === slot ? root.host._kids.filter(n => slottable(n) && slotName(n) === name) : [];
};

// The slot showing a child of a shadow host; null when nothing shows it. Undefined: the parent is no shadow host
export function assignedSlot(node: MemoraNode): MemoraElement | null | undefined {
  const shadow = shadowOf(node.parentNode);
  return shadow && slotFor(node, shadow);
}

export function assignedNodes(slot: MemoraElement): MemoraNode[] { return isSlot(slot) ? nodesOf(slot, treeRoot(slot)) : []; }

// With what the slots among them show themselves, and a slot's own content where it is given nothing
export function flattenedNodes(slot: MemoraElement): MemoraNode[] {
  if (!isSlot(slot) || !isShadow(treeRoot(slot))) return [];
  const nodes = assignedNodes(slot);
  return (nodes.length ? nodes : slot._kids.filter(slottable)).flatMap(n => (isSlot(n) && isShadow(treeRoot(n)) ? flattenedNodes(n) : [n]));
}

export function assignTo(slot: MemoraElement, nodes: MemoraNode[]): void {
  const next = [...new Set(nodes)];
  const touched = new Set([slot, ...next.map(n => givenTo.get(n)).filter(s => !!s)]);
  // The slot itself is told of nodes too that are no children of the host (yet)
  const nodesNow = (s: MemoraElement) => (s === slot ? given.get(s) ?? [] : assignedNodes(s));
  const before = [...touched].map(s => [s, nodesNow(s)] as const);
  for (const n of given.get(slot) ?? []) givenTo.delete(n);
  for (const n of next) {
    const other = givenTo.get(n);
    if (other) given.set(other, given.get(other)!.filter(o => o !== n));
    givenTo.set(n, slot);
  }
  given.set(slot, next);
  const changed = before.filter(([s, had]) => { const now = nodesNow(s); return now.length !== had.length || now.some((n, i) => n !== had[i]); }).map(([s]) => s);
  if (changed.length > 1) { const order = slotsIn(treeRoot(slot)); changed.sort((a, b) => order.indexOf(a) - order.indexOf(b)); }
  changed.forEach(signalSlot);
}

// ---- "slotchange": which slots a change of the tree gives other nodes
const holdsSlot = (node: MemoraNode): boolean => isSlot(node) || (node._kids.length > 0 && slotsIn(node).length > 0);
// The slots of a tree are others now. `gone`, `come`: slots that left it or arrived
function regroup(root: MemoraShadowRoot, before: Map<string, MemoraElement>, gone: MemoraElement[], come: MemoraElement[]): void {
  const now = slotsIn(root);
  if (root.slotAssignment === 'manual') {
    for (const s of come) if (nodesOf(s, root).length) signalSlot(s);
    for (const s of gone) if ((given.get(s) ?? []).some(n => n.parentNode === root.host)) signalSlot(s);
    return;
  }
  root._slots = byName(now);
  const used = new Set(root.host._kids.filter(slottable).map(slotName));
  const changed = new Set<MemoraElement>();
  for (const name of used) {
    const [a, b] = [before.get(name), root._slots.get(name)];
    if (a !== b) { if (a) changed.add(a); if (b) changed.add(b); }
  }
  if (changed.size) for (const s of [...now, ...gone]) if (changed.has(s)) signalSlot(s);
}
export const slotHooks: SlotHooks = {
  inserted(parent, child) {
    const host = shadowOf(parent);
    if (host) { const slot = slotFor(child, host); if (slot) signalSlot(slot); }
    const content = isSlot(parent);
    if (!content && !holdsSlot(child)) return;
    const root = treeRoot(parent);
    if (!isShadow(root)) return;
    if (content && !nodesOf(parent, root).length) signalSlot(parent);
    if (!holdsSlot(child)) return;
    const come = isSlot(child) ? [child, ...slotsIn(child)] : slotsIn(child);
    regroup(root, root._slots ?? byName(slotsIn(root).filter(s => !come.includes(s))), [], come);
  },
  removed(parent, child) {
    const host = shadowOf(parent);
    if (host && slottable(child)) {
      const slot = host.slotAssignment === 'named' ? slotFor(child, host) : givenTo.get(child);
      if (slot && treeRoot(slot) === host) signalSlot(slot);
    }
    const content = isSlot(parent);
    if (!content && !holdsSlot(child)) return;
    const root = treeRoot(parent);
    if (!isShadow(root)) return;
    if (content && !nodesOf(parent, root).length) signalSlot(parent);
    if (!holdsSlot(child)) return;
    const gone = isSlot(child) ? [child, ...slotsIn(child)] : slotsIn(child);
    // Unknown: nothing asked for the slots since they last changed
    regroup(root, root._slots ?? byName([...slotsIn(root), ...gone]), gone, []);
  },
  renamed(el, attr, old, value) {
    if ((old ?? '') === (value ?? '')) return;
    if (attr === 'slot') {
      const host = shadowOf(el.parentNode);
      if (!host || host.slotAssignment !== 'named') return;
      for (const name of [old, value]) { const slot = slotsOf(host).get(name ?? ''); if (slot) signalSlot(slot); }
    } else if (isSlot(el)) {
      const root = treeRoot(el);
      if (!isShadow(root) || root.slotAssignment !== 'named') return;
      const slots = slotsIn(root);
      const before = new Map<string, MemoraElement>();
      for (const s of slots) { const name = (s === el ? old : getAttr(s, 'name')) ?? ''; if (!before.has(name)) before.set(name, s); }
      regroup(root, before, [], []);
    }
  },
};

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
  if (!shadowsSeen()) return out;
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
      const found = scopes.flatMap(s => selectAll(parts[i], s));
      if (i === parts.length - 1) return found;
      scopes = found.flatMap(e => (e._shadow ? [e._shadow] : []));
    }
    return [];
  }
  const found = first ? [selectOne(selector, doc)].filter(e => e !== null) : selectAll(selector, doc);
  if (first && found.length) return found;
  for (const root of shadowRoots(doc)) {
    found.push(...selectAll(selector, root));
    if (first && found.length) return found;
  }
  return found;
}
export const deepQuery = (selector: string, doc: MemoraDocument | MemoraElement): MemoraElement | null => deepQueryAll(selector, doc, true)[0] ?? null;
