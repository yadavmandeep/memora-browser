import vm from 'node:vm';

// window.history and window.location of a page, and self.location of a worker. Written as page code: objects and classes
// belong to the page. What they do is up to the bridge (v8-sandbox.ts)

export type LocationPart = 'protocol' | 'host' | 'hostname' | 'port' | 'pathname' | 'search';
export interface HistoryBridge {
  // The bridge of a location or history object of any page
  find(object: unknown): HistoryBridge | undefined;
  own(object: object): void;
  url(): string;
  read(part: LocationPart | 'origin' | 'hash'): string;
  // `what`: for the message of an error
  navigate(url: string, what: string, replace: boolean): void;
  write(part: LocationPart | 'hash', value: string): void;
  reload(): void;
  ancestors(): string[];
  // Throws unless the document is the one the tab shows
  active(): void;
  length(): number;
  state(): any;
  scroll(mode?: 'auto' | 'manual'): string;
  change(state: any, url: string | null, replace: boolean): void;
  go(delta: number): void;
}

// Part of the boot script of a page (v8-sandbox.ts). Runs when the page first asks for one of them
export const PAGE_HISTORY = `(h) => {
  const g = globalThis;
  const wanted = (n, given, name, on) => { if (given < n) throw new TypeError("Failed to execute '" + name + "' on '" + on + "': " + n + ' argument' + (n > 1 ? 's' : '') + ' required, but only ' + given + ' present.'); };
  const illegal = () => new TypeError('Illegal invocation');
  const expose = (Class, name, members) => {
    Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: name, configurable: true });
    for (const key of members || []) Object.defineProperty(Class.prototype, key, { enumerable: true });
  };
  let making = false;
  const make = (Class) => { making = true; try { return new Class(); } finally { making = false; } };

  // ---- Location: its members are its own, and cannot be redefined
  class Location { constructor() { if (!making) throw new TypeError("Failed to construct 'Location': Illegal constructor"); } }
  expose(Location, 'Location');
  const location = make(Location);
  // Also those of a same-origin frame, whose functions may be called on this page's objects
  const of = (o) => h.find(o) || (() => { throw illegal(); })();
  const lists = new WeakMap();
  const parts = {
    get ancestorOrigins() { const found = of(this).ancestors(); if (!lists.has(found)) lists.set(found, originList(found)); return lists.get(found); },
    get href() { return of(this).url(); },
    set href(v) { of(this).navigate(\`\${v}\`, "set the 'href' property on", false); },
    get origin() { return of(this).read('origin'); },
    get protocol() { return of(this).read('protocol'); },
    set protocol(v) { of(this).write('protocol', \`\${v}\`); },
    get host() { return of(this).read('host'); },
    set host(v) { of(this).write('host', \`\${v}\`); },
    get hostname() { return of(this).read('hostname'); },
    set hostname(v) { of(this).write('hostname', \`\${v}\`); },
    get port() { return of(this).read('port'); },
    set port(v) { of(this).write('port', \`\${v}\`); },
    get pathname() { return of(this).read('pathname'); },
    set pathname(v) { of(this).write('pathname', \`\${v}\`); },
    get search() { return of(this).read('search'); },
    set search(v) { of(this).write('search', \`\${v}\`); },
    get hash() { return of(this).read('hash'); },
    set hash(v) { of(this).write('hash', \`\${v}\`); },
    assign(url) { const h = of(this); wanted(1, arguments.length, 'assign', 'Location'); h.navigate(\`\${url}\`, "execute 'assign' on", false); },
    reload() { of(this).reload(); },
    replace(url) { const h = of(this); wanted(1, arguments.length, 'replace', 'Location'); h.navigate(\`\${url}\`, "execute 'replace' on", true); },
    toString() { return of(this).url(); },
  };
  const own = Object.getOwnPropertyDescriptors(parts);
  for (const key in own) { own[key].configurable = false; if ('writable' in own[key]) own[key].writable = false; }
  own.valueOf = { value: Object.prototype.valueOf, writable: false, configurable: false, enumerable: false };
  own[Symbol.toPrimitive] = { value: undefined, writable: false, configurable: false, enumerable: false };
  Object.defineProperties(location, own);
  h.own(location);

  const originList = (items) => {
    const list = Object.create((g.DOMStringList || Object).prototype);
    items.forEach((v, i) => Object.defineProperty(list, i, { value: v, enumerable: true }));
    if (!g.DOMStringList) Object.defineProperty(list, Symbol.toStringTag, { value: 'DOMStringList' });
    return Object.defineProperties(list, {
      length: { value: items.length }, item: { value: function item(i) { return items[i >>> 0] ?? null; } }, contains: { value: function contains(v) { return items.includes(String(v)); } },
      [Symbol.iterator]: { value: Array.prototype[Symbol.iterator] },
    });
  };

  // ---- History
  const active = (o) => { const h = of(o); h.active(); return h; };
  const change = (h, given, name, state, url, replace) => {
    wanted(2, given, name, 'History');
    h.change(state, url === undefined || url === null ? null : \`\${url}\`, replace);
  };
  class History {
    constructor() { if (!making) throw new TypeError("Failed to construct 'History': Illegal constructor"); }
    get length() { return active(this).length(); }
    get scrollRestoration() { return active(this).scroll(); }
    set scrollRestoration(v) { const h = active(this); v = \`\${v}\`; if (v === 'auto' || v === 'manual') h.scroll(v); }
    get state() { return active(this).state(); }
    back() { active(this).go(-1); }
    forward() { active(this).go(1); }
    go(delta) { active(this).go(delta | 0); }
    pushState(state, unused, url) { change(active(this), arguments.length, 'pushState', state, url, false); }
    replaceState(state, unused, url) { change(active(this), arguments.length, 'replaceState', state, url, true); }
  }
  for (const key of ['go', 'pushState', 'replaceState']) Object.defineProperty(History.prototype[key], 'length', { value: key === 'go' ? 0 : 2, configurable: true });
  expose(History, 'History', ['length', 'scrollRestoration', 'state', 'back', 'forward', 'go', 'pushState', 'replaceState']);
  const history = make(History);
  h.own(history);

  return {
    location,
    history,
    Location,
    History,
    // The document moved to another of its entries, or to a place in itself
    moved(state, from, to, trusted) {
      const pop = new PopStateEvent('popstate', { state });
      trusted(pop);
      g.dispatchEvent(pop);
      if (from !== to && from.split('#')[0] === to.split('#')[0]) return () => {
        const event = new HashChangeEvent('hashchange', { oldURL: from, newURL: to });
        trusted(event);
        g.dispatchEvent(event);
      };
    },
  };
}`;

