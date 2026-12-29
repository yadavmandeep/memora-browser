import type { FetchResponse } from './fetcher.js';

// Scripts, modules and stylesheets of a browser context, for as long as their response headers allow.
// Memory only, and never shared between contexts: responses may belong to a signed-in user.

const MAX_CHARS = 20_000_000;

interface Entry { response: FetchResponse; expires: number }

export class ResourceCache {
  private readonly entries = new Map<string, Entry>();
  private size = 0;

  public get(key: string): FetchResponse | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expires <= Date.now()) { this.delete(key); return null; }
    // Most recently used last
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { ...entry.response, headers: { ...entry.response.headers } };
  }

  // Keeps the response when its headers allow it
  public store(key: string, requested: string, response: FetchResponse): void {
    // The freshness of a redirect itself is not known here
    if (response.status !== 200 || response.url !== requested || !variesOnlyByKey(response.headers.vary)) return;
    const age = freshness(response.headers);
    // One huge file must not push out everything else
    if (!(age > 0) || response.body.length > MAX_CHARS / 4) return;
    this.delete(key);
    this.entries.set(key, { response: { ...response, headers: { ...response.headers } }, expires: Date.now() + age * 1000 });
    this.size += response.body.length;
    for (const oldest of this.entries.keys()) { if (this.size <= MAX_CHARS) break; this.delete(oldest); }
  }

  private delete(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.size -= entry.response.body.length;
  }
}

const caches = new WeakMap<object, ResourceCache>();
// `context`: identity of the browser context (its cookie jar)
export function resourceCacheOf(context: object): ResourceCache {
  let cache = caches.get(context);
  if (!cache) caches.set(context, (cache = new ResourceCache()));
  return cache;
}

// Request headers that are the same for every request of the context, or part of the cache key (see fetchResource)
function variesOnlyByKey(vary = ''): boolean {
  return vary.split(',').every(h => /^\s*(accept-encoding|origin|user-agent|accept-language|accept)?\s*$/i.test(h));
}

// Seconds a response stays usable without asking the server again
export function freshness(headers: Record<string, string>): number {
  const control = headers['cache-control'] ?? '';
  if (/no-store|no-cache/i.test(control)) return 0;
  const age = /(?:^|[\s,])max-age\s*=\s*"?(\d+)/i.exec(control);
  if (age) return Number(age[1]) - (Number(headers.age) || 0);
  const expires = Date.parse(headers.expires ?? '');
  return Number.isFinite(expires) ? (expires - Date.now()) / 1000 : 0;
}
