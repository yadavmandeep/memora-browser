import { REALM } from '../dom/node.js';
import { PageEventTarget, emit, handlers, hostOf, type PageHost } from './page-host.js';

// postMessage between contexts: MessageChannel, BroadcastChannel and the copying of what is sent

type Realm = { host: PageHost; adoptDeep<T>(value: T): T; adopt<T>(value: T): T; build<T>(Class: any, args: any[]): T };
const realmOf = (o: any): Realm => o[REALM];

export interface Message { copy: any; ports: PortCore[]; places: Array<{ path: PropertyKey[]; index: number }> }

// One end of a channel; survives being transferred to another context, unlike the MessagePort object in front of it
class PortCore {
  other!: PortCore;
  owner: PageMessagePort | null = null;
  queue: Message[] = [];
  started = false;
  closed = false;

  receive(message: Message): void {
    if (this.closed) return;
    this.queue.push(message);
    this.flush();
  }
  flush(): void {
    const { owner } = this;
    if (!owner || !this.started) return;
    for (const message of this.queue.splice(0)) hostOf(owner).task(() => { if (this.owner === owner && !this.closed) deliver(owner, message); });
  }
}

export function deliver(target: PageEventTarget, message: Message, more: Record<string, any> = {}): void {
  const { data, ports } = open(message, realmOf(target));
  emit(target, 'message', { data, origin: '', lastEventId: '', source: null, ports, ...more });
}

