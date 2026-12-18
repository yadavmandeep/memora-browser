import crypto from 'node:crypto';
import { MemoraDocument, MemoraElement, MemoraNode } from '../dom/node.js';
import { parseHTML } from '../dom/parser.js';
import { V8Sandbox, MemoraStorage, PageScript, collectRunnableScripts, scriptKind } from '../runtime/v8-sandbox.js';
import { bundleModuleScript, parseImportMap } from '../runtime/esm-bundler.js';
import { installSandboxCompat } from '../cdp/dom-compat.js';
import { NetworkFetcher } from '../network/fetcher.js';
import { CookieJar } from '../network/cookie-jar.js';
import type { OrbisBrowser } from './browser.js';
import type { OrbisContext } from './context.js';
import { extractSemanticSnapshot } from '../distiller/semantic-tree.js';
import { SmartWaitOptions, SmartWaitResult } from '../types/index.js';
import { convertToMarkdown } from '../distiller/markdown.js';
import { detectDocumentKind, extractDocument, type DocumentExtraction } from '../distiller/document-extractor.js';
import { extractStructuredData, extractScrapedContent, extractLinks, StructuredPageData, ScrapedPageContent, LinksGraph } from '../distiller/structured-data.js';
import { extractWithSchema, DynamicExtractionSchema, UniversalExtractedData } from '../distiller/schema-extractor.js';
import {
  SemanticPageSnapshot,
  PageState,
  NetworkOptions,
  SnapshotOptions,
  PageDiff,
  FormFillOptions,
  FormFillResult,
  SessionData
} from '../types/index.js';
import { MarkdownOptions } from '../distiller/markdown.js';
import { computePageDiff } from '../distiller/diff.js';
import { saveSessionToFile, loadSessionFromFile, validateSessionData } from './session.js';
import { DispatcherPool } from '../network/proxy.js';
import { LocatorEngine, defaultLocatorEngine } from '../dom/locators.js';
import { detectChallenge, ChallengeSignal } from '../challenge/detector.js';
import { ChallengeDetectedError } from '../challenge/errors.js';
import { toFiles, InputFiles } from './files.js';
import { collectFormData } from '../dom/form-data.js';
import { buildDomSnapshot, linkedStylesheetUrls, type SnapshotStylesheet } from '../recorder/snapshot.js';
import type { FlightDomSnapshot } from '../recorder/types.js';

export interface NavigateOptions {
  timeoutMs?: number;
  method?: string;
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  // 'push' adds a history entry, 'replace' overwrites the current one, 'none' leaves history alone
  history?: 'push' | 'replace' | 'none';
  // After scripts ran, wait up to this long for the page's async work (fetch/XHR, promise
  // chains, short timers) to finish before goto() resolves. 0 disables. Default: page.settleTimeoutMs
  settleTimeoutMs?: number;
}

const MAX_SCRIPT_REDIRECTS = 5;
const DEFAULT_SETTLE_TIMEOUT_MS = 5000;

export class MemoraPage {
  public readonly id: string;
  public url: string = 'about:blank';
  public document: MemoraDocument;
  // JS context for the current document, created on first use (see the sandbox getter)
  private _sandbox: V8Sandbox | null = null;
  public fetcher: NetworkFetcher;
  public lastStatus: number = 200;
  public lastHeaders: Record<string, string> = {};
  // CAPTCHA / bot-management / rate-limit signal of the last navigation (null when none)
  public lastChallenge: ChallengeSignal | null = null;
  // Seconds requests to the challenged host are paused for (0 when the challenge doesn't block)
  public lastChallengeCooldownSec: number = 0;
  public browser?: OrbisBrowser;
  public context?: OrbisContext;
  private stealth: boolean;
  private network: NetworkOptions;
  private pool?: DispatcherPool;
  private history: string[] = [];
  private historyIndex: number = -1;
  // Default upper bound for the post-load settle phase of goto() (see NavigateOptions)
  public settleTimeoutMs: number = DEFAULT_SETTLE_TIMEOUT_MS;
  public lastSnapshot: SemanticPageSnapshot | null = null;
  public locatorEngine: LocatorEngine = defaultLocatorEngine;

  constructor(stealth: boolean = true, network: NetworkOptions = {}, pool?: DispatcherPool, cookieJar?: CookieJar) {
    this.id = crypto.randomUUID();
    this.stealth = stealth;
    this.network = network;
    this.pool = pool;
    this.fetcher = new NetworkFetcher(network, pool, cookieJar);
    this.document = this.adoptDocument(parseHTML('<!DOCTYPE html><html><head><title>Memora Empty Page</title></head><body></body></html>'));
  }

  // The V8 context (node:vm context + stealth script, ~1ms and a few hundred KB each) is only
  // built when something needs JS: a page <script>, an inline on* handler, evaluate() / CDP /
  // WebDriver script calls, storage or console access. Script-less pages never pay for it.
  // Console listeners (CDP clients); survive navigations, unlike the JS context
  private consoleListeners = new Set<(type: string, args: any[]) => void>();
  public onConsole(fn: (type: string, args: any[]) => void): () => void {
    this.consoleListeners.add(fn);
    return () => this.consoleListeners.delete(fn);
  }

  // localStorage / sessionStorage per origin, kept across navigations like a browser tab does
  private storages = new Map<string, { local: MemoraStorage; session: MemoraStorage }>();

  private storageFor(url: string): { local: MemoraStorage; session: MemoraStorage } {
    let origin = 'null';
    try {
      origin = new URL(url).origin;
    } catch {}
    let s = this.storages.get(origin);
    if (!s) {
      s = { local: new MemoraStorage(), session: new MemoraStorage() };
      this.storages.set(origin, s);
    }
    return s;
  }

