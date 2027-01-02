import { MemoraShadowRoot, getAttr, isElement, isForeign, type MemoraElement, type MemoraNode } from '../dom/node.js';
import { assignedNodes, assignedSlot } from '../dom/flat-tree.js';

// The order the Tab key goes in: positive tabindex ascending, then tree order. The inside of a shadow tree and what is
// assigned to a <slot> are ordered on their own, at the place of the host or the slot

const tabindex = (el: MemoraElement): number | null => { const m = /^\s*([+-]?\d+)/.exec(getAttr(el, 'tabindex') ?? ''); return m ? Number(m[1]) : null; };
const isSlot = (el: MemoraElement) => el.localName === 'slot' && !isForeign(el) && el.getRootNode() instanceof MemoraShadowRoot;

function scope(roots: MemoraNode[], can: (el: MemoraElement) => boolean, out: MemoraElement[]): void {
  const owned: Array<{ el: MemoraElement; at: number }> = [];
  const visit = (el: MemoraElement): void => {
    const own = tabindex(el);
    if (el._shadow || isSlot(el)) { if (own === null || own >= 0) owned.push({ el, at: own ?? 0 }); } else if ((own ?? 0) >= 0 && can(el)) owned.push({ el, at: own ?? 0 });
    if (isSlot(el)) return;
    // Children of a shadow host are where their slots are
    if (!el._shadow) for (const kid of el._kids) if (isElement(kid)) visit(kid);
  };
  for (const root of roots) if (isElement(root)) visit(root);
  const ordered = [...owned.filter(o => o.at > 0).sort((a, b) => a.at - b.at), ...owned.filter(o => o.at === 0)];
  for (const { el } of ordered) {
    if (isSlot(el)) { const given = assignedNodes(el); scope(given.length ? given : el._kids, can, out); continue; }
    if (el._shadow) { if (!el._shadow.delegatesFocus && can(el)) out.push(el); scope(el._shadow._kids, can, out); } else out.push(el);
  }
}

export function tabOrder(root: MemoraNode, can: (el: MemoraElement) => boolean): MemoraElement[] {
  const out: MemoraElement[] = [];
  scope(root._kids, can, out);
  return out;
}

// Where Tab goes from `el`, which need not be part of the order itself (tabindex="-1")
export function tabFrom(root: MemoraNode, el: MemoraElement | null, back: boolean, can: (el: MemoraElement) => boolean): MemoraElement | undefined {
  const order = tabOrder(root, can);
  let i = el ? order.indexOf(el) : -1;
  if (i < 0 && el && el.parentNode && el.localName !== 'body') {
    // The nearest in the order that follows it, in the order of the document as seen from outside
    const place = (node: MemoraElement) => order.findIndex(o => (follows(node, o)));
    const next = place(el);
    if (back) return order[next < 0 ? order.length - 1 : (next || order.length) - 1];
    return order[next < 0 ? 0 : next];
  }
  if (!order.length) return undefined;
  i = back ? (i <= 0 ? order.length - 1 : i - 1) : i < 0 || i >= order.length - 1 ? 0 : i + 1;
  return order[i];
}

// Whether `b` comes after `a` in the flat tree
function follows(a: MemoraNode, b: MemoraNode): boolean {
  const way = (n: MemoraNode): MemoraNode[] => { const out = [n]; for (let p = up(n); p; p = up(p)) out.unshift(p); return out; };
  const [x, y] = [way(a), way(b)];
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  if (i === x.length) return true;
  if (i === y.length || !i) return false;
  const parent = x[i - 1] as MemoraElement;
  const given = isSlot(parent) ? assignedNodes(parent) : [];
  const kids = given.length ? given : (parent._shadow ?? parent)._kids;
  return kids.indexOf(y[i]) > kids.indexOf(x[i]);
}
const up = (n: MemoraNode): MemoraNode | null => { const p = assignedSlot(n) ?? n.parentNode; return p instanceof MemoraShadowRoot ? p.host : p; };
