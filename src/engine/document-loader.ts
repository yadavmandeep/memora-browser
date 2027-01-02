import { MemoraDocument, MemoraElement, REALM, forgetListeners, getAttr, hasAttr, hears, replaceAll, textOf } from '../dom/node.js';
import { DocumentParser } from '../dom/parser.js';
import { selectAll } from '../dom/selector.js';
import { shadowRoots } from '../dom/flat-tree.js';
import { isStylesheetLink, parseSheet, setInlineImports, setLinkedSheet, sheetElements, type LoadedImport, type LoadedSheet } from '../dom/style.js';
import { inlineText } from '../network/local-urls.js';
import { ModuleGraph, parseImportMap, transformInlineModule, type ModuleRecord } from '../runtime/esm-loader.js';
import { scriptKind, type V8Sandbox } from '../runtime/v8-sandbox.js';
import type { PageTiming } from '../runtime/page-performance.js';
import type { PageRealm } from '../runtime/realm.js';
import { recordRequest } from '../runtime/page-performance.js';
import type { FetchResponse, NetworkFetcher } from '../network/fetcher.js';

// Loads what a document refers to, as a browser's parser and DOM do: scripts of the markup in document order, scripts
// and stylesheets added later by page code, and the readyState / DOMContentLoaded / load sequence around them.

export interface LoaderPage {
  readonly fetcher: NetworkFetcher;
  url(): string;
  baseUrl(): string;
  // Creates the JS context if there is none yet
  sandbox(): V8Sandbox;
  hasSandbox(): boolean;
  isCurrent(doc: MemoraDocument): boolean;
  // Loads the frames that are not loaded yet
  frames(timeoutMs?: number): Promise<void>;
  // A document that page code wrote is there
  written(): void;
  stylesheets: boolean;
  timing: PageTiming;
}

// A stylesheet that takes longer than this does not hold up the page; it applies when it arrives
const STYLESHEET_WAIT_MS = 3000;
const MAX_STYLESHEETS = 100;
const MAX_IMPORT_DEPTH = 5;
// A page that page code writes itself is loaded for at most this long
const WRITTEN_PAGE_MS = 20_000;

interface Entry { element: MemoraElement; code?: string; src?: string; load?: Promise<string | null>; module?: Promise<ModuleRecord | null> }

export class DocumentLoader {
  private modules?: ModuleGraph;
  // Scripts inserted with async = false run in the order they were inserted
  private ordered: Promise<void> = Promise.resolve();
  private readonly sheetLoads = new Map<MemoraElement, { href: string; done: Promise<boolean> }>();
  private readonly importLoads = new WeakMap<MemoraElement, string>();
  // Loaded by this document, by URL, and imports of inline stylesheets by their text
  private readonly sheets = new Map<string, LoadedSheet>();
  private readonly inlineImports = new Map<string, LoadedImport[]>();
  private pendingSheets = 0;
  private sheetCount = 0;

  constructor(private readonly doc: MemoraDocument, private readonly page: LoaderPage) {}

  // A copy of another page has its stylesheets from the start
  public reuse(from: DocumentLoader): void {
    for (const [href, sheet] of from.sheets) this.sheets.set(href, sheet);
    for (const [css, imports] of from.inlineImports) this.inlineImports.set(css, imports);
  }

  private get current(): boolean { return this.page.isCurrent(this.doc); }

  // Page code runs in this document from now on
  public attach(): void {
    const realm = this.doc[REALM] as PageRealm | undefined;
    if (realm) realm.onStart = el => this.start(el);
    this.page.sandbox().importFrom = from => this.graph().importer(from ?? this.page.baseUrl());
  }

  private graph(): ModuleGraph {
    const baseUrl = this.page.baseUrl();
    return (this.modules ??= new ModuleGraph({
      fetcher: this.page.fetcher, baseUrl, importMap: parseImportMap(this.doc, baseUrl), pageUrl: this.page.url(), sandbox: () => this.page.sandbox(), timing: this.page.timing,
    }));
  }

  // ---- Markup

  private parser: DocumentParser | null = null;
  // A script written into the page (document.write) that has to arrive before the page is read on
  private waiting: Entry | null = null;
  private deferred: Entry[] = [];
  private asynced: Entry[] = [];
  // Scripts of the markup have run or are about to
  private ran = false;
  // Counts scripts that may not replace the page by writing (from a file, modules)
  private noWrites = 0;
  // While setContent() reads markup: it does not wait for anything
  private sync = false;
  // Downloads started before the parser got to their elements
  private readonly early = new Map<string, Promise<ScriptText>>();
  private readonly earlySheets = new Map<string, Promise<LoadedSheet | null>>();