  public get sandbox(): V8Sandbox {
    if (!this._sandbox) {
      this._sandbox = this.createSandbox();
      // DOM members and Web API classes page scripts expect (style, dataset, remove(), Event, Node, ...)
      installSandboxCompat(this);
    }
    return this._sandbox;
  }

  // Set when the current URL is a non-HTML document (PDF, Office, CSV, JSON...): the DOM holds the
  // extractor's HTML rendering and getMarkdown() returns the extractor's Markdown verbatim
  private documentView: DocumentExtraction | null = null;

  /** The extracted document when the page shows a PDF/DOCX/PPTX/XLSX/CSV/JSON/... response, else null */
  public getDocumentExtraction(): DocumentExtraction | null {
    return this.documentView;
  }

  // Installs a new document with a fresh (lazy) JS context, like a browser navigation
  private adoptDocument(doc: MemoraDocument): MemoraDocument {
    this.document = doc;
    this.documentView = null;
    // Unload the previous document's JS: its timers and in-flight requests must not keep running
    this._sandbox?.dispose();
    this._sandbox = null;
    doc.locationAccessor = () => this.url;
    // document.cookie: the context's jar, as seen from the page's current URL (http(s) only)
    doc.cookieAccessor = {
      get: () => (/^https?:/i.test(this.url) ? this.fetcher.cookieJar.scriptCookieString(this.url) : ''),
      set: (value: string) => {
        if (/^https?:/i.test(this.url)) this.fetcher.cookieJar.setFromScript(value, this.url);
      },
    };
    // Inline handlers (onclick="...") need the context; creating it replaces this compiler
    doc.inlineHandlerCompiler = (code: string) => {
      if (this.document !== doc) throw new Error('inline handler on a document that is no longer loaded');
      this.sandbox;
      return doc.inlineHandlerCompiler!(code);
    };
    return doc;
  }

  // Parses the HTML and runs its inline scripts synchronously (setContent / restoreState);
  // the JS context is only created if there are any
  private loadDocument(html: string): void {
    const doc = this.adoptDocument(parseHTML(html));
    const scripts = collectRunnableScripts(doc);
    if (scripts.length) this.sandbox.executeScriptElements(scripts);
  }

  // Navigation load: parses the HTML, then runs every classic <script> like a browser parser
  // does. External scripts are fetched in parallel (through this page's fetcher: proxy,
  // cookies, --obey-robots) but executed in document order, interleaved with inline ones;
  // defer scripts run after them and async scripts last. Module scripts are not supported
  // (skipped with a console warning); data blocks (JSON, templates...) never execute.
  // Script-less pages never create a JS context.
  private async loadDocumentWithScripts(html: string, deadline: number): Promise<void> {
    const doc = this.adoptDocument(parseHTML(html));
    const elements = doc.querySelectorAll('script');
    if (!elements.length) return;

    type Entry = { element: MemoraElement; code?: string; src?: string; load?: Promise<string | null> };
    const inOrder: Entry[] = [];
    const deferred: Entry[] = [];
    const asynced: Entry[] = [];
    const warnings: string[] = [];
    const baseUrl = this.baseUrlFor(doc);
    const importMap = parseImportMap(doc, baseUrl);

    for (const element of elements) {
      const kind = scriptKind(element);
      if (kind === 'data') continue;
      if (kind === 'module') {
        const isAsync = element.hasAttribute('async');
        const srcAttr = element.getAttribute('src');
        if (srcAttr === null) {
          const code = element.textContent;
          if (code && code.trim()) {
            const entry: Entry = { element, src: baseUrl };
            entry.load = bundleModuleScript({
              entryCode: code,
              entryUrl: baseUrl,
              baseUrl,
              fetcher: this.fetcher,
              importMap,
              timeoutMs: Math.max(1, deadline - Date.now())
            }).catch(err => {
              this.sandbox.log('error', [`Failed to bundle inline module: ${err?.message || err}`]);
              return null;
            });
            if (isAsync) asynced.push(entry);
            else deferred.push(entry);
          }
          continue;
        }

        let src: string;
        try {
          src = new URL(srcAttr.trim(), baseUrl).toString();
        } catch {
          warnings.push(`Module script with invalid src skipped: ${srcAttr}`);
          continue;
        }
        if (!/^https?:/.test(src)) {
          warnings.push(`Module script with unsupported URL scheme skipped: ${src}`);
          continue;
        }

        const entry: Entry = { element, src };
        entry.load = this.fetcher.fetchResource(src, {
          timeoutMs: Math.max(1, deadline - Date.now()),
          referer: this.url,
          accept: '*/*'
        }).then(async resp => {
          if (resp.status >= 200 && resp.status < 300) {
            // A module that fails to bundle is a page error, never a crash of the host process
            try {
              return await bundleModuleScript({
                entryCode: resp.body,
                entryUrl: src,
                baseUrl,
                fetcher: this.fetcher,
                importMap,
                timeoutMs: Math.max(1, deadline - Date.now())
              });
            } catch (err: any) {
              this.sandbox.log('error', [`Failed to bundle module script ${src}: ${err?.message || err}`]);
              return null;
            }
          }
          this.sandbox.log('error', [`Failed to load module script ${src}: HTTP ${resp.status}`]);
          return null;
        }, err => {
          this.sandbox.log('error', [`Failed to load module script ${src}: ${err?.message || err}`]);
          return null;
        });

        if (isAsync) asynced.push(entry);
        else deferred.push(entry);
        continue;
        continue;
      }
      const srcAttr = element.getAttribute('src');
      if (srcAttr === null) {
        // async/defer have no effect on inline classic scripts
        const code = element.textContent;
        if (code && code.trim()) inOrder.push({ element, code });
        continue;
      }
      let src: string;
      try {
        src = new URL(srcAttr.trim(), baseUrl).toString();
      } catch {
        warnings.push(`Script with invalid src skipped: ${srcAttr}`);
        continue;
      }
      if (!/^https?:/.test(src)) {
        warnings.push(`Script with unsupported URL scheme skipped: ${src}`);
        continue;
      }
      const entry: Entry = { element, src };
      if (element.hasAttribute('async')) asynced.push(entry);
      else if (element.hasAttribute('defer')) deferred.push(entry);
      else inOrder.push(entry);
    }

    const all = [...inOrder, ...deferred, ...asynced];
    if (!all.length && !warnings.length) return;
    const sandbox = this.sandbox;
    for (const w of warnings) sandbox.log('warn', [w]);
    if (!all.length) return;

    // Start every download at once; a failure (network, HTTP error, robots.txt) only drops that script
    for (const e of all) {
      if (e.load) continue;
      if (!e.src) continue;
      const src = e.src;
      e.load = this.fetcher.fetchResource(src, {
        timeoutMs: Math.max(1, deadline - Date.now()),
        referer: this.url,
        accept: '*/*',
      }).then(
        resp => {
          if (resp.status >= 200 && resp.status < 300) return resp.body;
          sandbox.log('error', [`Failed to load script ${src}: HTTP ${resp.status}`]);
          return null;
        },
        err => {
          sandbox.log('error', [`Failed to load script ${src}: ${err?.message || err}`]);
          return null;
        },
      );
    }

    // Execute in document order. Consecutive scripts whose source is available run in one
    // batch (one vm watchdog); the batch is flushed before waiting for the next download.
    let batch: PageScript[] = [];
    const flush = () => {
      if (batch.length && this.document === doc) sandbox.executeScriptElements(batch);
      batch = [];
    };
    for (const e of all) {
      if (e.code !== undefined) {
        batch.push({ code: e.code, element: e.element });
        continue;
      }
      flush();
      const code = await e.load!;
      if (this.document !== doc) return; // navigated away meanwhile
      if (code !== null && code.trim()) batch.push({ code, element: e.element, filename: e.src });
    }
    flush();
  }

