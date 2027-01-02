import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import type { Dispatcher } from './undici.js';

// A GET whose whole answer is wanted as bytes: what a navigation and a script or stylesheet need. Goes to undici's dispatcher
// directly and sends the same bytes as its fetch() does, without a Request, a Response and two streams for each document

export interface PlainResponse {
  status: number;
  statusText: string;
  headers: PlainHeaders;
  // As a Response has it: what is left of the answer is not read
  body: { cancel(): Promise<void> };
  // `max`: gives up with `tooLarge` at more bytes than that, 0 for any number
  bytes(max: number, tooLarge: () => Error): Promise<Uint8Array>;
}

// The part of Headers that the fetcher reads
export class PlainHeaders {
  private readonly values = new Map<string, string>();
  private readonly cookies: string[] = [];
  constructor(raw: (Buffer | string | (Buffer | string)[])[]) {
    for (let i = 0; i < raw.length; i += 2) {
      const name = text(raw[i] as Buffer).toLowerCase();
      for (const v of Array.isArray(raw[i + 1]) ? raw[i + 1] as Buffer[] : [raw[i + 1] as Buffer]) {
        const value = text(v).trim();
        if (name === 'set-cookie') this.cookies.push(value);
        const before = this.values.get(name);
        this.values.set(name, before === undefined ? value : `${before}${name === 'cookie' ? '; ' : ', '}${value}`);
      }
    }
  }
  get(name: string): string | null { return this.values.get(name.toLowerCase()) ?? null; }
  has(name: string): boolean { return this.values.has(name.toLowerCase()); }
  getSetCookie(): string[] { return [...this.cookies]; }
  // In the order of the names, and each cookie by itself
  forEach(fn: (value: string, name: string) => void): void {
    for (const name of [...this.values.keys()].sort()) {
      if (name === 'set-cookie') for (const value of this.cookies) fn(value, name);
      else fn(this.values.get(name)!, name);
    }
  }
}
const text = (v: Buffer | string): string => (typeof v === 'string' ? v : v.toString('latin1'));

const badPorts: Set<string> | undefined = (() => {
  try { return createRequire(import.meta.url)('undici/lib/web/fetch/constants.js').badPortsSet; } catch { return undefined; }
})();

// Headers fetch() has rules for
const SPECIAL = /^(host|connection|keep-alive|proxy-.*|transfer-encoding|te|trailer|upgrade|expect|content-.*|range|if-.*|accept-encoding)$/i;

// The headers as fetch() sends them, or null when the request needs its rules
function wireHeaders(url: URL, headers: Record<string, string>): Record<string, string> | null {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, given] of Object.entries(headers)) {
    const value = String(given), key = name.toLowerCase();
    if (SPECIAL.test(name) || seen.has(key) || value !== value.trim()) return null;
    seen.add(key);
    if (key === 'sec-fetch-mode') out['sec-fetch-mode'] = 'cors'; else out[name] = value;
  }
  if (!seen.has('accept') || !seen.has('user-agent')) return null;
  if (!seen.has('accept-language')) out['accept-language'] = '*';
  if (!seen.has('sec-fetch-mode')) out['sec-fetch-mode'] = 'cors';
  out['accept-encoding'] = url.protocol === 'https:' ? 'br, gzip, deflate' : 'gzip, deflate';
  return out;
}

