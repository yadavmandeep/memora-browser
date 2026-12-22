import type { MemoraNode } from './node.js';

// document.createTreeWalker / createNodeIterator (DOM Standard, "Traversal")
export const NODE_FILTER = {
  FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3,
  SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 1, SHOW_ATTRIBUTE: 2, SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8,
  SHOW_PROCESSING_INSTRUCTION: 64, SHOW_COMMENT: 128, SHOW_DOCUMENT: 256, SHOW_DOCUMENT_TYPE: 512, SHOW_DOCUMENT_FRAGMENT: 1024,
};
const { FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NODE_FILTER;

export type NodeFilterLike = ((node: MemoraNode) => number) | { acceptNode(node: MemoraNode): number } | null | undefined;

class Traversal {
  constructor(public readonly root: MemoraNode, public readonly whatToShow: number, public readonly filter: NodeFilterLike) {}

  protected test(node: MemoraNode): number {
    if (!((this.whatToShow >>> (node.nodeType - 1)) & 1)) return FILTER_SKIP;
    if (!this.filter) return FILTER_ACCEPT;
    return Number(typeof this.filter === 'function' ? this.filter(node) : this.filter.acceptNode(node));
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
  public currentNode: MemoraNode;

  constructor(root: MemoraNode, whatToShow: number, filter: NodeFilterLike) {
    super(root, whatToShow, filter);
    this.currentNode = root;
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