  // <base href> aware document base URL
  private baseUrlFor(doc: MemoraDocument): string {
    const base = doc.querySelector('base[href]')?.getAttribute('href');
    if (base) {
      try { return new URL(base, this.url).toString(); } catch { /* ignore invalid base */ }
    }
    return this.url;
  }

  // Waits until the current document has no pending async work: in-flight fetch() and
  // their promise chains (body reads included), plus short one-shot timers (setInterval and
  // long timeouts are ignored). Resolves true when idle, false when timeoutMs elapsed first.
  // Pages that never created a JS context are idle immediately.
  public async waitForIdle(timeoutMs: number = this.settleTimeoutMs): Promise<boolean> {
    if (!this._sandbox) return true;
    return this._sandbox.waitForIdle(timeoutMs);
  }

  // Releases the page's JS context (timers, in-flight requests) and unregisters from browser/context
  public async smartWait(options: SmartWaitOptions = {}): Promise<SmartWaitResult> {
    const start = Date.now();
    const timeout = options.timeoutMs ?? this.settleTimeoutMs;
    const idle = await this.waitForIdle(timeout);
    return {
      settled: idle,
      networkIdle: idle,
      hydrated: true,
      mutationsQuiet: true,
      elapsedMs: Date.now() - start,
      frameworkDetected: 'Native AST Engine',
      reason: idle ? 'settled_quiescent' : 'timeout_elapsed'
    };
  }

  public close(): void {
    this._sandbox?.dispose();
    this.fetcher.abortInFlight();
    if (this.context) {
      this.context._detachPage(this.id);
    }
    if (this.browser) {
      this.browser._unregisterPage(this.id);
    }
  }

  private createSandbox(): V8Sandbox {
    const storage = this.storageFor(this.url);
    return new V8Sandbox(this.document, this.url, this.stealth, {
      localStorage: storage.local,
      sessionStorage: storage.session,
      userAgent: this.network.userAgent,
      onUrlChange: (u: string) => {
        this.url = u;
      },
      onConsole: (type: string, args: any[]) => {
        for (const fn of this.consoleListeners) fn(type, args);
      },
      // Page fetch()/XHR goes through the same proxy, cookies and headers as navigations
      fetch: (input: any, init?: any) => this.fetcher.pageFetch(input, init, this.url),
      webSocket: (url: string, protocols: string[]) => this.fetcher.openWebSocket(url, protocols, this.url),
    });
  }