  // `parser`: none for a document that is read already
  public async run(deadline: number, waitUntil: 'load' | 'domcontentloaded', parser: DocumentParser | null, html: string): Promise<void> {
    const { doc } = this;
    const remaining = () => Math.max(1, deadline - Date.now());
    if (parser) {
      this.parser = parser;
      doc.readyState = 'loading';
      this.lookAhead(html, remaining());
      if (!(await this.read(parser, remaining))) return;
    } else {
      const found = selectAll('script', doc);
      const entries = found.map(el => this.entryOf(el, remaining())).filter(e => e !== null);
      if (entries.length) doc.readyState = 'loading';
      if (!(await this.runEntries(entries, this.ran ? this.page.sandbox() : null))) return;
    }
    await this.finish(remaining, waitUntil);
  }

  // Reads markup up to its end and runs the scripts in it. False when the page was left, or replaced by document.open()
  private async read(parser: DocumentParser, remaining: () => number): Promise<boolean> {
    for (;;) {
      let entry = this.waiting;
      this.waiting = null;
      if (!entry) {
        const script = parser.next();
        if (!script) return true;
        // Mutation observers see it first, and can still replace the page
        await Promise.resolve();
        if (!this.current || this.parser !== parser) return false;
        entry = this.entryOf(script, remaining());
      }
      if (!entry) continue;
      // Scripts see the styles of the stylesheets above them
      this.syncStylesheets(remaining());
      if (this.pendingSheets && !(await this.sheetsAbove(parser))) return false;
      if (!(await this.runEntries([entry], this.page.sandbox(), parser)) || this.parser !== parser) return false;
    }
  }

