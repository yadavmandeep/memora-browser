import { types } from 'node:util';
import { REALM } from '../dom/node.js';
import { PageEventTarget, emit, handlers, hostOf, type PageHost } from './page-host.js';
import { nameApiClass } from './realm.js';

// IndexedDB, kept in memory per browser context and origin: pages of a context share their databases, and they last
// until the context is closed. Transactions run in order, isolated and with rollback, as the standard describes.

type Key = number | string | Date | Uint8Array | Key[];
type Path = string | string[] | null;
interface Row { key: Key; value: any }
interface Entry { key: Key; primary: Key; value: any }

const error = (name: string, message: string) => new DOMException(message, name);
const realmOf = (o: any): any => o[REALM];
const build = <T>(owner: any, Class: new (...a: any[]) => T, ...args: any[]): T => realmOf(owner).build(Class, args);

// ---- Keys

function toKey(v: any, seen: any[] = []): Key {
  const bad = () => error('DataError', 'The parameter is not a valid key.');
  if (typeof v === 'number') { if (Number.isNaN(v)) throw bad(); return v; }
  if (typeof v === 'string') return v;
  if (types.isDate(v)) { const t = +v; if (Number.isNaN(t)) throw bad(); return new Date(t); }
  if (types.isAnyArrayBuffer(v)) return new Uint8Array(v.slice(0));
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer);
  if (Array.isArray(v)) { if (seen.includes(v)) throw bad(); return Array.from(v, x => toKey(x, [...seen, v])); }
  throw bad();
}
const isKey = (v: any): boolean => { try { toKey(v); return true; } catch { return false; } };
const rank = (k: Key) => (typeof k === 'number' ? 0 : k instanceof Date ? 1 : typeof k === 'string' ? 2 : k instanceof Uint8Array ? 3 : 4);
export function compareKeys(a: Key, b: Key): number {
  const d = rank(a) - rank(b);
  if (d) return Math.sign(d);
  if (Array.isArray(a) || a instanceof Uint8Array) {
    const other = b as ArrayLike<any>;
    for (let i = 0; i < a.length && i < other.length; i++) {
      const c = Array.isArray(a) ? compareKeys(a[i], other[i]) : Math.sign(a[i] - other[i]);
      if (c) return c;
    }
    return Math.sign(a.length - other.length);
  }
  const [x, y] = [a instanceof Date ? +a : a, b instanceof Date ? +b : b] as [any, any];
  return x < y ? -1 : x > y ? 1 : 0;
}
// A key as page code gets it: binary keys are ArrayBuffers there
const fromKey = (owner: any, key: Key): any => realmOf(owner).adoptDeep(((k: Key): any => (k instanceof Uint8Array ? k.slice().buffer : Array.isArray(k) ? k.map(x => fromKey(owner, x)) : k instanceof Date ? new Date(+k) : k))(key));

function checkPath(path: any): Path {
  if (path === null || path === undefined) return null;
  const valid = (p: any) => typeof p === 'string' && (p === '' || p.split('.').every(s => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(s)));
  const list = Array.isArray(path) ? path.map(String) : String(path);
  if (!(Array.isArray(list) ? list.length && list.every(valid) : valid(list))) throw error('SyntaxError', 'The keyPath argument contains an invalid key path.');
  return list;
}
function atPath(value: any, path: Path): any {
  if (Array.isArray(path)) { const out = path.map(p => atPath(value, p)); return out.includes(undefined) ? undefined : out; }
  if (path === '' || path === null) return value;
  for (const part of path.split('.')) {
    if (value === null || value === undefined) return undefined;
    value = value[part];
  }
  return value;
}

export class PageKeyRange {
  constructor(readonly _lower: Key | undefined, readonly _upper: Key | undefined, readonly lowerOpen: boolean, readonly upperOpen: boolean) {}
  get lower(): any { return this._lower === undefined ? undefined : fromKey(this, this._lower); }
  get upper(): any { return this._upper === undefined ? undefined : fromKey(this, this._upper); }
  includes(key: any): boolean { return inRange(this, toKey(key)); }
  static only(v: any) { const k = toKey(v); return new PageKeyRange(k, k, false, false); }
  static lowerBound(v: any, open = false) { return new PageKeyRange(toKey(v), undefined, !!open, true); }
  static upperBound(v: any, open = false) { return new PageKeyRange(undefined, toKey(v), true, !!open); }
  static bound(a: any, b: any, lowerOpen = false, upperOpen = false) {
    const [l, u] = [toKey(a), toKey(b)];
    const c = compareKeys(l, u);
    if (c > 0 || (!c && (lowerOpen || upperOpen))) throw error('DataError', "Failed to execute 'bound' on 'IDBKeyRange': The lower key is greater than the upper key.");
    return new PageKeyRange(l, u, !!lowerOpen, !!upperOpen);
  }
}
const inRange = (r: PageKeyRange, k: Key): boolean => {
  if (r._lower !== undefined) { const c = compareKeys(k, r._lower); if (c < 0 || (!c && r.lowerOpen)) return false; }
  if (r._upper !== undefined) { const c = compareKeys(k, r._upper); if (c > 0 || (!c && r.upperOpen)) return false; }
  return true;
};
const ALL = new PageKeyRange(undefined, undefined, true, true);
const toRange = (q: any, required = false): PageKeyRange => {
  if (q instanceof PageKeyRange) return q;
  if (q === undefined || q === null) { if (required) throw error('DataError', 'No key or key range specified.'); return ALL; }
  return PageKeyRange.only(q);
};