  public async goto(url: string, timeoutOrOpts: number | NavigateOptions = {}): Promise<{ status: number; url: string }> {
    const opts: NavigateOptions = typeof timeoutOrOpts === 'number' ? { timeoutMs: timeoutOrOpts } : timeoutOrOpts;
    let target = this.url !== 'about:blank' ? new URL(url, this.url).toString() : url;
    let request = { method: opts.method, body: opts.body, headers: opts.headers };
    let historyMode = opts.history || 'push';
    // --http-timeout / network.timeoutMs applies unless the caller passes its own
    const timeoutMs = opts.timeoutMs ?? this.network.timeoutMs ?? 20000;
    if (/^about:blank\b/i.test(target)) {
      this.adoptDocument(parseHTML('<html><head></head><body></body></html>'));
      this.url = 'about:blank';
      this.lastStatus = 200;
      this.lastChallenge = null;
      this.recordHistory(this.url, opts.history || 'push');
      return { status: 200, url: this.url };
    }
    const settleMs = opts.settleTimeoutMs ?? this.settleTimeoutMs;

    for (let i = 0; i <= MAX_SCRIPT_REDIRECTS; i++) {
      const deadline = Date.now() + timeoutMs;
      const resp = await this.fetcher.request(target, { ...request, timeoutMs });
      this.url = resp.url;
      this.lastStatus = resp.status;
      this.lastHeaders = resp.headers;
      // Documents (PDF, Office, CSV, JSON, images...): extract instead of parsing as HTML; no scripts
      const docKind = resp.rawBody ? detectDocumentKind({ bytes: resp.rawBody, contentType: resp.contentType, url: resp.url }) : null;
      if (docKind && resp.rawBody) {
        this.lastChallenge = null;
        this.lastChallengeCooldownSec = this.fetcher.recordChallenge(null);
        this.recordHistory(this.url, historyMode);
        const extracted = extractDocument({ bytes: resp.rawBody, contentType: resp.contentType, url: resp.url }, {}, docKind);
        this.adoptDocument(parseHTML(extracted.html));
        this.documentView = extracted;
        break;
      }
      this.lastChallenge = detectChallenge({ url: resp.url, status: resp.status, headers: resp.headers, html: resp.body });
      this.lastChallengeCooldownSec = this.fetcher.recordChallenge(this.lastChallenge);
      this.recordHistory(this.url, historyMode);

      // Challenge pages need browser APIs the sandbox doesn't have and never complete; running
      // their scripts only burns the navigation timeout. Keep the markup for inspection only.
      if (this.lastChallenge?.blocking) {
        this.adoptDocument(parseHTML(resp.body));
        if (this.network.onChallenge === 'stop') {
          throw new ChallengeDetectedError(this.lastChallenge, this.lastChallengeCooldownSec);
        }
        break;
      }

      // Parse HTML into high-speed DOM, then run its scripts (inline + external; SPAs /
      // client-side hydration) in a fresh V8 context
      await this.loadDocumentWithScripts(resp.body, deadline);

      // Settle: let the fetch()/promise/timer work the scripts started finish before "load",
      // bounded by the settle timeout and never past the navigation timeout
      if (this._sandbox && settleMs > 0) {
        const budget = Math.min(settleMs, deadline - Date.now());
        if (budget > 0) await this._sandbox.waitForIdle(budget);
      }

      // Scripts that assign window.location trigger a follow-up navigation
      const pending = this.takePendingNavigation();
      if (!pending || pending === this.url) break;
      target = pending;
      request = { method: 'GET', body: undefined, headers: undefined };
      historyMode = 'replace';
    }

    return { status: this.lastStatus, url: this.url };
  }

  private recordHistory(url: string, mode: 'push' | 'replace' | 'none'): void {
    if (mode === 'none') return;
    if (mode === 'replace' && this.historyIndex >= 0) {
      this.history[this.historyIndex] = url;
      return;
    }
    this.history = this.history.slice(0, this.historyIndex + 1);
    this.history.push(url);
    this.historyIndex = this.history.length - 1;
  }

  public canGoBack(): boolean {
    return this.historyIndex > 0;
  }

  public canGoForward(): boolean {
    return this.historyIndex < this.history.length - 1;
  }

  public async back(): Promise<{ status: number; url: string } | null> {
    if (!this.canGoBack()) return null;
    this.historyIndex--;
    return this.goto(this.history[this.historyIndex], { history: 'none' });
  }

  public async forward(): Promise<{ status: number; url: string } | null> {
    if (!this.canGoForward()) return null;
    this.historyIndex++;
    return this.goto(this.history[this.historyIndex], { history: 'none' });
  }

  // Click with browser default actions: follows links, submits forms, toggles
  // checkboxes/radios and selects <option>s. Returns true when it navigated.
  public async activate(target: string | MemoraElement): Promise<boolean> {
    const elem = typeof target === 'string' ? this.resolveElement(target) : target;
    if (!elem) throw new Error(`Element "${target}" not found`);

    const prevChecked = elem.hasAttribute('checked');
    const type = (elem.getAttribute('type') || '').toLowerCase();
    const isCheckable = elem.localName === 'input' && (type === 'checkbox' || type === 'radio');

    // Checkbox/radio state flips before listeners run, as in browsers
    if (isCheckable) this.setChecked(elem, type === 'radio' ? true : !prevChecked);

    const notPrevented = elem.click();

    if (!notPrevented) {
      if (isCheckable) this.setChecked(elem, prevChecked);
      return false;
    }
    if (isCheckable) {
      elem.dispatchEvent({ type: 'input', target: elem, bubbles: true });
      elem.dispatchEvent({ type: 'change', target: elem, bubbles: true });
    }

    if (elem.localName === 'option') {
      this.selectOption(elem);
      return false;
    }

    // Navigation requested by a click handler (location.href = ...)
    const pending = this.takePendingNavigation();
    if (pending) {
      await this.goto(pending);
      return true;
    }

    const link = closest(elem, e => e.localName === 'a' && e.hasAttribute('href'));
    if (link) {
      const href = link.getAttribute('href')!;
      if (href.startsWith('#') || href.toLowerCase().startsWith('javascript:')) return false;
      await this.goto(new URL(href, this.url).toString());
      return true;
    }

    const isSubmitter =
      (elem.localName === 'button' && (type === '' || type === 'submit')) ||
      (elem.localName === 'input' && (type === 'submit' || type === 'image'));
    if (isSubmitter && !elem.hasAttribute('disabled')) {
      const form = this.formOwner(elem);
      if (form) return this.submitForm(form, elem);
    }
    return false;
  }

  private setChecked(elem: MemoraElement, checked: boolean): void {
    if (checked) {
      const type = (elem.getAttribute('type') || '').toLowerCase();
      const name = elem.getAttribute('name');
      if (type === 'radio' && name) {
        const scope = this.formOwner(elem) || this.document;
        for (const other of scope.querySelectorAll(`input[type="radio"]`)) {
          if (other !== elem && other.getAttribute('name') === name) other.removeAttribute('checked');
        }
      }
      elem.setAttribute('checked', '');
    } else {
      elem.removeAttribute('checked');
    }
  }

