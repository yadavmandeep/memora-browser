// WebSocket for page JS, on top of undici's client (opened by the page's fetcher: same proxy,
// cookies, User-Agent and firewall domain rules as fetch()). Events are re-dispatched by this class
// so an exception in a page listener is reported as a page error instead of becoming an uncaught
// exception in the host process (Node's EventTarget rethrows listener errors asynchronously).

export interface InnerWebSocket {
  readonly readyState: number;
  readonly protocol: string;
  readonly extensions: string;
  readonly bufferedAmount: number;
  binaryType: string;
  send(data: any): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, fn: (ev: any) => void): void;
}

export interface PageWebSocketHost {
  // Opens the underlying socket (absolute ws:/wss: URL)
  open(url: string, protocols: string[]): InnerWebSocket;
  // Page URL relative URLs resolve against
  baseUrl(): string;
  // Runs page listeners under the page's time limit
  run(fn: () => void): void;
  // A page listener threw
  reportError(err: unknown): void;
  // Socket lifecycle, so the page can close every socket on unload
  track(ws: PageWebSocket): void;
  untrack(ws: PageWebSocket): void;
}

type Listener = { fn: any; once: boolean };

const EVENT_TYPES = ['open', 'message', 'error', 'close'] as const;

export function resolveWebSocketUrl(input: string, base: string): string {
  let u: URL;
  try {
    u = new URL(input, base);
  } catch {
    throw new SyntaxError(`Failed to construct 'WebSocket': The URL '${input}' is invalid.`);
  }
  if (u.protocol === 'http:') u.protocol = 'ws:';
  else if (u.protocol === 'https:') u.protocol = 'wss:';
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    throw new SyntaxError(`Failed to construct 'WebSocket': The URL's scheme must be either 'http', 'https', 'ws', or 'wss'. '${u.protocol}' is not allowed.`);
  }
  if (u.hash) {
    throw new SyntaxError(`Failed to construct 'WebSocket': The URL contains a fragment identifier ('${u.hash}'). Fragment identifiers are not allowed in WebSocket URLs.`);
  }
  return u.toString();
}

// Constructor exposed as the page's global WebSocket
export type PageWebSocketClass = { new (url: string | URL, protocols?: string | string[]): PageWebSocket; readonly CONNECTING: 0; readonly OPEN: 1; readonly CLOSING: 2; readonly CLOSED: 3 };

export function createPageWebSocketClass(host: PageWebSocketHost): PageWebSocketClass {
  return class WebSocket implements PageWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSING = 2;
    readonly CLOSED = 3;

    readonly url: string;
    onopen: any = null;
    onmessage: any = null;
    onerror: any = null;
    onclose: any = null;
    private readonly inner: InnerWebSocket;
    private readonly listeners = new Map<string, Listener[]>();

    constructor(url: string | URL, protocols?: string | string[]) {
      this.url = resolveWebSocketUrl(String(url), host.baseUrl());
      const list = protocols === undefined ? [] : Array.isArray(protocols) ? protocols.map(String) : [String(protocols)];
      if (new Set(list).size !== list.length) {
        throw new SyntaxError("Failed to construct 'WebSocket': The subprotocol is duplicated.");
      }
      this.inner = host.open(this.url, list);
      host.track(this);
      for (const type of EVENT_TYPES) {
        this.inner.addEventListener(type, (ev: any) => {
          if (type === 'close') host.untrack(this);
          this.fire(type, ev);
        });
      }
    }

    get readyState(): number { return this.inner.readyState; }
    get protocol(): string { return this.inner.protocol; }
    get extensions(): string { return this.inner.extensions; }
    get bufferedAmount(): number { return this.inner.bufferedAmount; }
    get binaryType(): string { return this.inner.binaryType; }
    set binaryType(v: string) { if (v === 'blob' || v === 'arraybuffer') this.inner.binaryType = v; }

    send(data: any): void {
      if (this.inner.readyState === 0) {
        throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
      }
      this.inner.send(data);
    }

    close(code?: number, reason?: string): void {
      if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
        throw new DOMException(`Failed to execute 'close' on 'WebSocket': The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`, 'InvalidAccessError');
      }
      this.inner.close(code, reason);
    }

    addEventListener(type: string, fn: any, opts?: boolean | { once?: boolean }): void {
      if (!fn) return;
      const arr = this.listeners.get(type) ?? [];
      if (arr.some(l => l.fn === fn)) return;
      arr.push({ fn, once: typeof opts === 'object' && !!opts?.once });
      this.listeners.set(type, arr);
    }

    removeEventListener(type: string, fn: any): void {
      const arr = this.listeners.get(type);
      if (arr) this.listeners.set(type, arr.filter(l => l.fn !== fn));
    }

    dispatchEvent(ev: any): boolean {
      this.fire(String(ev?.type), ev);
      return true;
    }

    // Page unload: close open sockets (undici, like page code, may only send 1000 or 3000-4999)
    shutdown(): void {
      try {
        if (this.inner.readyState < 2) this.inner.close(1000, 'page unloaded');
      } catch { /* already closing */ }
      this.listeners.clear();
      this.onopen = this.onmessage = this.onerror = this.onclose = null;
    }

    private fire(type: string, src: any): void { host.run(() => this.deliver(type, src)); }

    private deliver(type: string, src: any): void {
      const ev = {
        type,
        target: this,
        currentTarget: this,
        srcElement: this,
        timeStamp: Date.now(),
        isTrusted: true,
        bubbles: false,
        cancelable: false,
        defaultPrevented: false,
        data: src?.data,
        origin: src?.origin ?? (type === 'message' ? new URL(this.url).origin : undefined),
        lastEventId: src?.lastEventId ?? '',
        ports: [],
        code: src?.code,
        reason: src?.reason,
        wasClean: src?.wasClean,
        message: src?.message,
        error: src?.error,
        preventDefault() {},
        stopPropagation() {},
        stopImmediatePropagation() {},
      };
      const call = (fn: any) => {
        try {
          if (typeof fn === 'function') fn.call(this, ev);
          else if (fn && typeof fn.handleEvent === 'function') fn.handleEvent(ev);
        } catch (err) {
          host.reportError(err);
        }
      };
      const handler = (this as any)[`on${type}`];
      if (handler) call(handler);
      const arr = this.listeners.get(type);
      if (!arr) return;
      for (const l of [...arr]) {
        if (l.once) this.removeEventListener(type, l.fn);
        call(l.fn);
      }
    }
  };
}

export interface PageWebSocket {
  shutdown(): void;
}
