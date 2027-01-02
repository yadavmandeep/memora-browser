import { MemoraNode, MemoraShadowRoot, type MemoraElement } from './node.js';
import { assignedSlot } from './flat-tree.js';

// The way of an event through the tree (DOM Standard, "Dispatching events"): each step with the target and the related
// target as seen from there. Of a shadow tree the outside sees its host only

export interface PathStep {
  node: MemoraElement;
  target: any;
  related: any;
  // For composedPath(): the shadow root of a closed tree, and a slot inside of one
  closedRoot: boolean;
  closedSlot: boolean;
}

// Events a person causes cross shadow roots; the engine's own event objects do not say so
const COMPOSED = /^(click|dblclick|auxclick|contextmenu|input|beforeinput|wheel|focus|blur|focusin|focusout|key(down|up|press)|(mouse|pointer|touch|drag|composition).*|drop)$/;

const rootOf = (node: MemoraNode): MemoraNode => { let n = node; while (n.parentNode) n = n.parentNode; return n; };
const isShadow = (node: MemoraNode): node is MemoraShadowRoot => node.nodeType === 11 && (node as MemoraShadowRoot).host !== undefined;
function reaches(root: MemoraNode, node: MemoraNode): boolean {
  for (let r = rootOf(node); ; r = rootOf(r.host)) { if (r === root) return true; if (!isShadow(r)) return false; }
}

// `node` as seen from `from`: itself, or the host of the shadow tree that hides it
export function retarget(node: any, from: MemoraNode): any {
  if (!node || !MemoraNode.isNode(node)) return node ?? null;
  for (let n: MemoraNode = node as MemoraNode; ;) {
    const root = rootOf(n);
    if (!isShadow(root) || reaches(root, from)) return n;
    n = root.host;
  }
}

// Null: target and related target are the same seen from here, so nobody is told
export function eventPath(start: MemoraElement, event: any): PathStep[] | null {
  const from = event.relatedTarget;
  let target: any = event.target ?? start;
  let related = from ? retarget(from, start) : null;
  if (related === start && start !== from) return null;
  const path: PathStep[] = [];
  let closedSlot = false;
  for (let n: MemoraElement | null = start; n;) {
    const shadow: MemoraShadowRoot | null = isShadow(n) ? n : null;
    path.push({ node: n, target, related, closedRoot: shadow?.mode === 'closed', closedSlot });
    closedSlot = false;
    let next: MemoraElement | null;
    let inside = false;
    if (shadow) {
      inside = rootOf(target) === shadow;
      if (rootOf(start) === shadow && !(event.composed ?? COMPOSED.test(event.type))) break;
      next = shadow.host;
      if (inside) target = next;
    } else {
      const slot: MemoraElement | null | undefined = n.parentNode?._shadow && assignedSlot(n);
      next = slot || n.parentNode;
      if (slot) { const root = rootOf(slot); closedSlot = isShadow(root) && root.mode === 'closed'; }
    }
    if (!next) break;
    if (from) {
      related = retarget(from, next);
      // Moving within a component is not an event outside of it
      if (inside && next === related) break;
    }
    n = next;
  }
  return path;
}

// composedPath() for a listener on `current`: without the insides of closed trees it is not in
export function pathFor(path: PathStep[], current: any): MemoraElement[] {
  const at = path.findIndex(p => p.node === current);
  // The window: outside of every shadow tree
  let level = 0;
  const from = at < 0 ? path.length - 1 : at;
  if (at >= 0) for (let i = path.length - 1; i > at; i--) { if (path[i].closedRoot) level++; if (path[i].closedSlot) level--; }
  if (at >= 0 && path[at].closedRoot) level++;
  const out: MemoraElement[] = [];
  let hidden = level, limit = level;
  for (let i = from - (at < 0 ? 0 : 1); i >= 0; i--) {
    if (path[i].closedRoot) hidden++;
    if (hidden <= limit) out.unshift(path[i].node);
    if (path[i].closedSlot) { hidden--; if (hidden < limit) limit = hidden; }
  }
  if (at < 0) return out;
  out.push(path[at].node);
  hidden = limit = level;
  for (let i = at + 1; i < path.length; i++) {
    if (path[i].closedSlot) hidden++;
    if (hidden <= limit) out.push(path[i].node);
    if (path[i].closedRoot) { hidden--; if (hidden < limit) limit = hidden; }
  }
  return out;
}

// Whether code in the tree of `from` can get at a node: it is not hidden in a shadow tree
export const isVisibleFrom = (node: MemoraNode, from: MemoraNode): boolean => reaches(rootOf(node), from);