  public selectOption(option: MemoraElement): void {
    const select = closest(option, e => e.localName === 'select');
    if (select && !select.hasAttribute('multiple')) {
      for (const o of select.querySelectorAll('option')) o.removeAttribute('selected');
      option.setAttribute('selected', '');
    } else if (option.hasAttribute('selected')) {
      option.removeAttribute('selected');
    } else {
      option.setAttribute('selected', '');
    }
    if (select) {
      select.dispatchEvent({ type: 'input', target: select, bubbles: true });
      select.dispatchEvent({ type: 'change', target: select, bubbles: true });
    }
  }

  public formOwner(elem: MemoraElement): MemoraElement | null {
    const formId = elem.getAttribute('form');
    if (formId) {
      const byId = this.document.querySelector(`form[id="${formId.replace(/"/g, '\\"')}"]`);
      if (byId) return byId;
    }
    return closest(elem, e => e.localName === 'form');
  }

  // Implicit/explicit form submission: fires "submit", then navigates with the form data
  public async submitForm(form: MemoraElement, submitter?: MemoraElement): Promise<boolean> {
    const event: any = {
      type: 'submit',
      target: form,
      submitter,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    form.dispatchEvent(event);
    if (event.defaultPrevented) {
      const pending = this.takePendingNavigation();
      if (pending) {
        await this.goto(pending);
        return true;
      }
      return false;
    }

    const entries = collectFormData(form, this.document, submitter);
    const params = new URLSearchParams();
    for (const [name, value] of entries) {
      // Non-multipart submissions send a file's name only, as browsers do
      params.append(name, typeof value === 'string' ? value : value.name);
    }

    const method = ((submitter?.getAttribute('formmethod') || form.getAttribute('method') || 'get')).toUpperCase();
    const actionAttr = submitter?.getAttribute('formaction') || form.getAttribute('action') || this.url;
    let action: URL;
    try {
      action = new URL(actionAttr, this.url);
    } catch {
      // e.g. a relative action on an about:blank document: browsers don't navigate either
      return false;
    }

    const enctype = (submitter?.getAttribute('formenctype') || form.getAttribute('enctype') || '').toLowerCase();
    if (method === 'POST' && enctype === 'multipart/form-data') {
      const { body, contentType } = await encodeMultipart(entries);
      await this.goto(action.toString(), {
        method: 'POST',
        body,
        headers: { 'Content-Type': contentType, 'Origin': new URL(this.url).origin, 'Referer': this.url },
      });
    } else if (method === 'POST') {
      await this.goto(action.toString(), {
        method: 'POST',
        body: params.toString(),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': new URL(this.url).origin, 'Referer': this.url },
      });
    } else {
      action.search = params.toString();
      await this.goto(action.toString());
    }
    return true;
  }

  public setContent(html: string, url: string = 'about:blank'): void {
    this.url = url;
    this.loadDocument(html);
  }

  // Location change requested by page JS (none possible if no context was ever created)
  public takePendingNavigation(): string | null {
    return this._sandbox ? this._sandbox.takePendingNavigation() : null;
  }

  public title(): string {
    return this.document.title;
  }

  public content(): string {
    // Serialize like a browser: doctype + the document's children (the <html> element),
    // not the synthetic "#document" node itself
    return `<!DOCTYPE html>${this.document.innerHTML}`;
  }

  public evaluate(script: string): any {
    return this.sandbox.evaluate(script);
  }

  public querySelector(selector: string): MemoraElement | null {
    return this.document.querySelector(selector);
  }

  public querySelectorAll(selector: string): MemoraElement[] {
    return this.document.querySelectorAll(selector);
  }

  // Resolve target element using the modular LocatorEngine (Action IDs, labels, text, xpath, role, testid, css)
  public resolveElement(target: string): MemoraElement | null {
    return this.locatorEngine.resolve(target, {
      document: this.document,
      // Resolving must not move the diff() baseline
      getSemanticSnapshot: () => this.peekSemanticSnapshot(),
      lastSnapshot: () => (this.lastSnapshot && this.lastSnapshot.url === this.url ? this.lastSnapshot : null),
    });
  }

  // Clicks like a person: runs the page's handlers, then follows a link or submits a form (0.2.0: async)
  public async click(target: string): Promise<boolean> {
    const elem = this.resolveElement(target);
    if (!elem) return false;
    await this.activate(elem);
    return true;
  }

  public selectDropdownOption(target: string | MemoraElement, valueOrText: string): boolean {
    const elem = typeof target === 'string' ? this.resolveElement(target) : target;
    if (!elem) return false;

    // Case 1: elem is directly a <select>
    if (elem.localName.toLowerCase() === 'select') {
      const options = elem.querySelectorAll('option');
      const valLower = valueOrText.trim().toLowerCase();
      
      let matchedOption = options.find(o => (o.getAttribute('value') || '').toLowerCase() === valLower);
      if (!matchedOption) {
        matchedOption = options.find(o => o.textContent.trim().toLowerCase() === valLower);
      }
      if (!matchedOption) {
        matchedOption = options.find(o => o.textContent.trim().toLowerCase().includes(valLower));
      }

      if (matchedOption) {
        this.selectOption(matchedOption);
        return true;
      }
      return false;
    }

    // Case 2: elem is an <option>
    if (elem.localName.toLowerCase() === 'option') {
      this.selectOption(elem);
      return true;
    }

    // Case 3: elem is a custom dropdown trigger (combobox, button, div)
    elem.click();
    
    // Look for options in document or within elem
    const candidates = this.document.querySelectorAll('[role="option"], [role="menuitem"], li, .dropdown-item, .select-option');
    const valLower = valueOrText.trim().toLowerCase();
    const matched = candidates.find(c => c.textContent.trim().toLowerCase() === valLower || c.textContent.trim().toLowerCase().includes(valLower));
    if (matched) {
      matched.click();
      return true;
    }

    return false;
  }

  // Self-contained, script-free HTML+CSS copy of the page (test-failure evidence). Linked stylesheets
  // are fetched through this page's fetcher (same proxy, cookies, firewall rules), at most 8,
  // 3 s each; failures are skipped and their <link> stays (a <base href> lets it load later).
  public async captureDomSnapshot(options: { maxBytes?: number } = {}): Promise<FlightDomSnapshot> {
    const html = this.content();
    const url = this.url;
    const stylesheets: SnapshotStylesheet[] = [];
    if (/^https?:/i.test(url)) {
      const results = await Promise.allSettled(linkedStylesheetUrls(html, url).map(async (href) => {
        const res = await this.fetcher.fetchResource(href, { timeoutMs: 3000, referer: url, accept: 'text/css,*/*;q=0.1' });
        return res.status >= 200 && res.status < 300 ? { href, css: res.body } : null;
      }));
      for (const r of results) if (r.status === 'fulfilled' && r.value) stylesheets.push(r.value);
    }
    return buildDomSnapshot({ html, url, stylesheets, maxBytes: options.maxBytes });
  }

  // Real screenshot (PNG/JPEG) of the page or one element: the HTML+CSS snapshot rendered by the
  // installed Chrome/Edge (headless, JS off; see engine/screenshot-renderer.ts). Throws when no
  // Chrome/Edge is installed or ORBIS_SCREENSHOTS=0.
  public async screenshot(options: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; element?: string | MemoraElement } = {}): Promise<Buffer> {
    let marked: MemoraElement | null = null;
    if (options.element) {
      marked = typeof options.element === 'string' ? this.resolveElement(options.element) : options.element;
      if (!marked) throw new Error(`Element "${options.element}" not found`);
      marked.setAttribute('data-orbis-screenshot-target', '');
    }
    let snapshot: FlightDomSnapshot;
    try {
      snapshot = await this.captureDomSnapshot();
    } finally {
      marked?.removeAttribute('data-orbis-screenshot-target');
    }
    const { renderSnapshotImage } = await import('./screenshot-renderer.js');
    const image = await renderSnapshotImage(snapshot.html, {
      width: 1280,
      height: 720,
      fullPage: options.fullPage,
      format: options.format,
      quality: options.quality,
      elementSelector: marked ? '[data-orbis-screenshot-target]' : undefined,
      allowRequest: (url) => this.fetcher.isAllowedSubresource(url),
    });
    if (!image) throw new Error('Screenshots need Google Chrome or Microsoft Edge installed (Memora renders the page with it). ORBIS_SCREENSHOTS=0 also disables them.');
    return image;
  }

