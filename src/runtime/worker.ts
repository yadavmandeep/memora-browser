import { PageEventTarget, emit, handlers, hostOf, originOf, type PageHost, type WorkerKind, type WorkerSandbox } from './page-host.js';
import { PageMessageChannel, PageMessagePort, deliver, open, pack, type Message } from './messaging.js';
import { inlineText } from '../network/local-urls.js';
import { ENGINE } from '../network/cors.js';
import { REALM } from '../dom/node.js';

// Web workers. Each has a JS context of its own, without DOM, that shares the page's thread: messages, timers and
// requests work as in a browser, but a long computation in a worker does hold up its page.

// Restarts to load scripts importScripts() asked for (see runClassicWorker)
const MAX_RESTARTS = 50;

const scriptUrl = (what: string, url: any, host: PageHost): string => {
  let href: string;
  try { href = new URL(String(url), host.url()).href; } catch { throw new DOMException(`Failed to construct '${what}': '${url}' is not a valid URL.`, 'SyntaxError'); }
  if (!/^(blob|data):/i.test(href) && originOf(href) !== host.origin) throw new DOMException(`Failed to construct '${what}': Script at '${href}' cannot be accessed from origin '${host.origin}'.`, 'SecurityError');
  return href;
};

export async function fetchSource(host: PageHost, url: string): Promise<string> {
  const own = await inlineText(url);
  if (own !== null) return own;
  const resp = await host.fetch(url, { credentials: 'include', [ENGINE]: { unchecked: true } });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.text();
}

class MissingScripts extends Error { constructor(readonly urls: string[]) { super('importScripts'); } }

// importScripts() is synchronous, and a request cannot be here. Scripts named literally are fetched before the worker
// runs. When it asks for another one, that one is fetched and the worker starts over in a new context; messages it sent
// until then are dropped, and nothing else outside the worker can have noticed it
export async function startWorker(host: PageHost, url: string, name: string, kind: WorkerKind, type: string | undefined, setup: (sandbox: WorkerSandbox) => void, source?: string): Promise<WorkerSandbox> {
  const module = type === 'module';
  source ??= await fetchSource(host, url);
  const scripts = new Map<string, string>();
  const load = async (urls: string[]) => {
    await Promise.all(urls.filter(u => !scripts.has(u)).map(async u => {
      const code = await fetchSource(host, u).catch((err: any) => { throw new DOMException(`Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at '${u}' failed to load (${err?.message || err}).`, 'NetworkError'); });
      scripts.set(u, code);
      await load(literalImports(code, u));
    }));
  };
  // A literal that turns out not to be needed may fail
  if (!module) await load(literalImports(source, url)).catch(() => {});
  for (let attempt = 0; ; attempt++) {
    if (host.disposed) throw new Error('The page was unloaded');
    const sandbox = host.createWorker(url, name, kind);
    const missing: { error?: MissingScripts } = {};
    setup(sandbox);
    sandbox.globals.importScripts = (...args: any[]) => {
      if (module) throw new TypeError("Failed to execute 'importScripts' on 'WorkerGlobalScope': Module scripts don't support importScripts().");
      const urls = args.map(a => new URL(String(a), url).href);
      const absent = urls.filter(u => !scripts.has(u));
      if (absent.length) throw (missing.error = new MissingScripts(absent));
      for (const u of urls) sandbox.runClassic(scripts.get(u)!, u);
    };
    if (module) {
      // A service worker runs the source it was installed with
      try { await sandbox.loadModule(url, kind === 'service' || /^(blob|data):/i.test(url) ? source : undefined); } catch (err) { sandbox.onError?.(String((err as any)?.message ?? err), err); }
      return sandbox;
    }
    let failure: { error: unknown } | undefined;
    try { sandbox.runClassic(source, url); } catch (error) { failure = { error }; }
    if (missing.error && attempt < MAX_RESTARTS) {
      sandbox.dispose();
      await load(missing.error.urls);
      continue;
    }
    if (failure) sandbox.onError?.(String((failure.error as any)?.message ?? failure.error), failure.error);
    return sandbox;
  }
}