// undefined: has to go through fetch()
export function plainGet(address: string, headers: Record<string, string>, signal: AbortSignal, dispatcher: Dispatcher | undefined): Promise<PlainResponse> | undefined {
  if (!dispatcher || !badPorts) return undefined;
  const url = new URL(address);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || badPorts.has(url.port)) return undefined;
  const sent = wireHeaders(url, headers);
  if (!sent) return undefined;
  const path = url.pathname + url.search;
  const mark = !url.search && url.href[url.href.length - url.hash.length - 1] === '?' ? '?' : '';

  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0, limit = 0, ended = false, failure: Error | undefined;
    let abort: ((reason: Error) => void) | undefined;
    let wake: (() => void) | undefined, over: (() => Error) | undefined;
    const aborted = () => new DOMException('This operation was aborted', 'AbortError') as Error;
    const stop = () => { fail(aborted()); abort?.(failure!); };
    const done = () => { ended = true; signal.removeEventListener('abort', stop); wake?.(); };
    const fail = (err: Error) => {
      if (ended) return;
      failure = err.name === 'AbortError' ? err : new TypeError('fetch failed', { cause: err });
      done();
      reject(failure);
    };
    const check = () => { if (limit && size > limit && !ended) { failure = over!(); done(); abort?.(failure); } };
    if (signal.aborted) { fail(aborted()); return; }
    signal.addEventListener('abort', stop, { once: true });
    const handler = {
      onConnect(give: (reason: Error) => void) { abort = give; if (ended) give(failure ?? aborted()); },
      onHeaders(status: number, raw: Buffer[], _resume: () => void, statusText: string) {
        // 103 Early Hints
        if (status < 200) return false;
        const answer = new PlainHeaders(raw);
        resolve({
          status, statusText, headers: answer,
          body: { cancel: async () => { if (!ended) { failure = aborted(); done(); abort?.(failure); } } },
          bytes: async (max, tooLarge) => {
            limit = max; over = tooLarge;
            check();
            if (!ended) await new Promise<void>(r => { wake = r; });
            if (failure) throw failure;
            return decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks), status, answer.get('content-encoding'), max, tooLarge);
          },
        });
        return true;
      },
      // The chunk is a part of a buffer of the connection
      onData(chunk: Buffer) { chunks.push(Uint8Array.prototype.slice.call(chunk)); size += chunk.length; check(); return true; },
      onComplete: done,
      onError: fail,
      onUpgrade: () => fail(new Error('unexpected upgrade')),
    };
    try {
      dispatcher.dispatch({ origin: url.origin, path: path + mark, method: 'GET', headers: sent, body: null } as any, handler as any);
    } catch (err) { fail(err as Error); }
  });
}

const { Z_SYNC_FLUSH, BROTLI_OPERATION_FLUSH, ZSTD_e_continue, ZSTD_e_end } = zlib.constants as any;
// Lenient about the end of the data, like browsers
const LOOSE = { flush: Z_SYNC_FLUSH, finishFlush: Z_SYNC_FLUSH };
type Decoder = (data: Uint8Array, limit: object) => Promise<Uint8Array>;
const gunzip: Decoder = (data, limit) => promisify(zlib.gunzip as any)(data, { ...LOOSE, ...limit }) as Promise<Uint8Array>;
const DECODERS: Record<string, Decoder | undefined> = {
  gzip: gunzip,
  'x-gzip': gunzip,
  deflate: (data, limit) => promisify(zlib.inflate as any)(data, { ...LOOSE, ...limit }) as Promise<Uint8Array>,
  br: (data, limit) => promisify(zlib.brotliDecompress as any)(data, { flush: BROTLI_OPERATION_FLUSH, finishFlush: BROTLI_OPERATION_FLUSH, ...limit }) as Promise<Uint8Array>,
  ...(typeof (zlib as any).zstdDecompress === 'function' ? {
    zstd: (data: Uint8Array, limit: object) => promisify((zlib as any).zstdDecompress)(data, { flush: ZSTD_e_continue, finishFlush: ZSTD_e_end, ...limit }) as Promise<Uint8Array>,
  } : {}),
};
async function decode(data: Uint8Array, status: number, encoding: string | null, max: number, tooLarge: () => Error): Promise<Uint8Array> {
  if (!encoding || !data.length || status === 204 || status === 205 || status === 304) return data;
  const codings = encoding.toLowerCase().split(',').map(c => c.trim());
  if (codings.length > 5) throw new TypeError('fetch failed', { cause: new Error(`too many content-encodings in response: ${codings.length}, maximum allowed is 5`) });
  // One that is not known: the bytes as they came
  if (codings.some(c => !DECODERS[c])) return data;
  for (const coding of codings.reverse()) {
    try { data = await DECODERS[coding]!(data, max ? { maxOutputLength: max } : {}); } catch (err: any) {
      throw err?.code === 'ERR_BUFFER_TOO_LARGE' ? tooLarge() : new TypeError('terminated', { cause: err });
    }
  }
  return data;
}
