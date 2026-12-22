// Stable action ids (@1, @2...) across snapshots of the same document. An element keeps its id while it
// stays on the page, even when elements are inserted before it; new elements get the next free number.
// Matching uses node identity when the snapshot comes from a live DOM (native engine), then the
// element's fingerprint (frame, selector, role, accessible name, key attributes) for parsed copies
// (Chrome engine) or re-rendered nodes. A new document (navigation) starts again at @1.

export interface RefCandidate {
  node?: object;
  frame?: string;
  selector: string;
  tag: string;
  role: string;
  text: string;
  name?: string;
  type?: string;
  href?: string;
  id?: string;
}

const exactKey = (c: RefCandidate) => `${c.frame ?? ''}\u0000${c.selector}\u0000${c.role}\u0000${c.text}`;
const looseKey = (c: RefCandidate) => `${c.frame ?? ''}\u0000${c.tag}\u0000${c.role}\u0000${c.text}\u0000${c.name ?? ''}\u0000${c.type ?? ''}\u0000${c.href ?? ''}\u0000${c.id ?? ''}`;
const placeKey = (c: RefCandidate) => `${c.frame ?? ''}\u0000${c.selector}\u0000${c.tag}`;

// Process-wide, so a key never repeats across tabs or engines
let generations = 0;

export class RefRegistry {
  private scope: unknown = undefined;
  // Identifies the current scope (document) in snapshots: delta snapshots compare within one key
  public documentKey = '';
  private next = 1;
  private byNode = new WeakMap<object, string>();
  // Latest fingerprint of every id handed out in this scope
  private known = new Map<string, RefCandidate>();
  // The live element behind every id (native engine; parsed copies have none worth keeping)
  private nodes = new Map<string, WeakRef<object>>();

  public get currentScope(): unknown {
    return this.scope;
  }

  // Ids restart when the scope (document) changes
  public begin(scope: unknown): boolean {
    if (scope === this.scope) return false;
    this.scope = scope;
    this.documentKey = `d${++generations}`;
    this.next = 1;
    this.byNode = new WeakMap();
    this.known.clear();
    this.nodes.clear();
    return true;
  }

  // The id was handed out for the current document
  public has(id: string): boolean {
    return this.known.has(id);
  }

  // The element an id was last given to; it may have left the page since
  public nodeOf(id: string): object | undefined {
    return this.nodes.get(id)?.deref();
  }

  public assign(candidates: RefCandidate[]): string[] {
    const used = new Set<string>();
    const ids: Array<string | undefined> = new Array(candidates.length);
    const take = (i: number, id: string | undefined): boolean => {
      if (!id || used.has(id)) return false;
      ids[i] = id;
      used.add(id);
      return true;
    };
    // 1. same live node
    candidates.forEach((c, i) => { if (c.node) take(i, this.byNode.get(c.node)); });
    // 2..4. fingerprint, from strictest to loosest; a key shared by several earlier ids is ambiguous
    for (const keyOf of [exactKey, looseKey, placeKey]) {
      const index = new Map<string, string | null>();
      for (const [id, fp] of this.known) {
        if (used.has(id)) continue;
        const k = keyOf(fp);
        index.set(k, index.has(k) ? null : id);
      }
      candidates.forEach((c, i) => {
        if (ids[i]) return;
        const id = index.get(keyOf(c));
        if (id) take(i, id);
      });
    }
    // 5. new elements, in document order
    candidates.forEach((c, i) => { if (!ids[i]) take(i, `@${this.next++}`); });
    candidates.forEach((c, i) => {
      const id = ids[i]!;
      if (c.node) {
        this.byNode.set(c.node, id);
        this.nodes.set(id, new WeakRef(c.node));
      }
      const { node: _n, ...fp } = c;
      this.known.set(id, fp);
    });
    return ids as string[];
  }
}
