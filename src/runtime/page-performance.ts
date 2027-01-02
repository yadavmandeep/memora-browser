import vm from 'node:vm';

// window.performance. Node has one timeline per process, holding the marks of every page and of the host application,
// so each page records its own. Times count from the start of the page's navigation.

// What happened to a page when, on the host's clock (performance.now()); absent: not yet
export interface PageTiming {
  start: number;
  url: string;
  type: 'navigate' | 'reload' | 'back_forward';
  // The answer is there with its whole body
  response?: number;
  bytes?: number;
  domInteractive?: number;
  domContentLoadedEventStart?: number;
  domContentLoadedEventEnd?: number;
  domComplete?: number;
  loadEventStart?: number;
  loadEventEnd?: number;
  // Requests that were over before the page had a window; then `tell` takes them
  requests?: RequestRecord[];
  tell?: (r: RequestRecord) => void;
}

// A request of a page that is over. `response`: when its headers were there. Times on the host's clock
export interface RequestRecord { url: string; initiator: string; start: number; response?: number; end: number; status: number; headers: Record<string, string>; size: number; finalUrl: string }

// Passes on the answer to a request and notes it
export async function recordRequest<T extends { status: number; body: string; headers: Record<string, string>; url: string }>(timing: PageTiming | undefined, url: string, initiator: string, work: Promise<T>): Promise<T> {
  if (!timing) return work;
  const start = performance.now();
  const note = (r?: T) => {
    const end = performance.now();
    const record: RequestRecord = { url, initiator, start, response: r && end, end, status: r?.status ?? 0, headers: r?.headers ?? {}, size: r ? Buffer.byteLength(r.body) : 0, finalUrl: r?.url || url };
    if (timing.tell) timing.tell(record); else (timing.requests ??= []).push(record);
  };
  try { const r = await work; note(r); return r; } catch (err) { note(); throw err; }
}

export class PagePerformanceEntry {
  constructor(public readonly name: string, public readonly entryType: string, public readonly startTime: number, public readonly duration: number) {}
  toJSON() { const { detail, ...out } = this as any; return out; }
}
interface MarkOptions { startTime?: number; detail?: unknown }
export class PagePerformanceMark extends PagePerformanceEntry {
  readonly detail: unknown;
  constructor(name: string, options?: MarkOptions) {
    if (!arguments.length) throw new TypeError("Failed to construct 'PerformanceMark': 1 argument required, but only 0 present.");
    const start = Number(options?.startTime ?? 0);
    if (start < 0) throw new TypeError(`Failed to construct 'PerformanceMark': '${name}' cannot have a negative start time.`);
    super(name, 'mark', start, 0);
    this.detail = options?.detail ?? null;
  }
}
export class PagePerformanceMeasure extends PagePerformanceEntry {
  constructor(name: string, start: number, duration: number, readonly detail: unknown) { super(name, 'measure', start, duration); }
}
// Scripts, stylesheets, fetch() and XMLHttpRequest. Orbis loads no images
export class PagePerformanceResourceTiming extends PagePerformanceEntry {}
export class PagePerformanceNavigationTiming extends PagePerformanceResourceTiming {}

interface MeasureOptions { start?: string | number; end?: string | number; duration?: number; detail?: unknown }

// Moments of performance.timing in the order they happen, and which one of ours tells when. Orbis does not time the parts of
// a request, so those are at its start or end, as a browser reports a connection that was already open
const MOMENTS: Array<[string, keyof PageTiming | null]> = [
  ['fetchStart', 'start'], ['domainLookupStart', 'start'], ['domainLookupEnd', 'start'], ['connectStart', 'start'], ['connectEnd', 'start'], ['requestStart', 'start'],
  ['responseStart', 'response'], ['responseEnd', 'response'], ['domInteractive', 'domInteractive'],
  ['domContentLoadedEventStart', 'domContentLoadedEventStart'], ['domContentLoadedEventEnd', 'domContentLoadedEventEnd'], ['domComplete', 'domComplete'],
  ['loadEventStart', 'loadEventStart'], ['loadEventEnd', 'loadEventEnd'],
  ['redirectStart', null], ['redirectEnd', null], ['secureConnectionStart', null], ['unloadEventStart', null], ['unloadEventEnd', null],
];

export class PagePerformance extends EventTarget {
  private entries: PagePerformanceEntry[] = [];
  private readonly origin: number;
  // PerformanceObserver
  public added?: (entry: PagePerformanceEntry) => void;

  // `page`: none in a worker
  constructor(private readonly page?: PageTiming) {
    super();
    this.origin = page?.start ?? performance.now();
    if (!page) return;
    page.requests?.splice(0).forEach(r => this.request(r));
    page.tell = r => this.request(r);
  }

  get timeOrigin(): number { return performance.timeOrigin + this.origin; }
  now(): number { return performance.now() - this.origin; }

  private moment(key: keyof PageTiming | null): number {
    const at = key && this.page?.[key];
    return typeof at === 'number' ? at - this.origin : 0;
  }