  // <input type=file> selection (Playwright setInputFiles / CDP DOM.setFileInputFiles / WebDriver sendKeys).
  // Reads local paths: only for callers that already run code on this machine, never for MCP agents.
  public async setInputFiles(target: string | MemoraElement, files: InputFiles): Promise<void> {
    const elem = typeof target === 'string' ? this.resolveElement(target) : target;
    if (!elem) throw new Error(`Element "${target}" not found`);
    if (!elem.isFileInput) throw new Error('Node is not an HTMLInputElement of type "file"');
    if (elem.hasAttribute('disabled')) throw new Error('Cannot set files on a disabled input');
    const list = await toFiles(files);
    if (list.length > 1 && !elem.hasAttribute('multiple')) {
      throw new Error('Non-multiple file input can only accept single file');
    }
    elem.files = list;
    elem.dispatchEvent({ type: 'input', target: elem, bubbles: true, composed: true });
    elem.dispatchEvent({ type: 'change', target: elem, bubbles: true });
  }

  public type(target: string, text: string): boolean {
    const elem = this.resolveElement(target);
    if (!elem) return false;

    // If target is a <select>, auto-delegate to selectDropdownOption
    if (elem.localName.toLowerCase() === 'select') {
      return this.selectDropdownOption(elem, text);
    }

    elem.value = text;
    elem.dispatchEvent({
      type: 'input',
      target: elem,
      bubbles: true,
      cancelable: false
    });
    elem.dispatchEvent({
      type: 'change',
      target: elem,
      bubbles: true,
      cancelable: false
    });
    return true;
  }

  // Challenge signal of the last navigation, null when the page loaded without one
  public challenge(): ChallengeSignal | null {
    return this.lastChallenge;
  }

  public async reload(): Promise<{ status: number; url: string }> {
    if (!this.url || this.url === 'about:blank') {
      return { status: 200, url: this.url };
    }
    return this.goto(this.url, { history: 'replace' });
  }

  public getLogs(): Array<{ type: string; text: string; timestamp: number }> {
    return this._sandbox ? [...this._sandbox.logs] : [];
  }

  public clearLogs(): void {
    if (this._sandbox) this._sandbox.logs.length = 0;
  }

  public extract(selector: string, attribute?: string, limit: number = 50): any[] {
    const elements = this.querySelectorAll(selector).slice(0, limit);
    return elements.map(el => {
      if (attribute === 'text' || attribute === 'textContent') {
        return el.textContent.trim();
      }
      if (attribute === 'html' || attribute === 'innerHTML') {
        return el.innerHTML;
      }
      if (attribute) {
        return el.getAttribute(attribute);
      }
      return {
        tag: el.localName,
        text: el.textContent.trim().replace(/\s+/g, ' '),
        attributes: Object.fromEntries(el.attributeMap)
      };
    });
  }

