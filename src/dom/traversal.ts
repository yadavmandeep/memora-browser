import { MemoraNode, setLeavingHook } from './node.js';

// document.createTreeWalker / createNodeIterator (DOM Standard, "Traversal")
export const NODE_FILTER = {
  FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3,
  SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 1, SHOW_ATTRIBUTE: 2, SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8,
  SHOW_PROCESSING_INSTRUCTION: 64, SHOW_COMMENT: 128, SHOW_DOCUMENT: 256, SHOW_DOCUMENT_TYPE: 512, SHOW_DOCUMENT_FRAGMENT: 1024,
};
const { FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NODE_FILTER;

export type NodeFilterLike = ((node: MemoraNode) => number) | { acceptNode(node: MemoraNode): number } | null | undefined;

class Traversal {
  // null for none, as pages see it
  constructor(public readonly root: MemoraNode, public readonly whatToShow: number, public readonly filter: NodeFilterLike) { this.filter = filter ?? null; }
  private filtering = false;

  protected test(node: MemoraNode): number {
    if (!((this.whatToShow >>> (node.nodeType - 1)) & 1)) return FILTER_SKIP;
    const { filter } = this;
    if (!filter) return FILTER_ACCEPT;
    if (this.filtering) throw new DOMException('Filter function can not be recursive', 'InvalidStateError');
    this.filtering = true;
    try {
      if (typeof filter === 'function') return Number(filter(node)) & 0xffff;
      if (typeof filter.acceptNode !== 'function') throw new TypeError('NodeFilter.acceptNode is not a function');
      return Number(filter.acceptNode(node)) & 0xffff;
    } finally { this.filtering = false; }
  }

  // The node after `node` in document order that is not inside it, staying within the root
  protected after(node: MemoraNode): MemoraNode | null {
    for (let n: MemoraNode | null = node; n && n !== this.root; n = n.parentNode) {
      const next = n.nextSibling;
      if (next) return next;
    }
    return null;
  }
}

export class TreeWalker extends Traversal {
  #current: MemoraNode;
  public get currentNode(): MemoraNode { return this.#current; }
  public set currentNode(node: MemoraNode) {
    if (!(node instanceof MemoraNode)) throw new TypeError("Failed to set the 'currentNode' property on 'TreeWalker': Failed to convert value to 'Node'.");
    this.#current = node;
  }

  constructor(root: MemoraNode, whatToShow: number, filter: NodeFilterLike) {
    super(root, whatToShow, filter);
    this.#current = root;
  }

  private moveTo(node: MemoraNode): MemoraNode {
    this.currentNode = node;
    return node;
  }

  public nextNode(): MemoraNode | null {
    let result = FILTER_ACCEPT;
    let node: MemoraNode | null = this.currentNode;
    while (node) {
      node = (result !== FILTER_REJECT && node.firstChild) || this.after(node);
      if (!node) return null;
      result = this.test(node);
      if (result === FILTER_ACCEPT) return this.moveTo(node);
    }
    return null;
  }

  public previousNode(): MemoraNode | null {
    let node = this.currentNode;
    while (node !== this.root) {
      let sibling = node.previousSibling;
      while (sibling) {
        node = sibling;
        let result = this.test(node);
        while (result !== FILTER_REJECT && node.lastChild) {
          node = node.lastChild;
          result = this.test(node);
        }
        if (result === FILTER_ACCEPT) return this.moveTo(node);
        sibling = node.previousSibling;
      }
      if (node === this.root || !node.parentNode) return null;
      node = node.parentNode;
      if (this.test(node) === FILTER_ACCEPT) return this.moveTo(node);
    }
    return null;
  }

  public parentNode(): MemoraNode | null {
    let node: MemoraNode | null = this.currentNode;
    while (node && node !== this.root) {
      node = node.parentNode;
      if (node && this.test(node) === FILTER_ACCEPT) return this.moveTo(node);
    }
    return null;
  }

  public firstChild(): MemoraNode | null { return this.child('firstChild', 'nextSibling'); }
  public lastChild(): MemoraNode | null { return this.child('lastChild', 'previousSibling'); }
  public nextSibling(): MemoraNode | null { return this.sibling('nextSibling', 'firstChild'); }
  public previousSibling(): MemoraNode | null { return this.sibling('previousSibling', 'lastChild'); }

  private child(inward: 'firstChild' | 'lastChild', along: 'nextSibling' | 'previousSibling'): MemoraNode | null {
    let node = this.currentNode[inward];
    while (node) {
      const result = this.test(node);
      if (result === FILTER_ACCEPT) return this.moveTo(node);
      if (result === FILTER_SKIP && node[inward]) { node = node[inward]; continue; }
      while (node && !node[along]) {
        node = node.parentNode;
        if (!node || node === this.root || node === this.currentNode) return null;
      }
      node = node && node[along];
    }
    return null;
  }

  private sibling(along: 'nextSibling' | 'previousSibling', inward: 'firstChild' | 'lastChild'): MemoraNode | null {
    let node: MemoraNode | null = this.currentNode;
    if (node === this.root) return null;
    while (node) {
      let sibling: MemoraNode | null = node[along];
      while (sibling) {
        node = sibling;
        const result = this.test(node);
        if (result === FILTER_ACCEPT) return this.moveTo(node);
        sibling = result === FILTER_REJECT || !node[inward] ? node[along] : node[inward];
      }
      node = node.parentNode;
      if (!node || node === this.root || this.test(node) === FILTER_ACCEPT) return null;
    }
    return null;
  }
}

export class NodeIterator extends Traversal {
  public referenceNode: MemoraNode;
  public pointerBeforeReferenceNode = true;

  constructor(root: MemoraNode, whatToShow: number, filter: NodeFilterLike) {
    super(root, whatToShow, filter);
    this.referenceNode = root;
    if (!iterators.length) hook();
    iterators.push(new WeakRef(this));
    if (iterators.length > 200) iterators = iterators.filter(r => r.deref());
  }

  public nextNode(): MemoraNode | null {
    let node: MemoraNode | null = this.referenceNode;
    let before = this.pointerBeforeReferenceNode;
    while (node) {
      if (before) before = false;
      else node = node.firstChild ?? this.after(node);
      if (node && this.test(node) === FILTER_ACCEPT) {
        this.referenceNode = node;
        this.pointerBeforeReferenceNode = false;
        return node;
      }
    }
    return null;
  }

  public previousNode(): MemoraNode | null {
    let node: MemoraNode | null = this.referenceNode;
    let before = this.pointerBeforeReferenceNode;
    while (node) {
      if (!before) before = true;
      else if (node === this.root) return null;
      else {
        const previous: MemoraNode | null = node.previousSibling;
        node = previous ?? node.parentNode;
        if (previous) while (node!.lastChild) node = node!.lastChild;
      }
      if (node && this.test(node) === FILTER_ACCEPT) {
        this.referenceNode = node;
        this.pointerBeforeReferenceNode = true;
        return node;
      }
    }
    return null;
  }

  public detach(): void { /* no-op, as in the standard */ }
}

// Iterators stay beside a node that leaves the document (DOM Standard, "NodeIterator pre-removing steps")
let iterators: WeakRef<NodeIterator>[] = [];
let hooked = false;
const hook = () => { if (!hooked) { hooked = true; if (!rangesListen) setLeavingHook(iteratorsLeave); } };
let rangesListen = false;
export function rangesTookOver(): void { rangesListen = true; }
export function iteratorsLeave(gone: MemoraNode): void {
  for (const ref of iterators) {
    const it = ref.deref();
    if (!it || gone.contains(it.root) || !gone.contains(it.referenceNode)) continue;
    if (it.pointerBeforeReferenceNode) {
      let next: MemoraNode | null = null;
      for (let n: MemoraNode | null = gone; n && n !== it.root && !next; n = n.parentNode) next = n.nextSibling;
      if (next) { it.referenceNode = next; continue; }
      it.pointerBeforeReferenceNode = false;
    }
    let before: MemoraNode | null = gone.previousSibling;
    if (before) while (before.lastChild) before = before.lastChild;
    it.referenceNode = before ?? gone.parentNode!;
  }
}