// ---- Data

// First position whose item is not before the key
function lowerIndex<T>(items: T[], before: (item: T) => boolean): number {
  let lo = 0, hi = items.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (before(items[mid])) lo = mid + 1; else hi = mid; }
  return lo;
}

class IndexData {
  entries: Array<{ key: Key; primary: Key }> = [];
  constructor(public name: string, readonly keyPath: Path, readonly unique: boolean, readonly multiEntry: boolean) {}
  keysOf(value: any): Key[] {
    let v: any;
    try { v = atPath(value, this.keyPath); } catch { return []; }
    if (this.multiEntry && Array.isArray(v)) {
      const keys: Key[] = [];
      for (const x of v) if (isKey(x)) { const k = toKey(x); if (!keys.some(o => !compareKeys(o, k))) keys.push(k); }
      return keys;
    }
    return v !== undefined && isKey(v) ? [toKey(v)] : [];
  }
  position(key: Key, primary: Key): number { return lowerIndex(this.entries, e => (compareKeys(e.key, key) || compareKeys(e.primary, primary)) < 0); }
  conflicts(keys: Key[], primary: Key): boolean {
    return this.unique && keys.some(k => { const e = this.entries[lowerIndex(this.entries, x => compareKeys(x.key, k) < 0)]; return e && !compareKeys(e.key, k) && !!compareKeys(e.primary, primary); });
  }
  add(row: Row): void { for (const key of this.keysOf(row.value)) this.entries.splice(this.position(key, row.key), 0, { key, primary: row.key }); }
  remove(row: Row): void {
    for (const key of this.keysOf(row.value)) {
      const i = this.position(key, row.key);
      const e = this.entries[i];
      if (e && !compareKeys(e.key, key) && !compareKeys(e.primary, row.key)) this.entries.splice(i, 1);
    }
  }
}

class StoreData {
  rows: Row[] = [];
  nextKey = 1;
  indexes = new Map<string, IndexData>();
  constructor(public name: string, readonly keyPath: Path, readonly autoIncrement: boolean) {}
  position(key: Key): number { return lowerIndex(this.rows, r => compareKeys(r.key, key) < 0); }
  find(key: Key): Row | undefined { const r = this.rows[this.position(key)]; return r && !compareKeys(r.key, key) ? r : undefined; }
  // Both return what undoes them
  put(row: Row): () => void {
    const i = this.position(row.key);
    const old = this.rows[i] && !compareKeys(this.rows[i].key, row.key) ? this.rows[i] : undefined;
    if (old) for (const x of this.indexes.values()) x.remove(old);
    this.rows.splice(i, old ? 1 : 0, row);
    for (const x of this.indexes.values()) x.add(row);
    return () => { this.delete(row); if (old) this.put(old); };
  }
  delete(row: Row): () => void {
    const i = this.position(row.key);
    if (this.rows[i] !== row) return () => {};
    this.rows.splice(i, 1);
    for (const x of this.indexes.values()) x.remove(row);
    return () => { this.put(row); };
  }
}

class DatabaseData {
  version = 0;
  stores = new Map<string, StoreData>();
  connections = new Set<PageDatabase>();
  transactions: PageTransaction[] = [];
  // Opening, upgrading and deleting happen one after another
  queue: Promise<void> = Promise.resolve();
  closed: Array<() => void> = [];
  constructor(readonly name: string) {}

  // Rows are never changed in place, so both may hold the same ones
  copy(): DatabaseData {
    const out = new DatabaseData(this.name);
    out.version = this.version;
    for (const [name, s] of this.stores) {
      const store = new StoreData(name, s.keyPath, s.autoIncrement);
      store.nextKey = s.nextKey;
      store.rows = [...s.rows];
      for (const [n, i] of s.indexes) store.indexes.set(n, Object.assign(new IndexData(n, i.keyPath, i.unique, i.multiEntry), { entries: [...i.entries] }));
      out.stores.set(name, store);
    }
    return out;
  }

  // Transactions whose turn it is: a readwrite one waits for earlier ones on the same stores
  schedule(): void {
    this.transactions.forEach((tx, i) => {
      if (tx._started) return;
      const blocked = this.transactions.slice(0, i).some(t => (t.mode !== 'readonly' || tx.mode !== 'readonly') && t._scope.some(n => tx._scope.includes(n)));
      if (!blocked) tx._start();
    });
  }
}

const storages = new WeakMap<object, Map<string, Map<string, DatabaseData>>>();
function databasesOf(host: PageHost): Map<string, DatabaseData> {
  let origins = storages.get(host.storageKey);
  if (!origins) storages.set(host.storageKey, (origins = new Map()));
  const origin = host.origin;
  let databases = origins.get(origin);
  if (!databases) origins.set(origin, (databases = new Map()));
  return databases;
}