  get timing(): Record<string, number> | undefined {
    if (!this.page) return undefined;
    const out: Record<string, number> = { navigationStart: Math.round(this.timeOrigin) };
    for (const [name, key] of MOMENTS) out[name] = key && this.page[key] !== undefined ? Math.round(this.timeOrigin + this.moment(key)) : 0;
    // The markup is read as soon as it is there
    out.domLoading = out.responseEnd;
    return out;
  }
  get navigation(): { type: number; redirectCount: number } | undefined {
    return this.page && { type: ['navigate', 'reload', 'back_forward'].indexOf(this.page.type), redirectCount: 0 };
  }

  // The navigation as an entry; its times fill in while the page loads
  private navigationEntry(): PagePerformanceEntry[] {
    const { page } = this;
    if (!page || !/^https?:/i.test(page.url)) return [];
    const size = page.bytes ?? 0;
    const more: Record<string, unknown> = { initiatorType: 'navigation', type: page.type, redirectCount: 0, workerStart: 0, activationStart: 0, transferSize: 0, encodedBodySize: size, decodedBodySize: size, serverTiming: [] };
    for (const [name, key] of MOMENTS) more[name] = this.moment(key);
    return [Object.assign(new PagePerformanceNavigationTiming(page.url, 'navigation', 0, this.moment('loadEventEnd')), more)];
  }
  private limit = 250;
  // Of another origin only the address and the duration are told, unless it sends Timing-Allow-Origin
  request(r: RequestRecord): void {
    if (!/^https?:/i.test(r.url) || this.entries.filter(e => e.entryType === 'resource').length >= this.limit) return;
    const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };
    const own = this.page ? originOf(this.page.url) : '';
    const allowed = r.headers['timing-allow-origin']?.split(',').map(s => s.trim());
    const open = (!!own && originOf(r.url) === own && originOf(r.finalUrl) === own) || !!allowed?.some(o => o === '*' || o === own);
    const start = r.start - this.origin;
    const told = open ? start : 0;
    const size = open ? r.size : 0;
    const more: Record<string, unknown> = {
      initiatorType: r.initiator, deliveryType: '', nextHopProtocol: '', renderBlockingStatus: 'non-blocking', workerStart: 0, redirectStart: 0, redirectEnd: 0, fetchStart: start,
      domainLookupStart: told, domainLookupEnd: told, connectStart: told, connectEnd: told, secureConnectionStart: 0, requestStart: told,
      responseStart: open && r.response ? r.response - this.origin : 0, responseEnd: r.end - this.origin, transferSize: size && size + 300, encodedBodySize: size, decodedBodySize: size,
      responseStatus: open ? r.status : 0, serverTiming: [],
    };
    this.add(Object.assign(new PagePerformanceResourceTiming(r.url.split('#')[0], 'resource', start, r.end - r.start), more));
  }
  // The page has loaded
  loaded(): void { for (const e of this.navigationEntry()) this.added?.(e); }

  private add(entry: PagePerformanceEntry): PagePerformanceEntry {
    // In order of start time, as getEntries() returns them
    let at = this.entries.length;
    while (at > 0 && this.entries[at - 1].startTime > entry.startTime) at--;
    this.entries.splice(at, 0, entry);
    this.added?.(entry);
    return entry;
  }

  private timeOf(mark: string | number): number {
    if (typeof mark === 'number') return mark;
    let found: PagePerformanceEntry | undefined;
    for (const e of this.entries) if (e.entryType === 'mark' && e.name === String(mark)) found = e;
    if (found) return found.startTime;
    // Names of performance.timing work as marks
    const moment = this.page && MOMENTS.find(([name]) => name === mark);
    if (this.page && mark === 'navigationStart') return 0;
    if (moment) {
      const at = this.moment(moment[1]);
      if (!at && moment[1] !== 'start') throw new DOMException(`Failed to execute 'measure' on 'Performance': '${mark}' is empty: either the event hasn't happened yet, or it would provide cross-origin timing information.`, 'InvalidAccessError');
      return at;
    }
    throw new DOMException(`Failed to execute 'measure' on 'Performance': The mark '${mark}' does not exist.`, 'SyntaxError');
  }

  mark(name: string, options?: MarkOptions): PagePerformanceEntry {
    const start = options?.startTime ?? this.now();
    if (start < 0) throw new TypeError(`Failed to execute 'mark' on 'Performance': '${name}' cannot have a negative start time.`);
    return this.add(new PagePerformanceMark(String(name), { startTime: start, detail: options?.detail }));
  }

  measure(name: string, startOrOptions?: string | number | MeasureOptions, endMark?: string): PagePerformanceEntry {
    const o: MeasureOptions = startOrOptions !== null && typeof startOrOptions === 'object' ? startOrOptions : { start: startOrOptions ?? undefined, end: endMark };
    const given = { start: o.start === undefined ? undefined : this.timeOf(o.start), end: o.end === undefined ? undefined : this.timeOf(o.end) };
    const end = given.end ?? (given.start !== undefined && o.duration !== undefined ? given.start + o.duration : this.now());
    const start = given.start ?? (o.duration !== undefined ? end - o.duration : 0);
    return this.add(new PagePerformanceMeasure(String(name), start, end - start, o.detail ?? null));
  }

  private clear(type: string, name?: string): void {
    this.entries = this.entries.filter(e => e.entryType !== type || (name !== undefined && e.name !== String(name)));
  }
  clearMarks(name?: string): void { this.clear('mark', name); }
  clearMeasures(name?: string): void { this.clear('measure', name); }
  clearResourceTimings(): void { this.clear('resource'); }
  setResourceTimingBufferSize(size: number): void { this.limit = Math.max(0, Number(size) || 0); }

  getEntries(): PagePerformanceEntry[] { return [...this.navigationEntry(), ...this.entries]; }
  getEntriesByType(type: string): PagePerformanceEntry[] { return type === 'navigation' ? this.navigationEntry() : this.entries.filter(e => e.entryType === type); }
  getEntriesByName(name: string, type?: string): PagePerformanceEntry[] { return this.getEntries().filter(e => e.name === name && (type === undefined || e.entryType === type)); }
  toJSON() { return { timeOrigin: this.timeOrigin, ...(this.page ? { timing: this.timing, navigation: this.navigation } : {}) }; }
}

