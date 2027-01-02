import { PageEventTarget, emit, handlers, hostOf } from './page-host.js';
import { BLOCKED, ENGINE } from '../network/cors.js';

// Server-sent events. The connection belongs to the page's network (proxy, cookies, firewall) and never counts as
// pending work: a stream has no end to wait for.

const DEFAULT_RETRY_MS = 3000;

export class PageEventSource extends PageEventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  declare onopen: any;
  declare onmessage: any;
  declare onerror: any;
  readonly url: string;
  readonly withCredentials: boolean;
  #state = 0;
  #retry = DEFAULT_RETRY_MS;
  #lastId = '';
  #abort = new AbortController();
  #timer?: ReturnType<typeof setTimeout>;
  #release: () => void;

  constructor(url: string | URL, init?: { withCredentials?: boolean }) {
    super();
    const host = hostOf(this);
    try { this.url = new URL(String(url), host.url()).href; } catch { throw new DOMException(`Failed to construct 'EventSource': Cannot open an EventSource to '${url}'. The URL is invalid.`, 'SyntaxError'); }
    this.withCredentials = !!init?.withCredentials;
    this.#release = host.own({ dispose: () => this.close() });
    void this.#connect();
  }

  get readyState(): number { return this.#state; }
  get CONNECTING(): number { return 0; }
  get OPEN(): number { return 1; }
  get CLOSED(): number { return 2; }

  close(): void {
    this.#state = 2;
    clearTimeout(this.#timer);
    this.#abort.abort();
    this.#release();
  }

  #fail(final: boolean): void {
    if (this.#state === 2) return;
    this.#state = final ? 2 : 0;
    if (final) this.#release();
    else {
      this.#timer = setTimeout(() => void this.#connect(), this.#retry);
      this.#timer.unref?.();
    }
    const host = hostOf(this);
    host.run(() => emit(this, 'error'));
  }

  async #connect(): Promise<void> {
    const host = hostOf(this);
    let resp: any;
    try {
      resp = await host.fetch(this.url, {
        [ENGINE]: { headers: { accept: 'text/event-stream', 'cache-control': 'no-cache', ...(this.#lastId ? { 'last-event-id': this.#lastId } : {}) } },
        credentials: this.withCredentials ? 'include' : 'same-origin',
        signal: this.#abort.signal,
      });
    } catch (err: any) { this.#fail(!!err?.[BLOCKED]); return; }
    if (this.#state === 2) return;
    // Anything but an event stream ends it for good, as the standard asks
    if (resp.status !== 200 || !/^\s*text\/event-stream\b/i.test(resp.headers.get('content-type') ?? '')) {
      resp.body?.cancel().catch(() => {});
      host.log('error', `EventSource ${this.url}: HTTP ${resp.status}, ${resp.headers.get('content-type') ?? 'no content type'}`);
      this.#fail(true);
      return;
    }
    this.#state = 1;
    host.run(() => emit(this, 'open'));
    try {
      const decoder = new TextDecoder();
      let rest = '';
      for await (const chunk of resp.body) {
        rest += decoder.decode(chunk, { stream: true });
        // A CR at the end may be the first half of CRLF
        const lines = rest.split(/\r\n|\n|\r(?!$)/);
        rest = lines.pop()!;
        for (const line of lines) this.#line(line, resp.url || this.url);
        if ((this.#state as number) === 2) return;
      }
    } catch { /* connection lost */ }
    this.#data = [];
    this.#type = '';
    this.#fail(false);
  }

  #data: string[] = [];
  #type = '';
  #line(line: string, url: string): void {
    if (line === '') {
      const data = this.#data;
      const type = this.#type || 'message';
      this.#data = [];
      this.#type = '';
      if (data.length && this.#state === 1) hostOf(this).run(() => emit(this, type, { data: data.join('\n'), origin: new URL(url).origin, lastEventId: this.#lastId, ports: [], source: null }));
      return;
    }
    const colon = line.indexOf(':');
    if (colon === 0) return;
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') this.#data.push(value);
    else if (field === 'event') this.#type = value;
    else if (field === 'id' && !value.includes('\0')) this.#lastId = value;
    else if (field === 'retry' && /^\d+$/.test(value)) this.#retry = Number(value);
  }
}
handlers(PageEventSource, 'open', 'message', 'error');
