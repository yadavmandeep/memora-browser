import { MemoraElement, MemoraNode, REALM, setMutationHooks } from './node.js';

// MutationObserver. The DOM primitives in node.ts report every change here while at least one node is observed
// (nothing is called otherwise). Records are delivered in a microtask, like in browsers.

export interface MutationInit {
  childList?: boolean;
  attributes?: boolean;
  characterData?: boolean;
  subtree?: boolean;
  attributeOldValue?: boolean;
  characterDataOldValue?: boolean;
  attributeFilter?: Iterable<string>;
}

interface Registration {
  observer: PageMutationObserver;
  options: MutationInit & { filter?: Set<string> };
  // For a removed subtree: the ancestor registration it keeps reporting to until the next delivery
  source?: Registration;
}

export interface MutationRecordData {
  type: 'attributes' | 'characterData' | 'childList';
  target: MemoraNode;
  addedNodes: MemoraNode[];
  removedNodes: MemoraNode[];
  previousSibling: MemoraNode | null;
  nextSibling: MemoraNode | null;
  attributeName: string | null;
  attributeNamespace: string | null;
  oldValue: string | null;
}

// What an observer needs from its page
export interface MutationHost {
  // Runs the callback in a microtask of the page; errors go to the page console
  microtask(fn: () => void): void;
  // Later, letting timers and requests of the process go first
  task(fn: () => void): void;
  call(callback: Function, observer: PageMutationObserver, records: any[]): void;
}

// Observers whose callbacks keep causing new records would never let the process do anything else. A browser hangs its
// tab then; here other pages share the thread, so after this many rounds in a row delivery continues in a timer
const MAX_ROUNDS = 100;

// Observed nodes in the process: the hooks are installed while there are any
let registrations = 0;
const registered = (n: number) => {
  const before = registrations;
  registrations += n;
  if (!before && registrations) setMutationHooks({ children, attribute, text });
  else if (before && !registrations) setMutationHooks(null);
};

export class PageMutationObserver {
  // Not enumerable: page code sees an object without own properties
  readonly #callback: Function;
  readonly #host: MutationHost;
  #nodes = new Set<MemoraNode>();
  #transient = new Set<MemoraNode>();
  #records: MutationRecordData[] = [];

  constructor(host: MutationHost, callback: Function) {
    if (typeof callback !== 'function') throw new TypeError("Failed to construct 'MutationObserver': parameter 1 is not of type 'Function'.");
    this.#host = host;
    this.#callback = callback;
  }

  public observe(target: MemoraNode, init: MutationInit = {}): void {
    if (!(target instanceof MemoraNode)) throw new TypeError("Failed to execute 'observe' on 'MutationObserver': parameter 1 is not of type 'Node'.");
    const o: Registration['options'] = {
      childList: !!init.childList, subtree: !!init.subtree,
      attributes: init.attributes ?? (init.attributeOldValue !== undefined || init.attributeFilter !== undefined),
      characterData: init.characterData ?? init.characterDataOldValue !== undefined,
      attributeOldValue: !!init.attributeOldValue, characterDataOldValue: !!init.characterDataOldValue,
    };
    if (init.attributeFilter) o.filter = new Set([...init.attributeFilter].map(String));
    const fail = (why: string) => { throw new TypeError(`Failed to execute 'observe' on 'MutationObserver': ${why}`); };
    if (!o.childList && !o.attributes && !o.characterData) fail("The options object must set at least one of 'attributes', 'characterData', or 'childList' to true.");
    if (!o.attributes && (o.attributeOldValue || o.filter)) fail("The options object may only set 'attributeOldValue' to true or specify 'attributeFilter' when 'attributes' is true or not present.");
    if (!o.characterData && o.characterDataOldValue) fail("The options object may only set 'characterDataOldValue' to true when 'characterData' is true or not present.");
    const list: Registration[] = (target._observers ??= []);
    const known = list.find(r => r.observer === this && !r.source);
    if (known) {
      this.#dropTransient(known);
      known.options = o;
      return;
    }
    list.push({ observer: this, options: o });
    this.#nodes.add(target);
    registered(1);
  }