// A forked page has its own copy of the databases
export function copyDatabases(from: object, to: object): void {
  const origins = storages.get(from);
  if (!origins) return;
  storages.set(to, new Map([...origins].map(([origin, databases]) => [origin, new Map([...databases].filter(([, d]) => d.version).map(([name, d]) => [name, d.copy()]))])));
}

// ---- Requests

export class PageRequest extends PageEventTarget {
  _state: 'pending' | 'done' = 'pending';
  _result: any;
  _error: any = null;
  transaction: PageTransaction | null = null;
  constructor(readonly source: any = null) { super(); }
  get readyState(): string { return this._state; }
  get result(): any { if (this._state === 'pending') throw error('InvalidStateError', "Failed to read the 'result' property from 'IDBRequest': The request has not finished."); return this._result; }
  get error(): any { if (this._state === 'pending') throw error('InvalidStateError', "Failed to read the 'error' property from 'IDBRequest': The request has not finished."); return this._error; }
}
handlers(PageRequest, 'success', 'error');
export class PageOpenRequest extends PageRequest {}
handlers(PageOpenRequest, 'upgradeneeded', 'blocked');

// ---- Transactions

export class PageTransaction extends PageEventTarget {
  _started = false;
  _state: 'active' | 'committing' | 'finished' = 'active';
  _undo: Array<() => void> = [];
  _requests: Array<{ request: PageRequest; run: () => any }> = [];
  _stores = new Map<string, PageObjectStore>();
  _error: any = null;
  _done!: () => void;
  readonly _finished: Promise<void>;

  constructor(readonly db: PageDatabase, readonly _scope: string[], readonly mode: string, readonly durability = 'default') {
    super();
    this._finished = new Promise(r => { this._done = r; });
    void hostOf(this).track(this._finished);
  }
  get error(): any { return this._error; }
  get objectStoreNames(): string[] { return nameList(this.mode === 'versionchange' ? [...this.db._data.stores.keys()] : this._scope); }

  objectStore(name: string): PageObjectStore {
    if (this._state === 'finished') throw error('InvalidStateError', "Failed to execute 'objectStore' on 'IDBTransaction': The transaction has finished.");
    name = String(name);
    const data = this.db._data.stores.get(name);
    if (!data || (this.mode !== 'versionchange' && !this._scope.includes(name))) throw error('NotFoundError', "Failed to execute 'objectStore' on 'IDBTransaction': The specified object store was not found.");
    let store = this._stores.get(name);
    if (!store) this._stores.set(name, (store = build(this, PageObjectStore, this, data)));
    return store;
  }

  _start(): void {
    this._started = true;
    hostOf(this).task(() => this._step(), false);
  }

  _request(source: any, run: () => any, request: PageRequest = build(this, PageRequest, source)): PageRequest {
    if (this._state !== 'active') throw error('TransactionInactiveError', 'The transaction is not active.');
    request.transaction = this;
    request._state = 'pending';
    this._requests.push({ request, run });
    return request;
  }

  // One request per task. Page code may add requests until the next step, also from promise callbacks
  _step(): void {
    if (this._state === 'finished') return;
    const next = this._requests.shift();
    if (!next) { this._finish(true); return; }
    const { request } = next;
    let failure: any;
    try { request._result = next.run(); request._error = null; } catch (err) { failure = err; request._result = undefined; request._error = realmOf(this).adopt(err); }
    request._state = 'done';
    const event = failure
      ? emit(request, 'error', { bubbles: true, cancelable: true })
      : emit(request, 'success');
    if (failure && !event.__stopped) { event.currentTarget = this; for (const t of [this, this.db]) t.dispatchEvent(event); }
    if ((this._state as string) === 'finished') return;
    if (event.__threw) this._abort(error('AbortError', 'An exception was thrown in an event handler.'));
    else if (failure && !event.defaultPrevented) this._abort(failure);
    else hostOf(this).task(() => this._step(), false);
  }

  commit(): void {
    if (this._state !== 'active') throw error('InvalidStateError', "Failed to execute 'commit' on 'IDBTransaction': The transaction is not active.");
    this._state = 'committing';
  }
  abort(): void {
    if (this._state !== 'active') throw error('InvalidStateError', "Failed to execute 'abort' on 'IDBTransaction': The transaction has finished.");
    this._abort(null);
  }

  _abort(reason: any): void {
    if (this._state === 'finished') return;
    for (const undo of this._undo.reverse()) undo();
    this._error = reason && realmOf(this).adopt(reason);
    const pending = this._requests.splice(0);
    this._state = 'finished';
    const host = hostOf(this);
    host.task(() => {
      for (const { request } of pending) {
        request._state = 'done';
        request._error = realmOf(this).adopt(error('AbortError', 'The transaction was aborted, so the request cannot be fulfilled.'));
        emit(request, 'error', { bubbles: true, cancelable: true });
      }
      emit(this, 'abort', { bubbles: true });
    }, true);
    this._end(false);
  }

  _finish(ok: boolean): void {
    this._state = 'finished';
    if (ok) emit(this, 'complete');
    this._end(ok);
  }