const WORKER_SCRIPT = new vm.Script(`(h) => {
  const g = globalThis;
  let making = true;
  class WorkerLocation {
    constructor() { if (!making) throw new TypeError("Failed to construct 'WorkerLocation': Illegal constructor"); }
    get href() { return of(this).url(); }
    toString() { return of(this).url(); }
  }
  const of = (o) => { if (o !== location) throw new TypeError('Illegal invocation'); return h; };
  const { prototype } = WorkerLocation;
  for (const key of ['origin', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
    Object.defineProperty(prototype, key, Object.getOwnPropertyDescriptor({ get [key]() { return of(this).read(key); } }, key));
  }
  for (const key of ['href', 'toString']) Object.defineProperty(prototype, key, { enumerable: true });
  Object.defineProperty(prototype, Symbol.toStringTag, { value: 'WorkerLocation', configurable: true });
  Object.defineProperty(g, 'WorkerLocation', { value: WorkerLocation, writable: true, configurable: true, enumerable: false });
  const location = new WorkerLocation();
  making = false;
  return { location };
}`, { filename: 'orbis-worker-location.js' });

const owners = new WeakMap<object, HistoryBridge>();
export interface HistoryObjects {
  location: any;
  // Of a page only
  history?: any;
  Location?: any;
  History?: any;
  // Fires "popstate"; returns what fires "hashchange" when only the fragment is another one
  moved(state: any, from: string, to: string, trusted: (event: any) => void): (() => void) | undefined;
}
export function installHistory(context: vm.Context, bridge: Omit<HistoryBridge, 'find' | 'own'>, page?: (bridge: HistoryBridge) => HistoryObjects): HistoryObjects {
  const own: HistoryBridge = { ...bridge, find: o => (o !== null && typeof o === 'object' ? owners.get(o) : undefined), own: o => { owners.set(o, own); } };
  return page ? page(own) : WORKER_SCRIPT.runInContext(context)(own);
}

const SPECIAL = /^(https?|file|ftp|wss?):$/;
// Whether a script may give the document this address (HTML Standard, "can have its URL rewritten")
export function canRewrite(from: URL, to: URL): boolean {
  if (from.protocol !== to.protocol || from.username !== to.username || from.password !== to.password || from.host !== to.host) return false;
  if (/^https?:$/.test(to.protocol)) return true;
  if (from.pathname !== to.pathname) return false;
  return to.protocol === 'file:' || from.search === to.search;
}

// location.protocol = "https": the new address, null when nothing changes
export function withPart(url: URL, part: LocationPart, value: string): URL | null {
  const to = new URL(url);
  if (part === 'protocol') {
    const scheme = /^[a-z][a-z\d+.-]*(?=:|$)/i.exec(value.replace(/[\t\n\r]/g, ''))?.[0];
    if (!scheme) throw new DOMException(`Failed to set the 'protocol' property on 'Location': '${value}' is an invalid protocol.`, 'SyntaxError');
    to.protocol = scheme;
    return /^https?:$/.test(to.protocol) ? to : null;
  }
  // about:blank, data:...
  if (!SPECIAL.test(url.protocol) && !url.pathname.startsWith('/')) return null;
  to[part] = value;
  return to;
}
