import * as CSSselect from 'css-select';
import type { Options } from 'css-select';
import { fastSelector, within } from './fast-selector.js';
import { isModal } from './modals.js';
import { MemoraNode, framesSeen, MemoraElement, setSelectorEngine, getAttr, hasAttr, isTag, textOf, treeIndex } from './node.js';

export type Adapter<Node, ElementNode extends Node> = NonNullable<Options<Node, ElementNode>['adapter']>;

// Custom adapter connecting css-select to Memora's ultra-fast DOM
export const memoraAdapter: Adapter<MemoraNode, MemoraElement> = {
  isTag(node: MemoraNode): node is MemoraElement {
    return isTag(node);
  },

  getAttributeValue(elem: MemoraElement, name: string): string | undefined {
    return getAttr(elem, name) ?? undefined;
  },

  getChildren(node: MemoraNode): MemoraNode[] {
    return node._kids;
  },

  getName(elem: MemoraElement): string {
    return elem.localName;
  },

  getParent(node: MemoraElement): MemoraNode | null {
    return node.parentNode;
  },

  getSiblings(node: MemoraNode): MemoraNode[] {
    return node.parentNode ? node.parentNode._kids : [node];
  },

  prevElementSibling(node: MemoraNode): MemoraElement | null {
    if (!node.parentNode) return null;
    const siblings = node.parentNode._kids;
    const idx = siblings.indexOf(node);
    for (let i = idx - 1; i >= 0; i--) {
      const sibling = siblings[i];
      if (isTag(sibling)) {
        return sibling;
      }
    }
    return null;
  },

  getText(node: MemoraNode): string {
    return textOf(node);
  },

  hasAttrib(elem: MemoraElement, name: string): boolean {
    return hasAttr(elem, name);
  },

  removeSubsets(nodes: MemoraNode[]): MemoraNode[] {
    const set = new Set(nodes);
    return [...set].filter(node => {
      let cur = node.parentNode;
      while (cur) {
        if (set.has(cur as MemoraNode)) return false;
        cur = cur.parentNode;
      }
      return true;
    });
  },

  equals(a: MemoraNode, b: MemoraNode): boolean {
    return a === b;
  }
};

type Test = (elem: MemoraElement) => boolean;
const OPTIONS = { adapter: memoraAdapter, pseudos: { modal: (el: MemoraElement) => isModal(el) } };

// Selectors that are not CSS but css-select knows (:contains()) work for callers of the engine; pages get an error (realm.ts)
function findAll(test: Test, nodes: MemoraNode[], found: MemoraElement[] = []): MemoraElement[] {
  for (const node of nodes) {
    if (!isTag(node)) continue;
    if (test(node)) found.push(node);
    findAll(test, node._kids, found);
  }
  return found;
}

function findOne(test: Test, nodes: MemoraNode[]): MemoraElement | null {
  for (const node of nodes) {
    if (!isTag(node)) continue;
    const found = test(node) ? node : findOne(test, node._kids);
    if (found) return found;
  }
  return null;
}

// `.name`, `#name` and `name` alone: what most calls of pages are
const PLAIN = /^([.#]?)([a-z_][\w-]*)$/i;
function plain(selector: string, root: MemoraNode): readonly MemoraElement[] | null {
  const m = root.nodeType === 9 && !(root as any)._quirks ? PLAIN.exec(selector) : null;
  if (!m || (!m[1] && m[2] !== m[2].toLowerCase())) return null;
  return treeIndex(root)?.list(m[1] as '#' | '.' | '', m[2]) ?? null;
}

export function selectOne(selector: string, root: MemoraNode): MemoraElement | null {
  const known = plain(selector, root);
  if (known) return known[0] ?? null;
  const fast = fastSelector(selector);
  if (fast) return within(root, () => findOne(fast, root._kids));
  try {
    return CSSselect.selectOne(selector, root._kids, OPTIONS) ?? null;
  } catch (err) {
    return null;
  }
}

export function selectAll(selector: string, root: MemoraNode): MemoraElement[] {
  const known = plain(selector, root);
  if (known) return [...known];
  const fast = fastSelector(selector);
  if (fast) return within(root, () => findAll(fast, root._kids));
  try {
    return CSSselect.selectAll(selector, root._kids, OPTIONS);
  } catch (err) {
    return [];
  }
}

// The <iframe> and <frame> elements of a document. Most documents have none
export const frameElements = (doc: MemoraNode): MemoraElement[] => (framesSeen() ? selectAll('iframe, frame', doc) : []);

// Compiled selectors, reused: matches()/closest() run the same few selectors on many elements
const compiled = new Map<string, (el: MemoraElement) => boolean>();
export function matchesSelector(elem: MemoraElement, selector: string): boolean {
  const fast = fastSelector(selector);
  if (fast) return within(elem, () => fast(elem));
  let test = compiled.get(selector);
  if (!test) {
    try {
      test = CSSselect.compile(selector, OPTIONS) as unknown as (el: MemoraElement) => boolean;
    } catch {
      test = () => false;
    }
    if (compiled.size > 500) compiled.clear();
    compiled.set(selector, test);
  }
  return test(elem);
}

setSelectorEngine({ selectOne, selectAll, matches: matchesSelector });