const literalImports = (code: string, base: string): string[] =>
  [...code.matchAll(/\bimportScripts\s*\(([^)]*)\)/g)].flatMap(([, args]) => [...args.matchAll(/(["'`])((?:(?!\1)[^\\$])+)\1/g)].flatMap(([, , spec]) => { try { return [new URL(spec, base).href]; } catch { return []; } }));

// Global object members of a worker, as seen from inside
function installScope(sandbox: WorkerSandbox, name: string, close: () => void): any {
  const g = sandbox.globals;
  g.name = name;
  g.close = close;
  return g;
}

// Errors of a worker are reported to its creator, and by default to the page's console
function reportTo(target: PageEventTarget, url: string, message: string, err: any): void {
  const host = hostOf(target);
  host.run(() => {
    const event = emit(target, 'error', { message: `Uncaught ${err?.name && !message.startsWith(err.name) ? `${err.name}: ` : ''}${message}`, filename: url, lineno: 0, colno: 0, error: null, cancelable: true });
    if (!event.defaultPrevented) host.log('error', `[worker ${url}] ${err?.stack || message}`);
  });
}

export class PageWorker extends PageEventTarget {
  #sandbox: WorkerSandbox | null = null;
  #queue: Message[] | null = [];
  #terminated = false;
  #release: () => void;

  constructor(url: string | URL, options?: { type?: string; name?: string }) {
    super();
    const host = hostOf(this);
    const href = scriptUrl('Worker', url, host);
    this.#release = host.own({ dispose: () => this.terminate() });
    const name = String(options?.name ?? '');
    const setup = (sandbox: WorkerSandbox) => {
      this.#sandbox = sandbox;
      const outbox: Message[] = [];
      const g = installScope(sandbox, name, () => { setImmediate(() => this.terminate()); });
      g.postMessage = (message: any, transfer?: any) => {
        const packed = pack(message, transfer);
        if (this.#queue) outbox.push(packed); else this.#receive(packed);
      };
      (sandbox as any).__outbox = outbox;
      sandbox.onError = (message, err) => reportTo(this, href, message, err);
    };
    const start = startWorker(host, href, name, 'worker', options?.type, setup).then(sandbox => {
      if (this.#terminated) { sandbox.dispose(); return; }
      const queue = this.#queue!;
      this.#queue = null;
      for (const m of (sandbox as any).__outbox) this.#receive(m);
      for (const m of queue) this.#send(m);
    });
    void host.track(start.catch(err => { if (!this.#terminated) reportTo(this, href, String(err?.message ?? err), err); }));
  }

  #receive(message: Message): void { hostOf(this).task(() => { if (!this.#terminated) deliver(this, message); }); }

  #send(message: Message): void {
    const sandbox = this.#sandbox!;
    sandbox.realm.host.task(() => deliverToScope(sandbox, 'message', message));
  }

  postMessage(message: any, transfer?: any): void {
    const packed = pack(message, transfer);
    if (this.#terminated) return;
    if (this.#queue) this.#queue.push(packed); else this.#send(packed);
  }

  terminate(): void {
    if (this.#terminated) return;
    this.#terminated = true;
    this.#sandbox?.dispose();
    this.#release();
  }
}
handlers(PageWorker, 'message', 'messageerror', 'error');

// Fires an event at a worker's global object
export function fireScope(sandbox: WorkerSandbox, type: string, init: Record<string, any>): any {
  const g = sandbox.globalThis;
  const { messageEvent } = sandbox.realm as any;
  const message = messageEvent && 'ports' in init && !('waitUntil' in init);
  const event: any = message ? messageEvent(type, init) : {
    type, target: g, currentTarget: g, bubbles: false, cancelable: false, defaultPrevented: false, isTrusted: true, timeStamp: Date.now(),
    preventDefault() { event.defaultPrevented = true; }, stopPropagation() {}, stopImmediatePropagation() { event.__immediateStopped = true; }, ...init,
  };
  if (!message) sandbox.realm.adopt(event);
  sandbox.realm.host.run(() => {
    g.dispatchEvent(event);
  });
  return event;
}

export function deliverToScope(sandbox: WorkerSandbox, type: string, message: Message, more: Record<string, any> = {}): any {
  const { data, ports } = openMessage(message, sandbox);
  return fireScope(sandbox, type, { data, origin: '', lastEventId: '', source: null, ports, ...more });
}
const openMessage = (message: Message, sandbox: WorkerSandbox) => open(message, sandbox.realm as any);

// ---- SharedWorker: one per script and name in a browser context, for as long as a page using it is open

interface Shared { started: Promise<WorkerSandbox>; users: number; sandbox?: WorkerSandbox }
const sharedWorkers = new WeakMap<object, Map<string, Shared>>();

export class PageSharedWorker extends PageEventTarget {
  readonly port: PageMessagePort;
  constructor(url: string | URL, options?: string | { type?: string; name?: string }) {
    super();
    const host = hostOf(this);
    const href = scriptUrl('SharedWorker', url, host);
    const { name = '', type } = typeof options === 'string' ? { name: options } as { name?: string; type?: string } : options ?? {};
    const channel: PageMessageChannel = (this as any)[REALM].build(PageMessageChannel, []);
    this.port = channel.port1;
    let byName = sharedWorkers.get(host.storageKey);
    if (!byName) sharedWorkers.set(host.storageKey, (byName = new Map()));
    const key = `${href} ${name}`;
    let shared = byName.get(key);
    if (!shared) {
      const own: Shared = { users: 0, started: undefined! };
      own.started = startWorker(host, href, name, 'shared', type, sandbox => {
        own.sandbox = sandbox;
        installScope(sandbox, name, () => sandbox.dispose());
        sandbox.onError = (message, err) => reportTo(this, href, message, err);
      });
      byName.set(key, (shared = own));
    }
    const { started } = shared;
    const users = shared;
    users.users++;
    host.own({ dispose: () => { if (--users.users === 0) { byName!.delete(key); users.sandbox?.dispose(); } } });
    const packed = pack(null, [channel.port2]);
    void host.track(started.then(sandbox => {
      sandbox.realm.host.task(() => {
        const { ports } = openMessage(packed, sandbox);
        fireScope(sandbox, 'connect', { data: '', ports, source: ports[0] });
      });
    }).catch(err => { byName!.delete(key); reportTo(this, href, String(err?.message ?? err), err); }));
  }
}
handlers(PageSharedWorker, 'error');
