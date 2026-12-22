import type { Dispatcher } from 'undici';
import { Agent, Client, buildConnector } from './undici.js';

// HTTP/2 flow-control windows. undici's defaults (256 KB per stream, 512 KB per connection) cap a
// multiplexed page load on any link with a real round-trip time; these are the sizes Chrome announces.
const H2_STREAM_WINDOW = 6 * 1024 * 1024;
const H2_CONNECTION_WINDOW = 15 * 1024 * 1024;
const H2_CONCURRENT_REQUESTS = 100;
const KEEP_ALIVE_MS = 30_000;

type Dispatched = [Dispatcher.DispatchOptions, Dispatcher.DispatchHandler];

type UndiciClient = InstanceType<typeof Client>;

interface Origin {
  client: UndiciClient;
  // What TLS negotiated; undefined until the first connection is up
  protocol?: 'h1' | 'h2';
  // Requests held back while the first one finds out which protocol the origin speaks
  waiting: Dispatched[] | null;
}

/**
 * Direct https:// connections, scheduled the way browsers do it:
 *  - the first request to an origin opens one connection; requests that arrive meanwhile wait for its ALPN result
 *  - HTTP/2: GET/HEAD are multiplexed on that single connection
 *  - HTTP/1.1: requests run on parallel connections
 * Requests with side effects never share a multiplexed connection: undici holds them until every running
 * request finished (an open event stream would block them for good), so they get their own.
 */
export class HttpsDispatcher {
  private origins = new Map<string, Origin>();
  private parallel: Dispatcher;
  private readonly tls: { rejectUnauthorized: boolean } | undefined;

  constructor(insecureTls?: boolean) {
    this.tls = insecureTls ? { rejectUnauthorized: false } : undefined;
    this.parallel = new Agent({ allowH2: true, keepAliveTimeout: KEEP_ALIVE_MS, connect: this.tls });
  }

  public dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const method = String(opts.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return this.parallel.dispatch(opts, handler);

    const key = new URL(String(opts.origin)).origin;
    const origin = this.origins.get(key) ?? this.open(key);
    if (origin.waiting) {
      origin.waiting.push([opts, handler]);
      return true;
    }
    if (origin.protocol === undefined) origin.waiting = [];
    return this.send(origin, opts, handler);
  }

  private send(origin: Origin, opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    // HTTP/1.1: reuse the first connection when it is free, otherwise open / reuse another one
    if (origin.protocol === 'h1' && origin.client.stats.size > 0) return this.parallel.dispatch(opts, handler);
    return origin.client.dispatch(opts, handler);
  }

  private open(key: string): Origin {
    const connect = buildConnector({ allowH2: true, ...this.tls });
    const client: UndiciClient = new Client(key, {
      allowH2: true,
      pipelining: H2_CONCURRENT_REQUESTS,
      keepAliveTimeout: KEEP_ALIVE_MS,
      initialWindowSize: H2_STREAM_WINDOW,
      connectionWindowSize: H2_CONNECTION_WINDOW,
      connect: (options, callback) => connect(options, (err, socket) => {
        if (socket) {
          origin.protocol = (socket as any).alpnProtocol === 'h2' ? 'h2' : 'h1';
          client.pipelining = origin.protocol === 'h2' ? H2_CONCURRENT_REQUESTS : 1;
        }
        if (err) callback(err, null);
        else callback(null, socket!);
        this.release(origin);
      }),
    } as ConstructorParameters<typeof Client>[1]);
    const origin: Origin = { client, waiting: null };
    this.origins.set(key, origin);
    // Forget idle origins so a long crawl does not collect one client per site
    client.on('disconnect', () => {
      if (client.stats.size > 0 || origin.waiting) return;
      if (this.origins.get(key) === origin) this.origins.delete(key);
      client.close().catch(() => {});
    });
    return origin;
  }

  // The first connection is up (or failed, in which case each request reports its own error)
  private release(origin: Origin): void {
    const waiting = origin.waiting;
    origin.waiting = null;
    for (const [opts, handler] of waiting ?? []) this.send(origin, opts, handler);
  }

  public async close(): Promise<void> {
    const clients = [...this.origins.values()].map(o => o.client);
    this.origins.clear();
    await Promise.allSettled([this.parallel.close(), ...clients.map(c => c.close())]);
  }
}