  _ok = false;
  _end(ok: boolean): void {
    this._ok = ok;
    const { _data: data } = this.db;
    data.transactions = data.transactions.filter(t => t !== this);
    this._done();
    this.db._maybeClosed();
    data.schedule();
  }
}
handlers(PageTransaction, 'complete', 'error', 'abort');

const nameList = (names: string[]): string[] => {
  const list = [...names].sort();
  return Object.defineProperties(list, { contains: { value: (n: string) => list.includes(String(n)) }, item: { value: (i: number) => list[i] ?? null } });
};

export class PageDatabase extends PageEventTarget {
  _closing = false;
  _closed = false;
  _upgrade: PageTransaction | null = null;
  #release: () => void;
  constructor(readonly _data: DatabaseData, private _version: number) {
    super();
    _data.connections.add(this);
    this.#release = hostOf(this).own({ dispose: () => {
      // The page is gone: what it left unfinished is rolled back
      for (const tx of _data.transactions.filter(t => t.db === this)) tx._abort(null);
      this.close();
    } });
  }
  get name(): string { return this._data.name; }
  get version(): number { return this._version; }
  get objectStoreNames(): string[] { return nameList([...this._data.stores.keys()]); }

  #upgrading(method: string): PageTransaction {
    const tx = this._upgrade;
    if (!tx) throw error('InvalidStateError', `Failed to execute '${method}' on 'IDBDatabase': The database is not running a version change transaction.`);
    if (tx._state !== 'active') throw error('TransactionInactiveError', `Failed to execute '${method}' on 'IDBDatabase': The transaction is not active.`);
    return tx;
  }

  createObjectStore(name: string, options: { keyPath?: any; autoIncrement?: boolean } | null = {}): PageObjectStore {
    const tx = this.#upgrading('createObjectStore');
    const keyPath = checkPath(options?.keyPath);
    name = String(name);
    if (this._data.stores.has(name)) throw error('ConstraintError', `Failed to execute 'createObjectStore' on 'IDBDatabase': An object store with the specified name already exists.`);
    const autoIncrement = !!options?.autoIncrement;
    if (autoIncrement && (keyPath === '' || Array.isArray(keyPath))) throw error('InvalidAccessError', "Failed to execute 'createObjectStore' on 'IDBDatabase': The autoIncrement option was set but the keyPath option was empty or an array.");
    this._data.stores.set(name, new StoreData(name, keyPath, autoIncrement));
    tx._undo.push(() => { this._data.stores.delete(name); });
    return tx.objectStore(name);
  }

  deleteObjectStore(name: string): void {
    const tx = this.#upgrading('deleteObjectStore');
    const store = this._data.stores.get(String(name));
    if (!store) throw error('NotFoundError', "Failed to execute 'deleteObjectStore' on 'IDBDatabase': The specified object store was not found.");
    this._data.stores.delete(store.name);
    tx._stores.delete(store.name);
    tx._undo.push(() => { this._data.stores.set(store.name, store); });
  }

  transaction(names: string | string[], mode = 'readonly', options?: { durability?: string }): PageTransaction {
    if (this._closing) throw error('InvalidStateError', "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.");
    if (this._upgrade) throw error('InvalidStateError', "Failed to execute 'transaction' on 'IDBDatabase': A version change transaction is running.");
    const scope = [...new Set(typeof names === 'string' ? [names] : Array.from(names, String))];
    if (scope.some(n => !this._data.stores.has(n))) throw error('NotFoundError', "Failed to execute 'transaction' on 'IDBDatabase': One of the specified object stores was not found.");
    if (!scope.length) throw error('InvalidAccessError', "Failed to execute 'transaction' on 'IDBDatabase': The storeNames parameter was empty.");
    if (mode !== 'readonly' && mode !== 'readwrite') throw new TypeError(`Failed to execute 'transaction' on 'IDBDatabase': The provided value '${mode}' is not a valid enum value of type IDBTransactionMode.`);
    const tx = build(this, PageTransaction, this, scope, mode, options?.durability);
    this._data.transactions.push(tx);
    this._data.schedule();
    return tx;
  }

  close(): void { this._closing = true; this._maybeClosed(); }
  _maybeClosed(): void {
    if (!this._closing || this._closed || this._data.transactions.some(t => t.db === this)) return;
    this._closed = true;
    this._data.connections.delete(this);
    this.#release();
    for (const fn of this._data.closed.splice(0)) fn();
  }
}
handlers(PageDatabase, 'abort', 'close', 'error', 'versionchange');

// ---- Object stores, indexes, cursors

function copyOf(owner: any, value: any): any { return realmOf(owner).adoptDeep(structuredClone(value)); }
const limitOf = (n: any) => (n === undefined || n === null || Number(n) === 0 ? Infinity : Number(n) >>> 0);