  public getSemanticSnapshot(options: SnapshotOptions = {}): SemanticPageSnapshot {
    const snap = extractSemanticSnapshot(this.document, this.url, options);
    this.lastSnapshot = snap;
    return snap;
  }

  // Same snapshot, without moving the diff() baseline
  public peekSemanticSnapshot(options: SnapshotOptions = {}): SemanticPageSnapshot {
    return extractSemanticSnapshot(this.document, this.url, options);
  }

  public getMarkdown(options: MarkdownOptions = {}): string {
    // A focus/exclude selector targets the rendered document; otherwise return the exact extraction
    if (this.documentView && !options.focusSelector && !options.excludeSelectors?.length) return this.documentView.markdown;
    return convertToMarkdown(this.document, { baseUrl: this.url, ...options });
  }

  public diff(previous?: SemanticPageSnapshot, options?: SnapshotOptions): PageDiff {
    const prev = previous || this.lastSnapshot;
    const current = this.getSemanticSnapshot(options);
    return computePageDiff(prev, current);
  }

  public async fillForm(options: FormFillOptions): Promise<FormFillResult> {
    // 1. Recursive sequence support (multi-step or chained interactions)
    if (options.steps && options.steps.length > 0) {
      const allFilled: string[] = [];
      const allSkipped: string[] = [];
      let anySubmitted = false;
      let allSucceeded = true;
      let lastUrl = this.url;
      let lastTitle = this.title();

      for (const step of options.steps) {
        const stepRes = await this.fillForm(step);
        allFilled.push(...stepRes.filled);
        allSkipped.push(...stepRes.skipped);
        if (stepRes.submitted) anySubmitted = true;
        if (!stepRes.success) allSucceeded = false;
        lastUrl = stepRes.url;
        lastTitle = stepRes.title;
        // Natural micro-turn pause for DOM to settle after step interaction
        await new Promise(r => setTimeout(r, 20));
      }

      return {
        success: allSucceeded,
        filled: allFilled,
        skipped: allSkipped,
        fieldsFilled: allFilled.length,
        submitted: anySubmitted,
        url: lastUrl,
        title: lastTitle
      };
    }

    // 2. Autonomous, self-healing field population
    const filled: string[] = [];
    const skipped: string[] = [];
    const fields = options.fields || {};

    for (const [target, val] of Object.entries(fields)) {
      const elem = this.resolveElement(target);
      if (!elem) {
        // Target not present on current screen -> gracefully record as skipped without crashing
        skipped.push(target);
        continue;
      }

      const type = (elem.getAttribute('type') || '').toLowerCase();
      if (elem.localName === 'input' && (type === 'checkbox' || type === 'radio')) {
        const shouldCheck = val === 'true' || val === '1' || val === 'yes' || val === 'checked' || val === 'on';
        this.setChecked(elem, shouldCheck);
        elem.dispatchEvent({ type: 'input', target: elem, bubbles: true });
        elem.dispatchEvent({ type: 'change', target: elem, bubbles: true });
      } else if (elem.localName === 'select') {
        const option = elem.querySelector(`option[value="${val}"]`) ||
          elem.querySelectorAll('option').find(o => o.textContent.trim() === val);
        if (option) {
          this.selectOption(option);
        } else {
          elem.value = val;
          elem.dispatchEvent({ type: 'change', target: elem, bubbles: true });
        }
      } else if (elem.getAttribute('contenteditable') === 'true' || elem.getAttribute('contenteditable') === '') {
        elem.textContent = val;
        elem.dispatchEvent({ type: 'input', target: elem, bubbles: true });
        elem.dispatchEvent({ type: 'change', target: elem, bubbles: true });
      } else {
        this.type(target, val);
      }
      filled.push(target);
    }

    // 3. Trigger submit / next action if specified
    let submitted = false;
    const submitTarget = options.submitActionId ?? options.submit;
    const submitRequested = submitTarget !== undefined && submitTarget !== false;
    if (submitRequested) {
      if (typeof submitTarget === 'string') {
        const submitElem = this.resolveElement(submitTarget);
        if (submitElem) {
          if (submitElem.localName === 'form') {
            await this.submitForm(submitElem);
          } else {
            await this.activate(submitElem);
          }
          submitted = true;
        }
      } else if (submitTarget === true && filled.length > 0) {
        // Find form of first filled element or first form on page
        const firstElem = this.resolveElement(filled[0]);
        let form = firstElem ? closest(firstElem, e => e.localName === 'form') : null;
        if (!form) form = this.document.querySelector('form');
        if (form) {
          await this.submitForm(form);
          submitted = true;
        }
      }
    }

    return {
      // Only a full fill (no skipped fields) plus any requested submit counts as success
      success: skipped.length === 0 && (!submitRequested || submitted),
      filled,
      skipped,
      fieldsFilled: filled.length,
      submitted,
      url: this.url,
      title: this.title()
    };
  }

  public dumpSession(): SessionData {
    return {
      version: 1,
      createdAt: new Date().toISOString(),
      url: this.url,
      cookies: this.fetcher.dumpCookies(this.url),
      cookieList: this.fetcher.cookieJar.list(),
      localStorage: this._sandbox ? this._sandbox.localStorage.dump() : {},
      sessionStorage: this._sandbox ? this._sandbox.sessionStorage.dump() : {},
    };
  }

  public restoreSession(session: SessionData): void {
    validateSessionData(session);
    // Full cookie list (0.2.0+ files) keeps each cookie's site; an old name → value map belongs to the saved URL
    if (Array.isArray(session.cookieList)) this.fetcher.cookieJar.restore(session.cookieList);
    else this.fetcher.restoreCookies(session.cookies, /^https?:/.test(session.url || '') ? session.url : undefined);
    this.sandbox.localStorage.restore(session.localStorage);
    this.sandbox.sessionStorage.restore(session.sessionStorage);
  }

