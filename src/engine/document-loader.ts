import { MemoraDocument, MemoraElement, REALM, getAttr, hasAttr, hears, textOf } from '../dom/node.js';
import { selectAll } from '../dom/selector.js';
import { shadowRoots } from '../dom/flat-tree.js';
import { isStylesheetLink, parseSheet, setInlineImports, setLinkedSheet, sheetElements, type LoadedImport, type LoadedSheet } from '../dom/style.js';
import { inlineText } from '../network/local-urls.js';
import { ModuleGraph, parseImportMap, type ModuleRecord } from '../runtime/esm-loader.js';
import { scriptKind, type V8Sandbox } from '../runtime/v8-sandbox.js';
import type { PageRealm } from '../runtime/realm.js';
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
  stylesheets: boolean;
}

// A stylesheet that takes longer than this does not hold up the page; it applies when it arrives
const STYLESHEET_WAIT_MS = 3000;
const MAX_STYLESHEETS = 100;
const MAX_IMPORT_DEPTH = 5;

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
  }

  private graph(): ModuleGraph {
    const baseUrl = this.page.baseUrl();
    return (this.modules ??= new ModuleGraph({
      fetcher: this.page.fetcher, baseUrl, importMap: parseImportMap(this.doc, baseUrl), pageUrl: this.page.url(), sandbox: () => this.page.sandbox(),
    }));
  }

  // ---- Markup of a navigation

  public async run(deadline: number, waitUntil: 'load' | 'domcontentloaded'): Promise<void> {
    const { doc, page } = this;
    const remaining = () => Math.max(1, deadline - Date.now());
    const sheets = this.loadStylesheets(remaining());
    const entries = this.collect(remaining);
    if (!entries) {
      await sheets;
      return;
    }
    const sandbox = page.sandbox();
    const { warnings, inOrder, deferred, asynced } = entries;
    for (const w of warnings) sandbox.log('warn', [w]);
    // Start every download at once; a failure (network, HTTP error, robots.txt) only drops that script
    for (const e of [...inOrder, ...deferred, ...asynced]) if (e.src) e.load = this.fetchScript(e.src, e.element, remaining());

    doc.readyState = 'loading';
    if (!(await this.runEntries(inOrder, sandbox))) return;
    this.ready('interactive');
    if (!(await this.runEntries(deferred, sandbox))) return;
    this.fire(doc, 'DOMContentLoaded', { bubbles: true });
    await new Promise<void>(r => setImmediate(r));
    const rest = async () => {
      if (!(await this.runEntries(asynced, sandbox))) return;
      await sheets;
      if (!this.current || sandbox.isDisposed) return;
      this.ready('complete');
      this.fireLoad(sandbox);
    };
    if (waitUntil === 'load') await rest();
    else rest().catch(err => sandbox.reportError('Uncaught', err));
  }

  // Scripts of the markup by the way they run; null when there are none
  private collect(remaining: () => number): { warnings: string[]; inOrder: Entry[]; deferred: Entry[]; asynced: Entry[] } | null {
    const inOrder: Entry[] = [];
    const deferred: Entry[] = [];
    const asynced: Entry[] = [];
    const warnings: string[] = [];
    for (const element of selectAll('script', this.doc)) {
      const kind = scriptKind(element);
      if (kind === 'data' || kind === 'nomodule') continue;
      const srcAttr = getAttr(element, 'src');
      const what = kind === 'module' ? 'Module script' : 'Script';
      let src: string | undefined;
      if (srcAttr !== null) {
        try { src = new URL(srcAttr.trim(), this.page.baseUrl()).toString(); } catch { warnings.push(`${what} with invalid src skipped: ${srcAttr}`); continue; }
        if (!loadable(src)) { warnings.push(`${what} with unsupported URL scheme skipped: ${src}`); continue; }
      }
      const code = src === undefined ? textOf(element) : undefined;
      if (code !== undefined && !code.trim()) continue;
      if (kind === 'module') {
        (hasAttr(element, 'async') ? asynced : deferred).push({ element, src: undefined, module: this.loadModule(src, code, remaining()) });
      } else if (src === undefined) inOrder.push({ element, code }); // async/defer have no effect on inline classic scripts
      else (hasAttr(element, 'async') ? asynced : hasAttr(element, 'defer') ? deferred : inOrder).push({ element, src });
    }
    return inOrder.length || deferred.length || asynced.length || warnings.length ? { warnings, inOrder, deferred, asynced } : null;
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
    const { page, doc } = this;
    return this.fetchText(src, 'Script', '*/*', getAttr(element, 'charset') ?? doc._charset, timeoutMs).then(
      resp => {
        if (resp.status >= 200 && resp.status < 300) return resp.body;
        if (this.current) page.sandbox().log('error', [`Failed to load script ${src}: HTTP ${resp.status}`]);
        return null;
      },
      err => {
        if (this.current) page.sandbox().log('error', [`Failed to load script ${src}: ${err?.message || err}`]);
        return null;
      },
    );
  }

  private async fetchText(url: string, type: 'Script' | 'Stylesheet', accept: string, charset?: string, timeoutMs?: number): Promise<Pick<FetchResponse, 'status' | 'body' | 'headers' | 'url'>> {
    const own = await inlineText(url);
    if (own !== null) return { status: 200, body: own, headers: {}, url };
    return this.page.fetcher.fetchResource(url, { timeoutMs, referer: this.page.url(), accept, type, charset });
  }

  // Runs scripts one after another: after each one its microtasks, with document.currentScript still set (HTML Standard,
  // "clean up after running script"). False when the page was left meanwhile
  private async runEntries(entries: Entry[], sandbox: V8Sandbox): Promise<boolean> {
    for (const e of entries) {
      const record = e.module ? await e.module : null;
      const code = e.module ? null : e.code ?? await e.load!;
      if (!this.current || sandbox.isDisposed) return false;
      if (record) this.runModule(record);
      else if (code !== null && code.trim()) await sandbox.runScriptElement({ code, element: e.element, filename: e.src });
      if (e.src !== undefined || (e.module && hasAttr(e.element, 'src'))) this.fire(e.element, record || code !== null ? 'load' : 'error');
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

  private ready(state: 'interactive' | 'complete'): void {
    this.doc.readyState = state;
    this.fire(this.doc, 'readystatechange');
  }

  // A document loaded without waiting (setContent) goes through the same states
  public finishSync(): void {
    if (!this.page.hasSandbox()) return;
    this.ready('interactive');
    this.fire(this.doc, 'DOMContentLoaded', { bubbles: true });
    this.ready('complete');
    this.fireLoad(this.page.sandbox());
  }

  private fireLoad(sandbox: V8Sandbox): void {
    const g = sandbox.globals;
    const code = this.doc.body && typeof g.onload !== 'function' ? getAttr(this.doc.body, 'onload') : null;
    if (code) sandbox.guard(() => { g.onload = this.doc.inlineHandlerCompiler?.(code); });
    const doc: any = this.doc;
    if (doc.__windowHears?.('load')) sandbox.guard(() => doc.__window(this.event('load', { target: doc })));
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
      try { src = new URL(srcAttr.trim(), this.page.baseUrl()).toString(); } catch { /* reported below */ }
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
    const preloads = selectAll('link[onload]', this.doc).filter(el => /preload/i.test(getAttr(el, 'rel') ?? ''));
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
    const done = this.fetchSheet(href, MAX_IMPORT_DEPTH, timeoutMs).then(sheet => {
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
      const resp = await this.fetchText(href, 'Stylesheet', 'text/css,*/*;q=0.1', this.doc._charset, timeoutMs);
      if (resp.status < 200 || resp.status >= 300) return null;
      // Browsers refuse a stylesheet that is declared as something else (an HTML error page)
      if (/^\s*(text\/html|application\/json)/i.test(resp.headers['content-type'] ?? '')) return null;
      css = resp.body;
      href = resp.url || href;
    } catch { return null; }
    return { css, imports: await this.loadImports(css, href, depth, timeoutMs) };
  }
}

const loadable = (url: string) => /^(https?|data|blob):/i.test(url);