// Shared by stores and indexes: `entries` in key order, for a store with its own key as `key`
abstract class Queryable {
  constructor(readonly _tx: PageTransaction) {}
  abstract _entries(range: PageKeyRange): Entry[];
  abstract _valid(): void;
  _query(run: () => any, request?: PageRequest): PageRequest { this._valid(); return this._tx._request(this, run, request); }
  get(query: any): PageRequest { const r = toRange(query, true); return this._query(() => { const e = this._entries(r)[0]; return e && copyOf(this, e.value); }); }
  getKey(query: any): PageRequest { const r = toRange(query, true); return this._query(() => { const e = this._entries(r)[0]; return e && fromKey(this, e.primary); }); }
  getAll(query?: any, count?: number): PageRequest { const r = toRange(query); return this._query(() => realmOf(this).adoptDeep(this._entries(r).slice(0, limitOf(count)).map(e => structuredClone(e.value)))); }
  getAllKeys(query?: any, count?: number): PageRequest { const r = toRange(query); return this._query(() => realmOf(this).adoptDeep(this._entries(r).slice(0, limitOf(count)).map(e => fromKey(this, e.primary)))); }
  count(query?: any): PageRequest { const r = toRange(query); return this._query(() => this._entries(r).length); }
  openCursor(query?: any, direction = 'next'): PageRequest { return this.#cursor(query, direction, true); }
  openKeyCursor(query?: any, direction = 'next'): PageRequest { return this.#cursor(query, direction, false); }
  #cursor(query: any, direction: string, withValue: boolean): PageRequest {
    if (!['next', 'nextunique', 'prev', 'prevunique'].includes(direction)) throw new TypeError(`The provided value '${direction}' is not a valid enum value of type IDBCursorDirection.`);
    const range = toRange(query);
    const cursor: PageCursor = build(this, withValue ? PageCursorWithValue : PageCursor, this, range, direction);
    const request = this._query(() => cursor._move(() => true));
    cursor._request = request;
    return request;
  }
}

export class PageObjectStore extends Queryable {
  _deleted = false;
  constructor(tx: PageTransaction, readonly _data: StoreData) { super(tx); }
  get name(): string { return this._data.name; }
  set name(v: string) {
    const { db } = this._tx;
    if (this._tx.mode !== 'versionchange') throw error('InvalidStateError', 'The transaction is not a version change transaction.');
    const [from, to] = [this._data.name, String(v)];
    if (from === to) return;
    if (db._data.stores.has(to)) throw error('ConstraintError', 'An object store with the specified name already exists.');
    const move = (a: string, b: string) => { db._data.stores.delete(a); db._data.stores.set(b, this._data); this._data.name = b; };
    move(from, to);
    this._tx._undo.push(() => move(to, from));
  }
  get keyPath(): any { return realmOf(this).adoptDeep(structuredClone(this._data.keyPath)); }
  get autoIncrement(): boolean { return this._data.autoIncrement; }
  get transaction(): PageTransaction { return this._tx; }
  get indexNames(): string[] { return nameList([...this._data.indexes.keys()]); }

  _valid(): void {
    if (this._tx.db._data.stores.get(this._data.name) !== this._data) throw error('InvalidStateError', 'The object store has been deleted.');
  }
  _entries(range: PageKeyRange): Entry[] {
    const { rows } = this._data;
    const from = range._lower === undefined ? 0 : this._data.position(range._lower);
    const out: Entry[] = [];
    for (let i = from; i < rows.length; i++) {
      const { key, value } = rows[i];
      if (inRange(range, key)) out.push({ key, primary: key, value });
      else if (range._upper !== undefined && compareKeys(key, range._upper) >= 0) break;
    }
    return out;
  }
  _writable(): void {
    this._valid();
    if (this._tx._state !== 'active') throw error('TransactionInactiveError', 'The transaction is not active.');
    if (this._tx.mode === 'readonly') throw error('ReadOnlyError', 'The transaction is read-only.');
  }

  add(value: any, key?: any): PageRequest { return this._store('add', value, key, false); }
  put(value: any, key?: any): PageRequest { return this._store('put', value, key, true); }
  _store(method: string, value: any, givenKey: any, overwrite: boolean, source: any = this): PageRequest {
    this._writable();
    const data = this._data;
    const fail = (message: string) => error('DataError', `Failed to execute '${method}' on 'IDBObjectStore': ${message}`);
    if (data.keyPath !== null && givenKey !== undefined) throw fail('The object store uses in-line keys and the key parameter was provided.');
    if (data.keyPath === null && !data.autoIncrement && givenKey === undefined) throw fail('The object store uses out-of-line keys and has no key generator and the key parameter was not provided.');
    let key = givenKey === undefined ? undefined : toKey(givenKey);
    const copy = structuredClone(value);
    if (data.keyPath !== null) {
      const found = atPath(copy, data.keyPath);
      if (found !== undefined) key = toKey(found);
      else if (!data.autoIncrement) throw fail("Evaluating the object store's key path did not yield a value.");
      else if (copy === null || typeof copy !== 'object') throw fail('A generated key could not be inserted into the value.');
    }
    return this._tx._request(source, () => {
      const before = data.nextKey;
      if (key === undefined) {
        if (before > 2 ** 53) throw error('ConstraintError', 'The key generator reached its maximum value.');
        key = data.nextKey++;
        if (data.keyPath !== null) {
          const parts = (data.keyPath as string).split('.');
          let holder = copy;
          for (const p of parts.slice(0, -1)) holder = holder[p] ??= {};
          holder[parts[parts.length - 1]] = key;
        }
      } else if (data.autoIncrement && typeof key === 'number' && key >= data.nextKey) data.nextKey = Math.floor(key) + 1;
      if (!overwrite && data.find(key)) throw error('ConstraintError', 'Key already exists in the object store.');
      for (const index of data.indexes.values()) if (index.conflicts(index.keysOf(copy), key)) throw error('ConstraintError', `Unable to add key to index '${index.name}': at least one key does not satisfy the uniqueness requirements.`);
      const undo = data.put({ key, value: copy });
      this._tx._undo.push(() => { undo(); data.nextKey = before; });
      return fromKey(this, key);
    });
  }