// PerformanceObserver, written as page code. Types Orbis does not record are left out of supportedEntryTypes
export const PERFORMANCE_OBSERVER = new vm.Script(`((past, listen) => {
  const TYPES = Object.freeze(['mark', 'measure', 'navigation', 'resource']);
  const later = globalThis.setTimeout;
  const observers = new Set();
  class PerformanceObserverEntryList {
    #entries;
    constructor(entries) { this.#entries = entries; }
    getEntries() { return [...this.#entries]; }
    getEntriesByType(type) { return this.#entries.filter((e) => e.entryType === type); }
    getEntriesByName(name, type) { return this.#entries.filter((e) => e.name === name && (type === undefined || e.entryType === type)); }
  }
  class PerformanceObserver {
    #callback; #types = new Set(); #queue = []; #kind = ''; #waiting = false;
    static get supportedEntryTypes() { return TYPES; }
    constructor(callback) {
      if (typeof callback !== 'function') throw new TypeError("Failed to construct 'PerformanceObserver': parameter 1 is not of type 'Function'.");
      this.#callback = callback;
    }
    observe(options = {}) {
      const { entryTypes, type } = options;
      const fail = (why) => { throw new TypeError("Failed to execute 'observe' on 'PerformanceObserver': " + why); };
      if (entryTypes === undefined && type === undefined) fail('An observe() call must include either entryTypes or type arguments.');
      if (entryTypes !== undefined && type !== undefined) fail('An observe() call must not include both entryTypes and type arguments.');
      const kind = type === undefined ? 'many' : 'one';
      if (this.#kind && this.#kind !== kind) throw new DOMException("Failed to execute 'observe' on 'PerformanceObserver': This PerformanceObserver has performed observe({" + (kind === 'one' ? 'entryTypes' : 'type') + ":...}), therefore it cannot perform observe({" + (kind === 'one' ? 'type' : 'entryTypes') + ":...})", 'InvalidModificationError');
      const wanted = (type === undefined ? [...entryTypes] : [type]).map(String).filter((t) => TYPES.includes(t));
      if (!wanted.length) return;
      this.#kind = kind;
      if (kind === 'many') this.#types = new Set(wanted); else this.#types.add(wanted[0]);
      observers.add(this);
      if (kind === 'one' && options.buffered) for (const e of past(wanted[0])) this.#add(e);
    }
    static __add(o, entry) { o.#add(entry); }
    #add(entry) {
      if (!this.#types.has(entry.entryType)) return;
      this.#queue.push(entry);
      if (this.#waiting) return;
      this.#waiting = true;
      later(() => {
        this.#waiting = false;
        const entries = this.takeRecords();
        if (entries.length && observers.has(this)) this.#callback.call(this, new PerformanceObserverEntryList(entries), this, { droppedEntriesCount: 0 });
      }, 0);
    }
    disconnect() { observers.delete(this); this.#queue = []; this.#types = new Set(); this.#kind = ''; }
    takeRecords() { return this.#queue.splice(0); }
  }
  const add = PerformanceObserver.__add;
  delete PerformanceObserver.__add;
  for (const [C, name] of [[PerformanceObserver, 'PerformanceObserver'], [PerformanceObserverEntryList, 'PerformanceObserverEntryList']]) Object.defineProperty(C.prototype, Symbol.toStringTag, { value: name, configurable: true });
  listen((entry) => { for (const o of observers) add(o, entry); });
  return { PerformanceObserver, PerformanceObserverEntryList };
})`, { filename: 'orbis-performance-observer.js' });
