import * as CSSselect from 'css-select';
import type { Options } from 'css-select';
import { fastSelector } from './fast-selector.js';
import { MemoraNode, MemoraElement, setSelectorEngine, getAttr, hasAttr, isTag, textOf } from './node.js';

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
    return nodes.filter(node => {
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
  },

  existsOne(test: (elem: MemoraElement) => boolean, elems: MemoraNode[]): boolean {
    return elems.some(elem => (isTag(elem) && test(elem)) || 
      this.existsOne(test, elem._kids));
  },

  findAll(test: (elem: MemoraElement) => boolean, nodes: MemoraNode[]): MemoraElement[] {
    const result: MemoraElement[] = [];
    const walk = (items: MemoraNode[]) => {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (isTag(item)) {
          if (test(item)) {
            result.push(item);
          }
          walk(item._kids);
        }
      }
    };
    walk(nodes);
    return result;
  },

  findOne(test: (elem: MemoraElement) => boolean, nodes: MemoraNode[]): MemoraElement | null {
    for (let i = 0; i < nodes.length; i++) {
      const item = nodes[i];
      if (isTag(item)) {
        if (test(item)) return item;
        const sub = this.findOne(test, item._kids);
        if (sub) return sub;
      }
    }
    return null;
  }
};

export function selectOne(selector: string, root: MemoraNode): MemoraElement | null {
  const fast = fastSelector(selector);
  if (fast) return memoraAdapter.findOne(fast, root._kids);
  try {
    return CSSselect.selectOne(selector, root._kids, { adapter: memoraAdapter }) ?? null;
  } catch (err) {
    return null;
  }
}

export function selectAll(selector: string, root: MemoraNode): MemoraElement[] {
  const fast = fastSelector(selector);
  if (fast) return memoraAdapter.findAll(fast, root._kids);
  try {
    return CSSselect.selectAll(selector, root._kids, { adapter: memoraAdapter });
  } catch (err) {
    return [];
  }
}

// Compiled selectors, reused: matches()/closest() run the same few selectors on many elements
const compiled = new Map<string, (el: MemoraElement) => boolean>();
export function matchesSelector(elem: MemoraElement, selector: string): boolean {
  const fast = fastSelector(selector);
  if (fast) return fast(elem);
  let test = compiled.get(selector);
  if (!test) {
    try {
      test = CSSselect.compile(selector, { adapter: memoraAdapter }) as unknown as (el: MemoraElement) => boolean;
    } catch {
      test = () => false;
    }
    if (compiled.size > 500) compiled.clear();
    compiled.set(selector, test);
  }
  return test(elem);
}

setSelectorEngine({ selectOne, selectAll, matches: matchesSelector });