  delete(query: any): PageRequest {
    this._writable();
    const range = toRange(query, true);
    return this._tx._request(this, () => { for (const e of this._entries(range)) this._tx._undo.push(this._data.delete(this._data.find(e.primary)!)); return undefined; });
  }
  clear(): PageRequest {
    this._writable();
    return this._tx._request(this, () => {
      const data = this._data;
      const old = { rows: data.rows, entries: new Map([...data.indexes.values()].map(i => [i, i.entries])) };
      data.rows = [];
      for (const i of data.indexes.values()) i.entries = [];
      this._tx._undo.push(() => { data.rows = old.rows; for (const [i, entries] of old.entries) i.entries = entries; });
      return undefined;
    });
  }

  createIndex(name: string, keyPath: any, options: { unique?: boolean; multiEntry?: boolean } | null = {}): PageIndex {
    this.#upgrading('createIndex');
    name = String(name);
    if (this._data.indexes.has(name)) throw error('ConstraintError', "Failed to execute 'createIndex' on 'IDBObjectStore': An index with the specified name already exists.");
    const path = checkPath(keyPath) ?? '';
    if (Array.isArray(path) && options?.multiEntry) throw error('InvalidAccessError', "Failed to execute 'createIndex' on 'IDBObjectStore': The keyPath argument was an array and the multiEntry option is true.");
    const index = new IndexData(name, path, !!options?.unique, !!options?.multiEntry);
    this._data.indexes.set(name, index);
    this._tx._undo.push(() => { this._data.indexes.delete(name); });
    // Existing rows, in the order of requests made before
    const fill = () => { for (const row of this._data.rows) { if (index.conflicts(index.keysOf(row.value), row.key)) throw error('ConstraintError', `Unable to add key to index '${name}': at least one key does not satisfy the uniqueness requirements.`); index.add(row); } };
    try { fill(); } catch (err) { hostOf(this._tx).task(() => this._tx._abort(err)); }
    return build(this, PageIndex, this, index);
  }
  deleteIndex(name: string): void {
    this.#upgrading('deleteIndex');
    const index = this._data.indexes.get(String(name));
    if (!index) throw error('NotFoundError', "Failed to execute 'deleteIndex' on 'IDBObjectStore': The specified index was not found.");
    this._data.indexes.delete(index.name);
    this._tx._undo.push(() => { this._data.indexes.set(index.name, index); });
  }
  #upgrading(method: string): void {
    this._valid();
    if (this._tx.mode !== 'versionchange') throw error('InvalidStateError', `Failed to execute '${method}' on 'IDBObjectStore': The database is not running a version change transaction.`);
    if (this._tx._state !== 'active') throw error('TransactionInactiveError', 'The transaction is not active.');
  }
  #indexes = new Map<IndexData, PageIndex>();
  index(name: string): PageIndex {
    if (this._tx._state === 'finished') throw error('InvalidStateError', "Failed to execute 'index' on 'IDBObjectStore': The transaction has finished.");
    const data = this._data.indexes.get(String(name));
    if (!data) throw error('NotFoundError', "Failed to execute 'index' on 'IDBObjectStore': The specified index was not found.");
    let index = this.#indexes.get(data);
    if (!index) this.#indexes.set(data, (index = build(this, PageIndex, this, data)));
    return index;
  }
}

export class PageIndex extends Queryable {
  constructor(readonly objectStore: PageObjectStore, readonly _data: IndexData) { super(objectStore._tx); }
  get name(): string { return this._data.name; }
  get keyPath(): any { return realmOf(this).adoptDeep(structuredClone(this._data.keyPath)); }
  get unique(): boolean { return this._data.unique; }
  get multiEntry(): boolean { return this._data.multiEntry; }
  _valid(): void {
    this.objectStore._valid();
    if (this.objectStore._data.indexes.get(this._data.name) !== this._data) throw error('InvalidStateError', 'The index has been deleted.');
  }
  _entries(range: PageKeyRange): Entry[] {
    const { entries } = this._data;
    const from = range._lower === undefined ? 0 : lowerIndex(entries, e => compareKeys(e.key, range._lower!) < 0);
    const out: Entry[] = [];
    for (let i = from; i < entries.length; i++) {
      const { key, primary } = entries[i];
      if (inRange(range, key)) out.push({ key, primary, value: this.objectStore._data.find(primary)!.value });
      else if (range._upper !== undefined && compareKeys(key, range._upper) >= 0) break;
    }
    return out;
  }
}