export class PageMessagePort extends PageEventTarget {
  #core: PortCore | null;
  #handler: any = null;
  constructor(core?: PortCore) {
    super();
    if (!(core instanceof PortCore)) throw new TypeError("Failed to construct 'MessagePort': Illegal constructor");
    this.#core = core;
    core.owner = this;
  }
  static core(port: PageMessagePort): PortCore | null { return port.#core; }
  // The port moves elsewhere: this object is unusable from now on
  static detach(port: PageMessagePort): PortCore {
    const core = port.#core;
    if (!core) throw new DOMException('A MessagePort could not be cloned because it was already transferred.', 'DataCloneError');
    port.#core = null;
    core.owner = null;
    core.started = false;
    return core;
  }
  get onmessage(): any { return this.#handler; }
  set onmessage(fn: any) { this.#handler = typeof fn === 'function' ? fn : null; if (this.#handler) this.start(); }
  postMessage(message: any, transfer?: any): void {
    required(arguments.length, 'postMessage', 'MessagePort');
    if (this.#core && listed(transfer).includes(this)) throw new DOMException("Failed to execute 'postMessage' on 'MessagePort': Port at index 0 contains the source port.", 'DataCloneError');
    const core = this.#core;
    const sent = pack(message, transfer);
    core?.other.receive(sent);
  }
  start(): void { const core = this.#core; if (core && !core.started) { core.started = true; core.flush(); } }
  close(): void { if (this.#core) this.#core.closed = this.#core.other.closed = true; }
}
handlers(PageMessagePort, 'messageerror', 'close');

export class PageMessageChannel {
  readonly port1: PageMessagePort;
  readonly port2: PageMessagePort;
  constructor() {
    const a = new PortCore();
    const b = new PortCore();
    a.other = b;
    b.other = a;
    this.port1 = realmOf(this).build(PageMessagePort, [a]);
    this.port2 = realmOf(this).build(PageMessagePort, [b]);
  }
}

// ---- Copying

const listed = (transfer: any): any[] => (Array.isArray(transfer) ? transfer : Array.isArray(transfer?.transfer) ? transfer.transfer : []);
// The second argument of window.postMessage()
export function targetUrl(origin: string): string {
  try { return new URL(origin).href; } catch { throw new DOMException(`Failed to execute 'postMessage' on 'Window': Invalid target origin '${origin}' in a call to 'postMessage'.`, 'SyntaxError'); }
}
export function required(given: number, name: string, on: string): void {
  if (!given) throw new TypeError(`Failed to execute '${name}' on '${on}': 1 argument required, but only 0 present.`);
}

const isPort = (v: any): v is PageMessagePort => v instanceof PageMessagePort;
const PLACEHOLDER = 'orbis-port';

// structuredClone, with MessagePorts in the transfer list (structuredClone knows only Node's own)
export function pack(message: any, transfer?: any): Message {
  // A list, or { transfer }
  if (typeof transfer?.[Symbol.iterator] !== 'function') transfer = transfer?.transfer;
  if (transfer === null || (transfer !== undefined && typeof transfer[Symbol.iterator] !== 'function')) throw new TypeError("Failed to execute 'postMessage': The provided value cannot be converted to a sequence.");
  const list: any[] = [...(transfer ?? [])];
  const ports = list.filter(isPort);
  if (!ports.length) return { copy: structuredClone(message, { transfer: list }), ports: [], places: [] };
  const places: Message['places'] = [];
  const holders: Array<[any, PropertyKey, any]> = [];
  const seen = new Set<unknown>();
  const walk = (v: any, path: PropertyKey[]) => {
    if (v === null || typeof v !== 'object' || seen.has(v) || ArrayBuffer.isView(v)) return;
    seen.add(v);
    for (const key of Object.keys(v)) {
      const child = v[key];
      if (!isPort(child)) { walk(child, [...path, key]); continue; }
      const index = ports.indexOf(child);
      if (index < 0) throw new DOMException('A MessagePort could not be cloned because it was not transferred.', 'DataCloneError');
      places.push({ path: [...path, key], index });
      holders.push([v, key, child]);
    }
  };
  if (isPort(message)) { places.push({ path: [], index: ports.indexOf(message) }); message = null; } else walk(message, []);
  let copy: any;
  try {
    for (const [holder, key] of holders) holder[key] = PLACEHOLDER;
    copy = structuredClone(message, { transfer: list.filter(t => !isPort(t)) });
  } finally {
    for (const [holder, key, port] of holders) holder[key] = port;
  }
  return { copy, ports: ports.map(p => PageMessagePort.detach(p)), places };
}

export function open(message: Message, realm: Realm): { data: any; ports: PageMessagePort[] } {
  const ports = message.ports.map(core => realm.build<PageMessagePort>(PageMessagePort, [core]));
  let data = realm.adoptDeep(message.copy);
  for (const { path, index } of message.places) {
    if (!path.length) { data = ports[index]; continue; }
    let holder: any = data;
    for (const key of path.slice(0, -1)) holder = holder[key];
    holder[path[path.length - 1]] = ports[index];
  }
  return { data, ports: realm.adopt([...ports]) };
}

// ---- BroadcastChannel: between the pages and workers of a browser context, per origin

const channels = new WeakMap<object, Map<string, Set<PageBroadcastChannel>>>();

export class PageBroadcastChannel extends PageEventTarget {
  readonly name: string;
  #members: Set<PageBroadcastChannel>;
  #release: () => void;
  #closed = false;
  constructor(name: string) {
    super();
    if (!arguments.length) throw new TypeError("Failed to construct 'BroadcastChannel': 1 argument required, but only 0 present.");
    const host = hostOf(this);
    this.name = String(name);
    let byName = channels.get(host.storageKey);
    if (!byName) channels.set(host.storageKey, (byName = new Map()));
    const key = `${host.origin} ${this.name}`;
    this.#members = byName.get(key) ?? new Set();
    byName.set(key, this.#members);
    this.#members.add(this);
    this.#release = host.own({ dispose: () => this.close() });
  }
  postMessage(message: any): void {
    required(arguments.length, 'postMessage', 'BroadcastChannel');
    if (this.#closed) throw new DOMException("Failed to execute 'postMessage' on 'BroadcastChannel': Channel is closed", 'InvalidStateError');
    const packed = pack(message);
    const origin = hostOf(this).origin;
    for (const other of this.#members) {
      if (other === this) continue;
      const copy = { ...packed, copy: structuredClone(packed.copy) };
      hostOf(other).task(() => { if (!other.#closed) deliver(other, copy, { origin }); });
    }
  }
  close(): void { this.#closed = true; this.#members.delete(this); this.#release(); }
}
handlers(PageBroadcastChannel, 'message', 'messageerror');