  public saveSession(filePath: string): void {
    saveSessionToFile(filePath, this.dumpSession());
  }

  public loadSession(filePath: string): void {
    this.restoreSession(loadSessionFromFile(filePath));
  }

  public async waitForSelector(
    selector: string,
    options: { timeoutMs?: number; state?: 'attached' | 'visible' } = {}
  ): Promise<MemoraElement> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const state = options.state ?? 'visible';
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const el = this.resolveElement(selector);
      if (el) {
        if (state === 'attached') return el;
        const isHidden = el.hasAttribute('hidden') ||
          el.getAttribute('aria-hidden') === 'true' ||
          /display\s*:\s*none/i.test(el.getAttribute('style') || '');
        if (!isHidden) return el;
      }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Timeout waiting for selector "${selector}" to be ${state} (${timeoutMs}ms)`);
  }

  public async waitForFunction(
    fn: string | (() => boolean),
    options: { timeoutMs?: number; pollIntervalMs?: number } = {}
  ): Promise<boolean> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const interval = options.pollIntervalMs ?? 50;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      let result: any;
      if (typeof fn === 'function') {
        result = fn();
      } else {
        // evaluate() returns a remote-object description; its value (not the description) is the answer
        const evalRes = this.evaluate(fn);
        const r = evalRes && evalRes.success ? evalRes.result : undefined;
        result = r && typeof r === 'object' && 'type' in r
          ? (r.type === 'undefined' || r.type === 'null' ? false : 'value' in r ? r.value : true)
          : r;
      }
      if (result) return true;
      await new Promise(r => setTimeout(r, interval));
    }
    throw new Error(`Timeout waiting for condition (${timeoutMs}ms)`);
  }

  public async settleOnDOMMutation(options: { quietPeriodMs?: number; timeoutMs?: number } = {}): Promise<boolean> {
    const quietMs = options.quietPeriodMs ?? 200;
    const timeoutMs = options.timeoutMs ?? 5000;
    return this.waitForIdle(Math.min(quietMs, timeoutMs));
  }

  public getStructuredData(): StructuredPageData {
    return extractStructuredData(this.document, this.url);
  }

  public getScrapedContent(): ScrapedPageContent {
    return extractScrapedContent(this.document, this.url);
  }

  public getLinks(): LinksGraph {
    return extractLinks(this.document, this.url);
  }

  public extractSchema(schema?: DynamicExtractionSchema): UniversalExtractedData {
    return extractWithSchema(this.document, this.url, schema);
  }

  public dumpState(): PageState {
    return {
      url: this.url,
      html: this.document.outerHTML,
      cookies: this.fetcher.dumpCookies(this.url),
      cookieList: this.fetcher.cookieJar.list(),
      localStorage: this._sandbox ? this._sandbox.localStorage.dump() : {},
      sessionStorage: this._sandbox ? this._sandbox.sessionStorage.dump() : {},
    };
  }

  public restoreState(state: PageState): void {
    this.setContent(state.html, state.url);
    if (Array.isArray(state.cookieList)) this.fetcher.cookieJar.restore(state.cookieList);
    else this.fetcher.restoreCookies(state.cookies, /^https?:/.test(state.url || '') ? state.url : undefined);
    this.sandbox.localStorage.restore(state.localStorage);
    this.sandbox.sessionStorage.restore(state.sessionStorage);
  }

  public fork(options?: { isolated?: boolean }): MemoraPage {
    const cookieJar = options?.isolated ? undefined : this.fetcher.cookieJar.clone();
    const cloned = new MemoraPage(this.stealth, this.network, this.pool, cookieJar);
    const state = this.dumpState();
    cloned.restoreState(state);

    if (this.browser) {
      cloned.browser = this.browser;
      if (options?.isolated) {
        const isolatedCtx = this.browser.newContext();
        cloned.context = isolatedCtx;
        isolatedCtx._attachPage(cloned);
      } else if (this.context) {
        cloned.context = this.context;
        this.context._attachPage(cloned);
      }
      this.browser._registerPage(cloned);
    }

    return cloned;
  }
}

function closest(elem: MemoraElement, test: (e: MemoraElement) => boolean): MemoraElement | null {
  let cur: MemoraElement | null = elem;
  while (cur && cur.nodeType === 1) {
    if (test(cur)) return cur;
    cur = cur.parentNode;
  }
  return null;
}

export { collectFormData };

// multipart/form-data body per the HTML spec (binary-safe; empty file selections keep filename="")
export async function encodeMultipart(entries: Array<[string, string | File]>): Promise<{ body: Uint8Array; contentType: string }> {
  const boundary = `----OrbisFormBoundary${crypto.randomBytes(12).toString('hex')}`;
  const esc = (v: string) => v.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
  const CRLF = '\r\n';
  const parts: Buffer[] = [];
  for (const [name, value] of entries) {
    if (typeof value === 'string') {
      const text = value.replace(/\r\n|\r|\n/g, CRLF);
      parts.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="${esc(name)}"${CRLF}${CRLF}${text}${CRLF}`));
    } else {
      parts.push(Buffer.from(`--${boundary}${CRLF}Content-Disposition: form-data; name="${esc(name)}"; filename="${esc(value.name)}"${CRLF}Content-Type: ${value.type || 'application/octet-stream'}${CRLF}${CRLF}`));
      parts.push(Buffer.from(await value.arrayBuffer()));
      parts.push(Buffer.from(CRLF));
    }
  }
  parts.push(Buffer.from(`--${boundary}--${CRLF}`));
  return { body: new Uint8Array(Buffer.concat(parts)), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * ⬡ OrbisPage — Active Page context in Orbis Browser
 */
export const OrbisPage = MemoraPage;
export type OrbisPage = MemoraPage;