  // False when the page was left meanwhile. Slow stylesheets hold up a page once, not every script of it
  private sheetLimit = 0;
  private async sheetsAbove(parser: DocumentParser): Promise<boolean> {
    const loads = [...this.sheetLoads].filter(([el]) => !/^\s*print\s*$/i.test(getAttr(el, 'media') ?? '')).map(([, l]) => l.done);
    this.sheetLimit ||= Date.now() + STYLESHEET_WAIT_MS;
    const left = this.sheetLimit - Date.now();
    if (loads.length && left > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(loads), new Promise<void>(r => { timer = setTimeout(r, left); })]);
      clearTimeout(timer);
    }
    return this.current && this.parser === parser;
  }

  private async finish(remaining: () => number, waitUntil: 'load' | 'domcontentloaded', written = false): Promise<void> {
    const { doc, parser } = this;
    const same = () => this.current && this.parser === parser;
    const sheets = this.loadStylesheets(remaining());
    if (!this.ran) {
      doc.readyState = 'complete';
      const { timing } = this.page;
      for (const at of ['domInteractive', 'domContentLoadedEventStart', 'domContentLoadedEventEnd', 'domComplete', 'loadEventStart', 'loadEventEnd'] as const) timing[at] = performance.now();
      await sheets;
      return;
    }
    const sandbox = this.page.sandbox();
    this.ready('interactive');
    if (!(await this.runEntries(this.deferred, sandbox)) || !same()) return;
    this.contentLoaded();
    await new Promise<void>(r => setImmediate(r));
    const rest = async () => {
      if (!(await this.runEntries(this.asynced, sandbox))) return;
      await sheets;
      if (!same() || sandbox.isDisposed) return;
      // The load event waits for the frames
      const frames = this.page.frames(remaining());
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([frames, new Promise<void>(r => { timer = setTimeout(r, Math.min(10_000, remaining())); })]);
      clearTimeout(timer);
      if (!same() || sandbox.isDisposed) return;
      this.ready('complete');
      this.fireLoad(sandbox);
      if (written) this.page.written();
    };
    if (waitUntil === 'load') await rest();
    else rest().catch(err => sandbox.reportError('Uncaught', err));
  }

  // setContent(): scripts from files are left out, modules run after the rest
  public runSync(parser: DocumentParser): void {
    this.parser = parser;
    this.sync = true;
    const modules: string[] = [];
    try {
      for (let script = parser.next(); script; script = parser.next()) {
        const kind = scriptKind(script);
        const code = textOf(script);
        if ((kind !== 'classic' && kind !== 'module') || hasAttr(script, 'src') || !code.trim()) continue;
        if (kind === 'module') { try { modules.push(transformInlineModule(code)); } catch { /* ignore */ } continue; }
        parser.enter();
        this.page.sandbox().executeScriptElements([{ code, element: script }]);
        parser.leave();
        if (this.parser !== parser) break;
      }
    } finally { this.sync = false; }
    if (modules.length) this.page.sandbox().executeScriptElements(modules);
  }

  // What a script of the markup needs to run now; null for one that runs later or not at all
  private entryOf(element: MemoraElement, timeoutMs?: number): Entry | null {
    const kind = scriptKind(element);
    if (kind === 'data' || kind === 'nomodule') return null;
    const srcAttr = getAttr(element, 'src');
    const code = srcAttr === null ? textOf(element) : undefined;
    if (code !== undefined && !code.trim()) return null;
    let src: string | undefined;
    if (srcAttr?.trim() === '') { this.ran = true; setImmediate(() => this.fire(element, 'error')); return null; }
    if (srcAttr !== null) {
      const what = kind === 'module' ? 'Module script' : 'Script';
      const skip = (why: string) => { this.ran = true; this.page.sandbox().log('warn', [`${what} with ${why}`]); return null; };
      try { src = new URL(srcAttr.trim(), this.page.baseUrl()).toString(); } catch { return skip(`invalid src skipped: ${srcAttr}`); }
      if (!loadable(src)) return skip(`unsupported URL scheme skipped: ${src}`);
    }
    this.ran = true;
    if (kind === 'module') {
      (hasAttr(element, 'async') ? this.asynced : this.deferred).push({ element, module: this.loadModule(src, code, timeoutMs) });
      return null;
    }
    // async and defer have no effect on inline classic scripts
    if (src === undefined) return { element, code };
    const entry: Entry = { element, src, load: this.fetchScript(src, element, timeoutMs) };
    if (!hasAttr(element, 'async') && !hasAttr(element, 'defer')) return entry;
    (hasAttr(element, 'async') ? this.asynced : this.deferred).push(entry);
    return null;
  }

  // Starts downloads for the elements further down: the parser waits at every script
  private lookAhead(html: string, timeoutMs: number): void {
    const token = /<!--[\s\S]*?-->|<(script|link|base|noscript|template|textarea|style)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
    let base = this.page.baseUrl();
    const lower = html.toLowerCase();
    // Modules wait for an import map, wherever it comes from
    const map = lower.includes('importmap');
    for (let m = token.exec(html); m; m = token.exec(html)) {
      const tag = m[1]?.toLowerCase();
      if (!tag) continue;
      const attrs = new Map<string, string>();
      for (const a of m[2].matchAll(/([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) if (!attrs.has(a[1].toLowerCase())) attrs.set(a[1].toLowerCase(), (a[2] ?? a[3] ?? a[4] ?? '').replace(/&amp;/g, '&').trim());
      if (tag !== 'link' && tag !== 'base') {
        const end = lower.indexOf(`</${tag}`, token.lastIndex);
        if (end < 0) return;
        token.lastIndex = end;
      }
      const address = attrs.get(tag === 'script' ? 'src' : 'href');
      if (!address || /&[a-z#]/i.test(address)) continue;
      let url: string;
      try { url = new URL(address, base).href; } catch { continue; }
      if (tag === 'base') { if (base === this.page.baseUrl()) base = url; continue; }
      if (!loadable(url)) continue;
      if (tag === 'script') {
        const type = attrs.get('type')?.toLowerCase() ?? '';
        if (type === 'module') { if (!map && base === this.page.baseUrl()) void this.graph().load(url, timeoutMs).catch(() => { /* reported when it is its turn */ }); continue; }
        if (attrs.has('nomodule') || (type && !/javascript|ecmascript/.test(type))) continue;
        const options = { charset: attrs.get('charset'), cors: corsMode(attrs.get('crossorigin')) };
        const key = scriptKey(url, options);
        if (!this.early.has(key)) this.early.set(key, this.scriptText(url, options, timeoutMs));
      } else if (tag === 'link' && this.page.stylesheets) {
        const rel = attrs.get('rel') ?? '';
        if (/(^|\s)stylesheet(\s|$)/i.test(rel) && !/(^|\s)alternate(\s|$)/i.test(rel) && !attrs.has('disabled') && !this.earlySheets.has(url)) this.earlySheets.set(url, this.fetchSheet(url, MAX_IMPORT_DEPTH, timeoutMs));
      }
    }
  }

  // ---- document.open(), write() and close()

  public open(): void {
    const { doc, parser } = this;
    if (parser?.running) return;
    const sandbox = this.page.sandbox();
    this.waiting = null;
    this.deferred = [];
    this.asynced = [];
    this.ran = true;
    this.sheetLoads.clear();
    for (const node of [doc, ...selectAll('*', doc)]) forgetListeners(node);
    sandbox.forgetListeners();
    replaceAll(doc, []);
    doc._quirks = false;
    this.parser = new DocumentParser(doc, '', true, true);
    doc.readyState = 'loading';
  }

  public write(text: string): void {
    if (!this.parser?.writable) {
      if (this.noWrites) return;
      this.open();
    }
    const parser = this.parser!;
    if (parser.write(text) && !this.waiting) this.readWritten(parser);
  }

  public close(): void {
    const { parser } = this;
    if (!parser?.writable || parser.running) return;
    parser.close();
    if (!this.waiting) this.readWritten(parser);
    if (!this.reading && this.parser === parser) this.goOn(parser);
  }

  // Reads what was written, right now, up to a script that has to be downloaded
  private readWritten(parser: DocumentParser): void {
    const sandbox = this.page.sandbox();
    for (let script = parser.next(); script; script = parser.next()) {
      if (this.sync && hasAttr(script, 'src')) { this.start(script); continue; }
      const entry = this.entryOf(script);
      if (!entry) continue;
      if (entry.src) {
        this.waiting = entry;
        if (!parser.running) this.goOn(parser);
        return;
      }
      parser.enter();
      sandbox.runInserted({ code: entry.code!, element: script });
      parser.leave();
      if (this.waiting || this.parser !== parser) return;
    }
  }

  // Goes on with a document that page code writes, once that code has ended
  private reading = false;
  // Until it is read and has fired its load event
  public writing?: Promise<void>;
  private goOn(parser: DocumentParser): void {
    if (this.reading) return;
    this.reading = true;
    const sandbox = this.page.sandbox();
    const until = Date.now() + WRITTEN_PAGE_MS;
    const remaining = () => Math.max(1, until - Date.now());
    const work = (async () => {
      if (!parser.ended) {
        try {
          await new Promise<void>(r => setImmediate(r));
          if (!(await this.read(parser, remaining)) || !parser.ended) return;
        } finally { this.reading = false; }
      }
      this.reading = false;
      await this.finish(remaining, 'load', true);
    })();
    this.writing = work.catch(() => {}).finally(() => { this.writing = undefined; });
    void sandbox.realm.host.track(work).catch(err => sandbox.reportError('Uncaught', err));
  }

  // A module graph that fails to load is a page error; the other scripts still run
  private loadModule(src: string | undefined, code: string | undefined, timeoutMs?: number): Promise<ModuleRecord | null> {
    const load = src === undefined ? this.graph().loadInline(code!, timeoutMs) : this.graph().load(src, timeoutMs);
    return load.catch((err: any) => {
      if (this.current) this.page.sandbox().log('error', [`Failed to load ${src === undefined ? 'inline module script' : `module script ${src}`}: ${err?.message || err}`]);
      return null;
    });
  }

  private fetchScript(src: string, element: MemoraElement, timeoutMs?: number): Promise<string | null> {
    const options = { charset: getAttr(element, 'charset') ?? undefined, cors: corsMode(getAttr(element, 'crossorigin')) };
    const key = scriptKey(src, options);
    const early = this.early.get(key);
    this.early.delete(key);
    return (early ?? this.scriptText(src, options, timeoutMs)).then(({ text, problem }) => {
      if (problem && this.current) this.page.sandbox().log('error', [`Failed to load script ${src}: ${problem}`]);
      return text;
    });
  }

  private scriptText(src: string, { charset, cors }: ScriptOptions, timeoutMs?: number): Promise<ScriptText> {
    return this.fetchText(src, 'Script', '*/*', charset ?? this.doc._charset, timeoutMs, cors).then(
      resp => (resp.status >= 200 && resp.status < 300 ? { text: resp.body } : { text: null, problem: `HTTP ${resp.status}` }),
      err => ({ text: null, problem: String(err?.message || err) }),
    );
  }

  private async fetchText(url: string, type: 'Script' | 'Stylesheet', accept: string, charset?: string, timeoutMs?: number, cors?: 'anonymous' | 'use-credentials', initiator = type === 'Script' ? 'script' : 'link'): Promise<Pick<FetchResponse, 'status' | 'body' | 'headers' | 'url'>> {
    const own = await inlineText(url);
    if (own !== null) return { status: 200, body: own, headers: {}, url };
    const { timing } = this.page;
    return recordRequest(timing, url, initiator, this.page.fetcher.fetchResource(url, { timeoutMs, referer: this.page.url(), accept, type, charset, cors }));
  }

  // Runs scripts one after another: after each one its microtasks, with document.currentScript still set (HTML Standard,
  // "clean up after running script"). False when the page was left meanwhile
  // `parser`: it stopped at these, so they can write into the page
  private rested = performance.now();
  private async runEntries(entries: Entry[], sandbox: V8Sandbox | null, parser?: DocumentParser): Promise<boolean> {
    for (const e of entries) {
      const record = e.module ? await e.module : null;
      const code = e.module ? null : e.code ?? await e.load!;
      if (!this.current || !sandbox || sandbox.isDisposed || (parser && this.parser !== parser)) return false;
      const own = !parser && (!!e.module || e.src !== undefined);
      parser?.enter();
      if (own) this.noWrites++;
      if (record) this.runModule(record);
      else if (code !== null && code.trim()) await sandbox.runScriptElement({ code, element: e.element, filename: e.src });
      if (e.src !== undefined || (e.module && hasAttr(e.element, 'src'))) this.fire(e.element, record || code !== null ? 'load' : 'error');
      if (own) this.noWrites--;
      parser?.leave();
      // The load event belongs to the task of its script; timers and other scripts come after both
      // ... but the parser goes on after a script of the markup at once, unless it has kept everything else waiting for long
      if (code !== null && (!parser || e.src !== undefined || performance.now() - this.rested > 50)) {
        await new Promise<void>(r => setImmediate(r));
        this.rested = performance.now();
      }
    }
    return this.current;
  }

  private runModule(record: ModuleRecord): void {
    const sandbox = this.page.sandbox();
    try {
      const pending = sandbox.runTimed(() => this.graph().evaluate(record));
      // Top-level await: the page goes on, like a browser; settle waits for the work it started
      pending?.catch((err: any) => sandbox.reportError('Uncaught (in promise)', err));
    } catch (err) {
      sandbox.reportError('Uncaught', err);
    }
  }

  private contentLoaded(): void {
    const { timing } = this.page;
    timing.domContentLoadedEventStart = performance.now();
    this.fire(this.doc, 'DOMContentLoaded', { bubbles: true });
    timing.domContentLoadedEventEnd = performance.now();
  }

  private ready(state: 'interactive' | 'complete'): void {
    this.doc.readyState = state;
    this.page.timing[state === 'interactive' ? 'domInteractive' : 'domComplete'] = performance.now();
    this.fire(this.doc, 'readystatechange');
  }

  // A document loaded without waiting (setContent) goes through the same states
  public finishSync(): void {
    if (!this.page.hasSandbox()) return;
    this.ready('interactive');
    this.contentLoaded();
    this.ready('complete');
    this.fireLoad(this.page.sandbox());
  }

  private fireLoad(sandbox: V8Sandbox): void {
    const doc: any = this.doc;
    const { timing } = this.page;
    timing.loadEventStart = performance.now();
    if (doc.__windowHears?.('load')) sandbox.guard(() => doc.__window(this.event('load', { target: doc })));
    timing.loadEventEnd = performance.now();
    sandbox.performance.loaded();
  }

  private event(type: string, init: Record<string, any>): any {
    const Event = this.page.sandbox().globals.Event;
    const event = typeof Event === 'function' ? new Event(type, init) : { type, defaultPrevented: false, preventDefault() {}, stopPropagation() {}, ...init };
    if (init.target) event.target = init.target;
    return event;
  }

  // Load events only matter to page code: no JS context is made for them unless the element has a handler attribute
  private fire(target: MemoraElement, type: string, init: Record<string, any> = {}): void {
    if (!this.current || (!this.page.hasSandbox() && !hasAttr(target, `on${type}`))) return;
    const sandbox = this.page.sandbox();
    if (hears(target, { type, bubbles: false, ...init })) sandbox.guard(() => target.dispatchEvent(this.event(type, { bubbles: false, ...init })));
  }

  // ---- Elements added by page code

  private start(el: MemoraElement): void {
    if (!this.current || el.ownerDocument !== this.doc) return;
    const sandbox = this.page.sandbox();
    if (el.localName === 'link') { this.startLink(el); return; }
    if (el.localName === 'iframe' || el.localName === 'frame') { void sandbox.realm.host.track(this.page.frames()).catch(() => {}); return; }
    const kind = scriptKind(el);
    if (kind === 'data' || kind === 'nomodule') return;
    const srcAttr = getAttr(el, 'src');
    const code = srcAttr === null ? textOf(el) : undefined;
    if (code !== undefined && !code.trim()) return;
    if (kind === 'classic' && code !== undefined) {
      sandbox.runInserted({ code, element: el });
      return;
    }
    let src: string | undefined;
    if (srcAttr !== null) {
      try { if (srcAttr.trim()) src = new URL(srcAttr.trim(), this.page.baseUrl()).toString(); } catch { /* reported below */ }
      if (!src || !loadable(src)) {
        sandbox.log('error', [`Failed to load script ${srcAttr}: unsupported URL`]);
        setImmediate(() => this.fire(el, 'error'));
        return;
      }
    }
    const entry: Entry = kind === 'module' ? { element: el, module: this.loadModule(src, code) } : { element: el, src, load: this.fetchScript(src!, el) };
    const run = async () => { if (!sandbox.isDisposed) await this.runEntries([entry], sandbox); };
    let work: Promise<void>;
    if ((el as any)._inOrder) work = this.ordered = this.ordered.then(run, run);
    else work = (entry.module ?? entry.load!).then(run);
    // The page is busy until it ran
    void sandbox.realm.host.track(work).catch(err => sandbox.reportError('Uncaught', err));
  }

  private startLink(el: MemoraElement): void {
    const sandbox = this.page.sandbox();
    if (isStylesheetLink(el)) {
      if (!this.page.stylesheets) { setImmediate(() => this.fire(el, 'load')); return; }
      void sandbox.realm.host.track(this.loadLink(el)).catch(() => {});
    } else if (/(^|\s)(modulepreload|preload|prefetch)(\s|$)/i.test(getAttr(el, 'rel') ?? '')) setImmediate(() => this.fire(el, 'load'));
  }

  // ---- Stylesheets

  // Stylesheets of the markup, for at most STYLESHEET_WAIT_MS
  private async loadStylesheets(timeoutMs: number): Promise<void> {
    if (!this.page.stylesheets) return;
    const preloads = sheetElements(this.doc).filter(el => el.localName === 'link' && hasAttr(el, 'onload') && /preload/i.test(getAttr(el, 'rel') ?? ''));
    this.syncStylesheets(timeoutMs);
    if (this.sheetLoads.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>(r => { timer = setTimeout(r, Math.min(STYLESHEET_WAIT_MS, timeoutMs)); });
      await Promise.race([Promise.all([...this.sheetLoads.values()].map(l => l.done)), limit]);
      clearTimeout(timer);
    }
    // <link rel=preload as=style onload="this.rel='stylesheet'">: turns itself into a stylesheet
    if (preloads.length) {
      for (const el of preloads) this.fire(el, 'load');
      this.syncStylesheets(timeoutMs);
      await Promise.race([Promise.all([...this.sheetLoads.values()].map(l => l.done)), new Promise(r => setTimeout(r, Math.min(STYLESHEET_WAIT_MS, timeoutMs)))]);
    }
  }

  // Starts loading stylesheets the document refers to by now and has not loaded
  public syncStylesheets(timeoutMs?: number): boolean {
    if (!this.page.stylesheets || !this.current) return false;
    let started = false;
    for (const root of this.doc._hasSheet || this.hasShadow() ? [this.doc, ...shadowRoots(this.doc)] : []) {
      for (const el of sheetElements(root)) {
        if (el.localName === 'style') {
          const css = textOf(el);
          if (!/@import/i.test(css) || this.importLoads.get(el) === css) continue;
          this.importLoads.set(el, css);
          const known = this.inlineImports.get(css);
          if (known) { setInlineImports(el, css, known); continue; }
          started = true;
          this.pendingSheets++;
          const done = this.loadImports(css, this.page.baseUrl(), MAX_IMPORT_DEPTH, timeoutMs)
            .then(imports => { this.inlineImports.set(css, imports); setInlineImports(el, css, imports); return true; })
            .finally(() => { this.pendingSheets--; });
          this.sheetLoads.set(el, { href: '', done });
        } else if (isStylesheetLink(el) && getAttr(el, 'href')) {
          const href = this.resolve(getAttr(el, 'href')!, this.page.baseUrl());
          if (!href || this.sheetLoads.get(el)?.href === href) continue;
          started = true;
          void this.loadLink(el, timeoutMs);
        }
      }
    }
    return started;
  }

  private hasShadow(): boolean { return !!((this.doc[REALM] as PageRealm | undefined)?.hasShadow || (this.doc as any).hasShadow); }

  public get stylesheetsPending(): boolean { return this.pendingSheets > 0; }
  public async stylesheetsLoaded(timeoutMs: number): Promise<void> {
    if (!this.pendingSheets) return;
    await Promise.race([Promise.all([...this.sheetLoads.values()].map(l => l.done)), new Promise<void>(r => { setTimeout(r, timeoutMs).unref(); })]);
  }

  private resolve(href: string, base: string): string | null {
    try { const url = new URL(href.trim(), base).href; return loadable(url) ? url : null; } catch { return null; }
  }

  private loadLink(el: MemoraElement, timeoutMs?: number): Promise<boolean> {
    const href = this.resolve(getAttr(el, 'href') ?? '', this.page.baseUrl());
    if (!href) return Promise.resolve(false);
    const known = this.sheets.get(href);
    if (known) {
      setLinkedSheet(el, href, known);
      const done = Promise.resolve(true);
      this.sheetLoads.set(el, { href, done });
      setImmediate(() => this.fire(el, 'load'));
      return done;
    }
    this.pendingSheets++;
    const early = this.earlySheets.get(href);
    this.earlySheets.delete(href);
    const done = (early ?? this.fetchSheet(href, MAX_IMPORT_DEPTH, timeoutMs)).then(sheet => {
      if (!this.current) return false;
      if (sheet) { this.sheets.set(href, sheet); setLinkedSheet(el, href, sheet); }
      this.fire(el, sheet ? 'load' : 'error');
      return !!sheet;
    }).finally(() => { this.pendingSheets--; });
    this.sheetLoads.set(el, { href, done });
    return done;
  }

  private async loadImports(css: string, base: string, depth: number, timeoutMs?: number): Promise<LoadedImport[]> {
    if (!depth || !/@import/i.test(css)) return [];
    const found = await Promise.all(parseSheet(css).imports.map(async ({ url, media }) => {
      const href = this.resolve(url, base);
      const sheet = href ? await this.fetchSheet(href, depth - 1, timeoutMs) : null;
      return sheet && { media, sheet };
    }));
    return found.filter(i => i !== null);
  }

  private async fetchSheet(href: string, depth: number, timeoutMs?: number): Promise<LoadedSheet | null> {
    if (++this.sheetCount > MAX_STYLESHEETS) return null;
    let css: string;
    try {
      const resp = await this.fetchText(href, 'Stylesheet', 'text/css,*/*;q=0.1', this.doc._charset, timeoutMs, undefined, depth === MAX_IMPORT_DEPTH ? 'link' : 'css');
      if (resp.status < 200 || resp.status >= 300) return null;
      // Browsers refuse a stylesheet that is declared as something else (an HTML error page)
      if (/^\s*(text\/html|application\/json)/i.test(resp.headers['content-type'] ?? '')) return null;
      css = resp.body;
      href = resp.url || href;
    } catch { return null; }
    return { css, imports: await this.loadImports(css, href, depth, timeoutMs) };
  }
}

interface ScriptText { text: string | null; problem?: string }
interface ScriptOptions { charset?: string; cors?: 'anonymous' | 'use-credentials' }
const scriptKey = (url: string, { charset, cors }: ScriptOptions) => `${url} ${charset ?? ''} ${cors ?? ''}`;
// <script crossorigin>: the page asks for CORS
const corsMode = (value: string | null | undefined): ScriptOptions['cors'] => (value === null || value === undefined ? undefined : value.trim().toLowerCase() === 'use-credentials' ? 'use-credentials' : 'anonymous');
const loadable = (url: string) => /^(https?|data|blob):/i.test(url);