  public disconnect(): void {
    for (const node of this.#nodes) forget(node, r => r.observer === this);
    registered(-this.#nodes.size);
    this.#nodes.clear();
    this.#dropTransient();
    this.#records = [];
  }

  public takeRecords(): MutationRecordData[] {
    const records = this.#records;
    this.#records = [];
    return records;
  }

  #dropTransient(source?: Registration): void {
    for (const node of this.#transient) forget(node, r => r.observer === this && !!r.source && (!source || r.source === source));
    if (!source) this.#transient.clear();
  }

  // A subtree left an observed tree: its changes are still reported until the next delivery
  _keepObserving(node: MemoraNode, source: Registration): void {
    const list: Registration[] = (node._observers ??= []);
    if (list.some(r => r.observer === this && r.source === source)) return;
    list.push({ observer: this, options: source.options, source });
    this.#transient.add(node);
  }

  _queue(record: MutationRecordData): void {
    this.#records.push(record);
    schedule(this.#host).observers.add(this);
  }

  _deliver(): void {
    const records = this.takeRecords();
    this.#dropTransient();
    if (records.length) this.#host.call(this.#callback, this, records);
  }
}

// Observers with records and slots with other nodes, told in one microtask: observers first
interface Pending { observers: Set<PageMutationObserver>; slots: Set<MemoraElement>; rounds: number; queued: boolean }
const scheduled = new WeakMap<MutationHost, Pending>();
function schedule(host: MutationHost): Pending {
  let state = scheduled.get(host);
  if (!state) scheduled.set(host, (state = { observers: new Set(), slots: new Set(), rounds: 0, queued: false }));
  if (state.queued) return state;
  state.queued = true;
  const s = state;
  const deliver = () => {
    s.queued = false;
    const due = [...s.observers];
    const slots = [...s.slots];
    s.observers.clear();
    s.slots.clear();
    for (const o of due) o._deliver();
    for (const slot of slots) slot._emit({ type: 'slotchange', target: slot, bubbles: true, cancelable: false });
    if (!s.queued) s.rounds = 0;
  };
  if (++s.rounds > MAX_ROUNDS) host.task(() => { s.rounds = 0; deliver(); });
  else host.microtask(deliver);
  return state;
}
export function signalSlot(slot: MemoraElement): void {
  const host = (slot[REALM] as any)?.mutationHost?.() as MutationHost | undefined;
  if (host) schedule(host).slots.add(slot);
}

function forget(node: MemoraNode, test: (r: Registration) => boolean): void {
  const left = node._observers?.filter((r: Registration) => !test(r));
  node._observers = left?.length ? left : undefined;
}

function report(target: MemoraNode, wants: (o: Registration['options']) => boolean, wantsOld: (o: Registration['options']) => boolean, old: string | null, build: () => MutationRecordData): void {
  let interested: Map<PageMutationObserver, boolean> | undefined;
  for (let n: MemoraNode | null = target; n; n = n.parentNode) {
    if (!n._observers) continue;
    for (const r of n._observers as Registration[]) {
      if ((n !== target && !r.options.subtree) || !wants(r.options)) continue;
      (interested ??= new Map()).set(r.observer, interested.get(r.observer) || wantsOld(r.options));
    }
  }
  if (interested) for (const [observer, withOld] of interested) observer._queue({ ...build(), oldValue: withOld ? old : null });
}

const record = (type: MutationRecordData['type'], target: MemoraNode, more: Partial<MutationRecordData> = {}): MutationRecordData => ({
  type, target, addedNodes: [], removedNodes: [], previousSibling: null, nextSibling: null, attributeName: null, attributeNamespace: null, oldValue: null, ...more,
});
const never = () => false;

function children(parent: MemoraNode, added: MemoraNode[], removed: MemoraNode[], prev: MemoraNode | null, next: MemoraNode | null): void {
  report(parent, o => !!o.childList, never, null, () => record('childList', parent, { addedNodes: [...added], removedNodes: [...removed], previousSibling: prev, nextSibling: next }));
  if (!removed.length) return;
  for (let n: MemoraNode | null = parent; n; n = n.parentNode) {
    for (const r of (n._observers ?? []) as Registration[]) if (r.options.subtree) for (const node of removed) r.observer._keepObserving(node, r.source ?? r);
  }
}

function attribute(el: MemoraElement, name: string, old: string | null, ns: string | null): void {
  const local = ns === null ? name : name.slice(name.indexOf(':') + 1);
  report(el, o => !!o.attributes && (!o.filter || (ns === null && o.filter.has(local))), o => !!o.attributeOldValue, old, () => record('attributes', el, { attributeName: local, attributeNamespace: ns }));
}

function text(node: MemoraNode, old: string): void {
  report(node, o => !!o.characterData, o => !!o.characterDataOldValue, old, () => record('characterData', node));
}

// Page unload: observers of a closed page must not keep the hooks installed
export function disconnectAll(observers: Iterable<PageMutationObserver>): void {
  for (const o of observers) o.disconnect();
}

// Lists of a record as the page sees them
export function adoptRecords(records: MutationRecordData[], target: MemoraNode): MutationRecordData[] {
  const realm = target[REALM];
  if (realm) for (const r of records) { r.addedNodes = realm.list(r.addedNodes); r.removedNodes = realm.list(r.removedNodes); }
  return records;
}