export class PageCursor {
  _request!: PageRequest;
  _at: Entry | null = null;
  _moving = true;
  constructor(readonly source: Queryable, readonly _range: PageKeyRange, readonly direction: string) {}
  get request(): PageRequest { return this._request; }
  get key(): any { return this._at ? fromKey(this, this._at.key) : undefined; }
  get primaryKey(): any { return this._at ? fromKey(this, this._at.primary) : undefined; }
  get _store(): PageObjectStore { return this.source instanceof PageIndex ? this.source.objectStore : this.source as PageObjectStore; }

  // Next entry in the cursor's direction, among those `accept` allows; the request's result
  _move(accept: (e: Entry) => boolean, steps = 1): this | null {
    const back = this.direction.startsWith('prev');
    const unique = this.direction.endsWith('unique');
    const order = (a: Entry, b: Entry) => (compareKeys(a.key, b.key) || compareKeys(a.primary, b.primary)) * (back ? -1 : 1);
    let entries = this.source._entries(this._range);
    // Of several entries with one key, a unique cursor stops at the first in key order
    if (unique) entries = entries.filter((e, i) => !i || compareKeys(entries[i - 1].key, e.key) !== 0);
    if (back) entries.reverse();
    let i = this._at ? entries.findIndex(e => (unique ? compareKeys(e.key, this._at!.key) * (back ? -1 : 1) : order(e, this._at!)) > 0) : 0;
    if (i >= 0) { i += steps - 1; while (i < entries.length && !accept(entries[i])) i++; }
    this._at = i >= 0 ? entries[i] ?? null : null;
    this._moving = false;
    return this._at ? this : null;
  }
  #next(accept: (e: Entry) => boolean, steps?: number): void {
    if (this._moving || !this._at) throw error('InvalidStateError', 'The cursor is being iterated or has iterated past its end.');
    this.source._valid();
    this.source._tx._request(this.source, () => this._move(accept, steps), this._request);
    this._moving = true;
  }
  advance(count: number): void { if (!(Number(count) >= 1)) throw new TypeError("Failed to execute 'advance' on 'IDBCursor': A count argument with value 0 (zero) was supplied, must be greater than 0."); this.#next(() => true, Number(count) >>> 0); }
  continue(key?: any): void {
    if (key === undefined) { this.#next(() => true); return; }
    const k = toKey(key);
    const sign = this.direction.startsWith('prev') ? -1 : 1;
    if (this._at && compareKeys(k, this._at.key) * sign <= 0) throw error('DataError', "Failed to execute 'continue' on 'IDBCursor': The parameter is not beyond this cursor's position.");
    this.#next(e => compareKeys(e.key, k) * sign >= 0);
  }
  continuePrimaryKey(key: any, primary: any): void {
    const [k, p] = [toKey(key), toKey(primary)];
    const sign = this.direction.startsWith('prev') ? -1 : 1;
    if (!(this.source instanceof PageIndex) || this.direction.endsWith('unique')) throw error('InvalidAccessError', "Failed to execute 'continuePrimaryKey' on 'IDBCursor'.");
    this.#next(e => (compareKeys(e.key, k) || compareKeys(e.primary, p)) * sign >= 0);
  }
  update(value: any): PageRequest {
    const store = this._store;
    store._writable();
    if (this._moving || !this._at || !(this instanceof PageCursorWithValue)) throw error('InvalidStateError', 'The cursor is being iterated or has iterated past its end.');
    const { primary } = this._at;
    if (store._data.keyPath !== null) {
      const key = atPath(value, store._data.keyPath);
      if (key === undefined || compareKeys(toKey(key), primary)) throw error('DataError', "Failed to execute 'update' on 'IDBCursor': The effective object store of this cursor uses in-line keys and evaluating the key path of the value parameter results in a different value than the cursor's effective key.");
      return store._store('update', value, undefined, true, this);
    }
    return store._store('update', value, primary instanceof Uint8Array ? primary : primary, true, this);
  }
  delete(): PageRequest {
    if (this._moving || !this._at) throw error('InvalidStateError', 'The cursor is being iterated or has iterated past its end.');
    const { primary } = this._at;
    return this._store.delete(primary);
  }
}
export class PageCursorWithValue extends PageCursor {
  #value: { at: Entry; value: any } | null = null;
  get value(): any {
    if (!this._at) return undefined;
    if (this.#value?.at !== this._at) this.#value = { at: this._at, value: copyOf(this, this._at.value) };
    return this.#value.value;
  }
}

// ---- Factory

export class PageIDBFactory {
  cmp(a: any, b: any): number { return compareKeys(toKey(a), toKey(b)); }

  async databases(): Promise<Array<{ name: string; version: number }>> {
    return [...databasesOf(hostOf(this)).values()].filter(d => d.version).map(d => ({ name: d.name, version: d.version }));
  }

  open(name: string, version?: number): PageOpenRequest {
    if (version !== undefined && !(Number(version) >= 1 && Number(version) <= Number.MAX_SAFE_INTEGER)) throw new TypeError("Failed to execute 'open' on 'IDBFactory': The version provided must not be 0.");
    const request = build(this, PageOpenRequest);
    this.#enqueue(String(name), request, async data => {
      const wanted = version === undefined ? data.version || 1 : Math.floor(Number(version));
      if (wanted < data.version) throw error('VersionError', `The requested version (${wanted}) is less than the existing version (${data.version}).`);
      if (wanted > data.version) return this.#upgrade(data, wanted, request);
      return build(this, PageDatabase, data, data.version);
    }, db => db);
    return request;
  }

  deleteDatabase(name: string): PageOpenRequest {
    const request = build(this, PageOpenRequest);
    this.#enqueue(String(name), request, async data => {
      const old = data.version;
      await this.#closeOthers(data, null, request);
      databasesOf(hostOf(this)).delete(data.name);
      data.stores.clear();
      data.version = 0;
      return old;
    }, () => undefined, true);
    return request;
  }

  #enqueue(name: string, request: PageOpenRequest, work: (data: DatabaseData) => Promise<any>, result: (v: any) => any, deleting = false): void {
    const host = hostOf(this);
    const databases = databasesOf(host);
    let data = databases.get(name);
    if (!data) databases.set(name, (data = new DatabaseData(name)));
    const own = data;
    const run = async () => {
      let outcome: { value?: any; error?: any };
      // A database deleted while this waited is a new, empty one now
      if (!databases.has(name) && !deleting) databases.set(name, own);
      try { outcome = { value: await work(own) }; } catch (err) { outcome = { error: err }; }
      if (!own.version && !own.connections.size && databases.get(name) === own) databases.delete(name);
      await new Promise<void>(done => {
        if (host.disposed) { done(); return; }
        host.task(() => {
          request._state = 'done';
          request.transaction = null;
          if ('error' in outcome) {
            request._result = undefined;
            request._error = realmOf(this).adopt(outcome.error);
            emit(request, 'error', { bubbles: true, cancelable: true });
          } else {
            request._result = result(outcome.value);
            emit(request, 'success', deleting ? { oldVersion: outcome.value, newVersion: null } : {});
          }
          done();
        });
      });
    };
    const turn = own.queue.then(run);
    own.queue = turn.catch(() => {});
    void host.track(turn);
  }

  // Asks the other connections to close, and waits until they have
  async #closeOthers(data: DatabaseData, version: number | null, request: PageOpenRequest): Promise<void> {
    const open = () => [...data.connections].filter(c => !c._closing);
    const fire = (target: PageEventTarget, type: string) => new Promise<void>(r => {
      const host = hostOf(target);
      if (host.disposed) r(); else host.task(() => { emit(target, type, { oldVersion: data.version, newVersion: version }); r(); });
    });
    for (const c of open()) await fire(c, 'versionchange');
    if (data.connections.size) await fire(request, 'blocked');
    while (data.connections.size) await new Promise<void>(r => { data.closed.push(r); });
  }

  async #upgrade(data: DatabaseData, version: number, request: PageOpenRequest): Promise<PageDatabase> {
    await this.#closeOthers(data, version, request);
    const old = data.version;
    data.version = version;
    const db = build(this, PageDatabase, data, version);
    const tx = build(this, PageTransaction, db, [], 'versionchange');
    tx._undo.push(() => { data.version = old; });
    db._upgrade = tx;
    data.transactions.push(tx);
    tx._started = true;
    hostOf(this).task(() => {
      request._state = 'done';
      request._result = db;
      request.transaction = tx;
      const event = emit(request, 'upgradeneeded', { oldVersion: old, newVersion: version });
      if (event.__threw) tx._abort(error('AbortError', 'An exception was thrown in the upgradeneeded handler.'));
      else tx._start();
    });
    await tx._finished;
    db._upgrade = null;
    if (!tx._ok) { db.close(); throw error('AbortError', 'The operation was aborted.'); }
    if (db._closing) throw error('AbortError', 'The connection was closed.');
    return db;
  }
}

for (const [Class, name] of [
  [PageIDBFactory, 'IDBFactory'], [PageDatabase, 'IDBDatabase'], [PageTransaction, 'IDBTransaction'], [PageObjectStore, 'IDBObjectStore'], [PageIndex, 'IDBIndex'],
  [PageRequest, 'IDBRequest'], [PageOpenRequest, 'IDBOpenDBRequest'], [PageCursor, 'IDBCursor'], [PageCursorWithValue, 'IDBCursorWithValue'], [PageKeyRange, 'IDBKeyRange'],
] as Array<[Function, string]>) nameApiClass(Class, name, true);
export const IDB_CLASSES = { IDBFactory: PageIDBFactory, IDBDatabase: PageDatabase, IDBTransaction: PageTransaction, IDBObjectStore: PageObjectStore, IDBIndex: PageIndex, IDBRequest: PageRequest, IDBOpenDBRequest: PageOpenRequest, IDBCursor: PageCursor, IDBCursorWithValue: PageCursorWithValue, IDBKeyRange: PageKeyRange };
