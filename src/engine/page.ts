import { selectAll, frameElements, selectOne } from '../dom/selector.js';
import crypto from 'node:crypto';
import { MemoraDocument, MemoraElement, MemoraNode, baseHref, choose, domVersion, dropState, getAttr, hasAttr, removeAttr, setAttr, writeValue } from '../dom/node.js';
import { DocumentParser, newDocument } from '../dom/parser.js';
import { XmlError, parseXML, serializeXML } from '../dom/xml.js';
import { V8Sandbox, MemoraStorage } from '../runtime/v8-sandbox.js';
import { SessionHistory, type HistoryEntry } from '../runtime/session-history.js';
import { createWorkerSandbox } from '../runtime/worker-scope.js';
import { copyDatabases } from '../runtime/indexed-db.js';
import type { WorkerKind } from '../runtime/page-host.js';
import { counters } from './metrics.js';
import type { PageTiming } from '../runtime/page-performance.js';
import { registrableDomain } from './engine-fallback.js';
import { closeDialog } from '../dom/html-members.js';
import { clickOn, keepInitial } from './activation.js';
import { formOf, radioGroupOf } from '../dom/form-owner.js';
import { invalidControls, validationMessage } from '../dom/form-controls.js';
import { isCrossSite, parseReferrerPolicy, type Initiator } from '../network/site.js';
import { describeView } from './ready-view.js';
import { DocumentLoader } from './document-loader.js';
import { mediaChanged, visibilityOf } from '../dom/style.js';
import { displayName, encodeForm, encodeText } from '../network/charset.js';
import { withShadowRoots } from '../dom/node.js';
import { PageRealm } from '../runtime/realm.js';
import { setTextValue, installPrototypeCompat, installSandboxCompat } from '../cdp/dom-compat.js';
import { NetworkFetcher, type FetchResponse } from '../network/fetcher.js';
import { CookieJar } from '../network/cookie-jar.js';
import type { OrbisBrowser } from './browser.js';
import type { OrbisContext } from './context.js';
import { extractSemanticSnapshot, extractFramedSnapshot, type SnapshotPart } from '../distiller/semantic-tree.js';
import { RefRegistry } from '../distiller/refs.js';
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
  SessionData,
  FrameInfo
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
import type { EmulationState } from './agent-api.js';
import { acceptLanguageFor, baselineEnv, envFromEmulation, evaluateMediaQuery, type SandboxEnv, type ScreenSize } from './native-emulation.js';
import { fire } from '../cdp/input.js';
import { ancestorOrigins, installFrameWindows, isInside, sameOriginPages } from './frame-windows.js';
import { isElementRendered } from '../cdp/dom-compat.js';


// An init script containing this marker also runs on pages without scripts of their own (the JS
// context is otherwise only created when the page has scripts, to keep script-free pages cheap)
export const INIT_ALWAYS_MARKER = '/*orbis:init-always*/';
export interface NavigateOptions {
  timeoutMs?: number;
  method?: string;
  body?: string | Uint8Array;
  headers?: Record<string, string>;
  // 'push' adds a history entry, 'replace' overwrites the current one, 'none' leaves history alone
  history?: 'push' | 'replace' | 'none';
  // The same page again (reload())
  reload?: boolean;
  // With 'none': the entry of the history this loads again
  entry?: HistoryEntry;
  // After scripts ran, wait up to this long for the page's async work (fetch/XHR, promise
  // chains, short timers) to finish before goto() resolves. 0 disables. Default: page.settleTimeoutMs
  settleTimeoutMs?: number;
  // Navigation completion mode:
  //   'commit'           — parse the HTML only; scripts never run (server-rendered pages, docs, RAG)
  //   'domcontentloaded' — inline, blocking, defer and module scripts ran; async scripts keep loading in the background
  //   'load' (default)   — async scripts ran too, then the page settled (settleTimeoutMs)
  //   'ready'            — like 'load', but settling does not wait for prefetches and for requests and timers of other
  //                        sites' scripts once the page shows content that stopped changing
  // Script downloads are bounded by the navigation timeout only.
  // Default: network.waitUntil, else 'load'
  waitUntil?: 'load' | 'ready' | 'domcontentloaded' | 'commit';
  // The raw response of the first request (status, headers, undecoded body text), e.g. to read a 402 offer
  onResponse?: (resp: FetchResponse) => void;
  // The page whose link, form or script asks for this. Left out, the navigation counts as the user's own, like an
  // address typed into the address bar: SameSite cookies are sent and no Referer is
  initiator?: Initiator;
}

// An <iframe>/<frame> of this page loaded into its own MemoraPage (own document and JS context)
interface FrameRecord {
  id: string;
  element: MemoraElement;
  src: string;
  page: MemoraPage | null;
  loading: Promise<void> | null;
  error?: string;
  history?: SessionHistory;
}

// Safety guard against runaway nesting (a frame that embeds frames that embed frames...)
const MAX_FRAME_DEPTH = 10;

// Mouse details of a click (button, detail, modifier keys, coordinates) for activate()
export interface ClickInit {
  button?: number;
  buttons?: number;
  detail?: number;
  clientX?: number;
  clientY?: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

export type PageDialogHandler = (type: 'alert' | 'confirm' | 'prompt', message: string, defaultValue?: string) => { accept: boolean; promptText?: string };
// A new browsing context requested by the page: window.open(), <a target=_blank>, Ctrl/Shift+click.
// foreground: the user would now be looking at it (false for background tabs, e.g. Ctrl+click).
// Returns false when the popup was blocked (window.open then returns null)
export type PagePopupHandler = (url: string, opts: { foreground: boolean; opener: MemoraPage; initiator?: Initiator }) => boolean;

const MAX_SCRIPT_REDIRECTS = 5;
const DEFAULT_SETTLE_TIMEOUT_MS = 5000;
// waitUntil 'ready': how long the page has to stay the same, and how long its frames get to exchange messages
const READY_QUIET_MS = 100;
const READY_FRAMES_MS = 200;

export class MemoraPage {
  public readonly id: string;
  public url: string = 'about:blank';
  public document: MemoraDocument;
  // JS context for the current document, created on first use (see the sandbox getter)
  private _sandbox: V8Sandbox | null = null;
  // The current navigation waits for 'ready': its sandbox tells the page's own work from other sites'
  private readyMode = false;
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
  private session = new SessionHistory(this);
  // Default upper bound for the post-load settle phase of goto() (see NavigateOptions)
  public settleTimeoutMs: number = DEFAULT_SETTLE_TIMEOUT_MS;
  public lastSnapshot: SemanticPageSnapshot | null = null;
  public locatorEngine: LocatorEngine = defaultLocatorEngine;
  // Device/locale/timezone emulation (null: the baseline CDP and WebDriver clients always had)
  public emulation: EmulationState | null = null;
  private extraHTTPHeaders: Record<string, string> = {};
  // Emulated screen (null: the stealth profile's)
  private emulatedScreen: ScreenSize | null = null;
  // alert/confirm/prompt answers; null accepts every dialog
  public onDialog: PageDialogHandler | null = null;
  // New tabs requested by the page; null: window.open returns null and target=_blank links open in place
  public onPopup: PagePopupHandler | null = null;
  // The navigation goto() is running (popup tabs load in the background), null when none
  public currentNavigation: Promise<unknown> | null = null;
  // Exact bytes of the current document when it is a non-HTML response (PDF, Office...)
  private documentBytes: Uint8Array | null = null;
  private documentMimeType: string = '';
  // Scripts run in every new JS context of this page before any page script (addInitScript). Shared by
  // reference with the tab's iframes, so a script added later reaches them too.
  public initScripts: string[] = [];

  private ensureInitContext(): void {
    if (!this._sandbox && this.initScripts.some((s) => s.includes(INIT_ALWAYS_MARKER))) this.sandbox;
  }
  // Firewall (set on a tab's top page): a POST navigation (form post) waits for it and is dropped when it throws
  public submitGuard: ((req: { url: string; method: string }) => Promise<void>) | null = null;

  constructor(stealth: boolean = true, network: NetworkOptions = {}, pool?: DispatcherPool, cookieJar?: CookieJar) {
    this.id = crypto.randomUUID();
    this.stealth = stealth;
    this.network = network;
    this.pool = pool;
    this.fetcher = new NetworkFetcher(network, pool, cookieJar);
    this.fetcher.context = () => this.initiator();
    // Page realms copy the engine's DOM members: these must be complete by then
    installPrototypeCompat();
    this.document = this.adoptDocument(this.parsePage('<!DOCTYPE html><html><head><title>Memora Empty Page</title></head><body></body></html>'));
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
      this.loader.attach();
      // DOM members and Web API classes page scripts expect (style, dataset, remove(), Event, Node, ...)
      installSandboxCompat(this);
      installFrameWindows(this);
      // The context is created right before the document's first script runs, so these come first
      for (const src of this.initScripts) {
        try { this._sandbox.evaluateRaw(src, 5000); } catch (e: any) { this._sandbox.log('error', [`init script failed: ${e?.message || e}`]); }
      }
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

  /** The original response bytes of the current document view (null for HTML pages) */
  public getDocumentBytes(): { bytes: Uint8Array; mimeType: string } | null {
    return this.documentBytes ? { bytes: this.documentBytes, mimeType: this.documentMimeType } : null;
  }

  // Applies (or clears, with null) emulation to the network and the live JS context
  public setEmulation(state: EmulationState | null, extraHTTPHeaders: Record<string, string> = {}, screen: ScreenSize | null = null): void {
    this.emulatedScreen = screen ? { ...screen } : null;
    this.emulation = state ? { ...state, viewport: { ...state.viewport }, geolocation: state.geolocation ? { ...state.geolocation } : null } : null;
    this.extraHTTPHeaders = { ...extraHTTPHeaders };
    this.fetcher.setEmulation(state
      ? { userAgent: state.userAgent, acceptLanguage: acceptLanguageFor(state.locale), offline: state.offline, extraHTTPHeaders }
      : { extraHTTPHeaders });
    this._sandbox?.setEnv(this.sandboxEnv() ?? this._sandbox.getEnv());
    mediaChanged(this.document);
  }

  public getExtraHTTPHeaders(): Record<string, string> {
    return { ...this.extraHTTPHeaders };
  }

  private sandboxEnv(): SandboxEnv | undefined {
    return this.emulation ? envFromEmulation(this.emulation, this.emulatedScreen) : undefined;
  }

  // A page with scripts is parsed into its own realm. One without runs no page code: its nodes join a realm only if a
  // JS context is created later (evaluate(), inline handlers...)
  private parsePage(html: string, contentType = 'text/html'): MemoraDocument {
    const { doc, parser } = this.openPage(html, contentType);
    parser?.next();
    return doc;
  }

  // Without a parser, the document is read already. With `scripts`, the parser stops at the scripts of the page
  private openPage(html: string, contentType = 'text/html', scripts = false): { doc: MemoraDocument; parser?: DocumentParser } {
    const realm = this.initScripts.length || /<script/i.test(html) ? new PageRealm() : undefined;
    const type = contentType.split(';')[0].trim().toLowerCase();
    if (/[/+]xml$/.test(type)) {
      // Markup that is not well-formed is read as HTML: a browser would show an error instead of the page
      try { return { doc: parseXML(html, type, realm) }; } catch (err) { if (!(err instanceof XmlError)) throw err; }
    }
    const parser = new DocumentParser(newDocument(realm), html, false, scripts && !!realm);
    return { doc: parser.doc, parser };
  }

  private plainEnv?: SandboxEnv;
  private loader!: DocumentLoader;
  private get loaderPage() {
    const page = this;
    return (this._loaderPage ??= {
      get timing() { return page.timing; },
      fetcher: this.fetcher,
      url: () => this.url,
      baseUrl: () => this.baseUrlFor(this.document),
      sandbox: () => this.sandbox,
      hasSandbox: () => !!this._sandbox,
      isCurrent: (doc: MemoraDocument) => this.document === doc,
      frames: (timeoutMs?: number) => this.loadFrames(timeoutMs),
      written: () => { const el = this.parentFrame?.elementOfFrame(this); if (el) this.parentFrame!.frameLoaded(el); },
      stylesheets: this.network.loadStylesheets !== false && this.network.stripMode !== 'invisible' && this.network.stripMode !== 'all',
    });
  }
  private timing: PageTiming = { start: 0, url: 'about:blank', type: 'navigate' };
  private _loaderPage?: ConstructorParameters<typeof DocumentLoader>[1];

  // Installs a new document with a fresh (lazy) JS context, like a browser navigation
  private adoptDocument(doc: MemoraDocument): MemoraDocument {
    this.document = doc;
    if (this.timing.response === undefined || this.timing.domInteractive !== undefined) this.timing = { start: performance.now(), url: this.url, type: 'navigate' };
    this.documentView = null;
    this.documentBytes = null;
    // Unload the previous document's JS: its timers and in-flight requests must not keep running
    this._sandbox?.dispose();
    this._sandbox = null;
    this.closeFrames();
    this.loader = new DocumentLoader(doc, this.loaderPage);
    doc._matchMedia = query => evaluateMediaQuery(query, this._sandbox?.getEnv() ?? this.sandboxEnv() ?? (this.plainEnv ??= baselineEnv(this.network.userAgent)));
    doc.locationAccessor = () => this.url;
    doc._writer = this.loader;
    // document.cookie: the context's jar, as seen from the page's current URL (http(s) only)
    doc.cookieAccessor = {
      get: () => (/^https?:/i.test(this.url) ? this.fetcher.cookieJar.scriptCookieString(this.url, this.embeddedElsewhere()) : ''),
      set: (value: string) => {
        if (/^https?:/i.test(this.url)) this.fetcher.cookieJar.setFromScript(value, this.url, this.embeddedElsewhere());
      },
      list: () => (/^https?:/i.test(this.url) ? this.fetcher.cookieJar.forUrl(this.url, this.embeddedElsewhere()).filter(c => !c.httpOnly) : []),
    };
    // Inline handlers (onclick="...") need the context; creating it replaces this compiler
    doc.inlineHandlerCompiler = (...args) => {
      if (this.document !== doc) throw new Error('inline handler on a document that is no longer loaded');
      this.sandbox;
      return doc.inlineHandlerCompiler!(...args);
    };
    return doc;
  }

  // Parses the HTML and runs its inline scripts synchronously (setContent / restoreState);
  // the JS context is only created if there are any
  private loadDocument(html: string, from?: DocumentLoader): void {
    const { doc, parser } = this.openPage(html, undefined, true);
    this.adoptDocument(doc);
    if (from) this.loader.reuse(from);
    this.loader.runSync(parser!);
    this.ensureInitContext();
    if (this.document === doc) {
      this.loader.finishSync();
      this.loader.syncStylesheets();
    }
  }

  // Navigation load: parses the HTML, then runs its scripts and loads its stylesheets (see document-loader.ts).
  // Pages without scripts never create a JS context
  private async loadDocumentWithScripts(
    html: string,
    deadline: number,
    waitUntil: NonNullable<NavigateOptions['waitUntil']> = 'load',
    charset?: string,
    contentType?: string
  ): Promise<void> {
    const { doc, parser } = this.openPage(html, contentType, waitUntil !== 'commit');
    this.adoptDocument(doc);
    if (charset && charset !== 'utf-8') doc._charset = displayName(charset);
    if (waitUntil === 'commit') parser?.next();
    else await this.loader.run(deadline, waitUntil === 'domcontentloaded' ? waitUntil : 'load', parser ?? null, html);
  }

  // <base href> aware document base URL
  private baseUrlFor(doc: MemoraDocument): string {
    const base = baseHref(doc);
    // about:blank and srcdoc frames resolve addresses as the page around them does
    const own = this.parentFrame && /^about:/i.test(this.url) ? this.parentFrame.baseUrlFor(this.parentFrame.document) : this.url;
    if (base) {
      try { return new URL(base, own).toString(); } catch { /* ignore invalid base */ }
    }
    return own;
  }

  // Waits until the current document has no pending async work: in-flight fetch() and
  // their promise chains (body reads included), plus short one-shot timers (setInterval and
  // long timeouts are ignored). Resolves true when idle, false when timeoutMs elapsed first.
  // Pages that never created a JS context are idle immediately.
  public async waitForIdle(timeoutMs: number = this.settleTimeoutMs): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idle = !this._sandbox || await this._sandbox.waitForIdle(Math.max(0, deadline - Date.now()));
      // Stylesheets page code added to the markup meanwhile
      if (!this.loader.syncStylesheets() && !this.loader.stylesheetsPending) return idle;
      if (Date.now() >= deadline) return false;
      await this.loader.stylesheetsLoaded(deadline - Date.now());
      if (this.loader.stylesheetsPending) return false;
    }
  }

  // waitForIdle() for waitUntil 'ready' (see NavigateOptions)
  private async waitForReady(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let version = -1;
    let view: string | null = null;
    while (this._sandbox) {
      await this._sandbox.waitForReady(deadline - Date.now(), READY_QUIET_MS, () => {
        // Scripts may have added stylesheets, which decide what is visible
        this.loader.syncStylesheets();
        if (version !== domVersion()) { version = domVersion(); view = describeView(this.document); }
        return view;
      });
      if (!this.loader.stylesheetsPending || Date.now() >= deadline) return;
      await this.loader.stylesheetsLoaded(deadline - Date.now());
      if (this.loader.stylesheetsPending) return;
    }
  }

  // In-flight fetch()/XHR requests of the page's scripts (networkidle)
  public pendingFetches(): number {
    return this._sandbox ? this._sandbox.pendingWork.fetches : 0;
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
    this.closeFrames();
    this.session.leave();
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
      env: this.sandboxEnv(),
      onDialog: (type, message, defaultValue) => (this.onDialog ? this.onDialog(type, message, defaultValue) : { accept: true }),
      onWindowOpen: (url: string) => {
        return this.onPopup ? this.onPopup(url, { foreground: true, opener: this, initiator: this.initiator() }) : false;
      },
      history: {
        session: this.session,
        go: delta => this.scriptTraversal(delta),
        ancestors: () => ancestorOrigins(this),
        shown: () => !this.parentFrame || this.isLiveFrame,
      },
      onUrlChange: (u: string) => {
        this.url = u;
      },
      onNavigationRequested: () => this.scheduleAutoNavigation(),
      onConsole: (type: string, args: any[]) => {
        for (const fn of this.consoleListeners) fn(type, args);
      },
      // Page fetch()/XHR goes through the same proxy, cookies and headers as navigations
      fetch: (input: any, init?: any) => this.fetcher.pageFetch(input, init, this.url),
      webSocket: (url: string, protocols: string[]) => this.fetcher.openWebSocket(url, protocols, this.url),
      storageKey: this.fetcher.cookieJar,
      serviceWorkers: this.network.serviceWorkers,
      thirdParty: this.readyMode ? (u: string) => { const site = registrableDomain(this.url); return !!site && registrableDomain(u) !== site; } : undefined,
      timing: this.timing,
      createWorker: (url, _name, kind, creator) => this.createWorker(url, kind, creator),
    });
  }

  private createWorker(url: string, kind: WorkerKind, creator: V8Sandbox): V8Sandbox {
    // Shared and service workers may outlive this page
    const own = kind !== 'worker';
    const fetcher = own ? new NetworkFetcher(this.network, this.pool, this.fetcher.cookieJar) : this.fetcher;
    if (own) {
      fetcher.monitor = this.fetcher.monitor;
      fetcher.interceptor = this.fetcher.interceptor;
      fetcher.setEmulation({ ...this.fetcher.getEmulation() });
    }
    const inline = !/^https?:/i.test(url);
    if (own) {
      const at = this.initiator();
      const from: Initiator = { url: inline ? at.url : url, ancestors: at.ancestors, onBlocked: m => worker.log('error', [m]) };
      fetcher.context = () => from;
    }
    const worker: V8Sandbox = createWorkerSandbox(url, kind, this.stealth, {
      userAgent: this.network.userAgent,
      env: creator.getEnv(),
      origin: inline ? creator.realm.host.origin : undefined,
      onConsole: (type, args) => creator.log(type as any, args),
      fetch: (input: any, init?: any) => fetcher.pageFetch(input, init, inline ? undefined : url),
      webSocket: (u: string, protocols: string[]) => fetcher.openWebSocket(u, protocols, url),
      storageKey: this.fetcher.cookieJar,
      moduleFetcher: fetcher,
      serviceWorkers: this.network.serviceWorkers,
      createWorker: (u, _name, k, from) => this.createWorker(u, k, from),
    });
    if (own) worker.realm.host.own({ dispose: () => fetcher.abortInFlight() });
    // Whoever waits for the page waits for its workers too, but not for a service worker filling its cache
    if (kind === 'service') return worker;
    const busy = () => worker.busy;
    creator.otherWork.push(busy);
    worker.onIdleChange = () => creator.notify();
    worker.realm.host.own({ dispose: () => { creator.otherWork = creator.otherWork.filter(f => f !== busy); } });
    return worker;
  }

  // A page load or an action: the tab is in use, and it counts towards BrowserOptions.recycleAfter
  private operation(): void {
    const { browser, id } = this.topPage;
    browser?.touchPage(id);
    browser?.recordOperation();
  }

  public goto(url: string, timeoutOrOpts: number | NavigateOptions = {}): Promise<{ status: number; url: string }> {
    counters.navigations++;
    this.operation();
    const run = this.navigate(url, timeoutOrOpts);
    run.catch(() => { counters.navigationsFailed++; });
    const tracked: Promise<unknown> = run.finally(() => {
      if (this.currentNavigation === tracked) this.currentNavigation = null;
    });
    tracked.catch(() => {});
    this.currentNavigation = tracked;
    return run;
  }

  private async navigate(url: string, timeoutOrOpts: number | NavigateOptions = {}): Promise<{ status: number; url: string }> {
    const opts: NavigateOptions = typeof timeoutOrOpts === 'number' ? { timeoutMs: timeoutOrOpts } : timeoutOrOpts;
    let target = this.url !== 'about:blank' ? new URL(url, this.url).toString() : url;
    let request = { method: opts.method, body: opts.body, headers: opts.headers, initiator: opts.initiator };
    let { entry } = opts;
    // As in browsers, the address shown already gets no second entry
    let historyMode = opts.history || (target === this.session.current.url && !opts.method ? 'replace' : 'push');
    // --http-timeout / network.timeoutMs applies unless the caller passes its own
    const timeoutMs = opts.timeoutMs ?? this.network.timeoutMs ?? 20000;
    if (/^about:blank\b/i.test(target)) {
      this.adoptDocument(this.parsePage('<html><head></head><body></body></html>'));
      this.url = target;
      this.lastStatus = 200;
      this.lastChallenge = null;
      this.recordHistory(this.url, historyMode, entry);
      return { status: 200, url: this.url };
    }
    const settleMs = opts.settleTimeoutMs ?? this.settleTimeoutMs;
    const waitUntil = opts.waitUntil || this.network.waitUntil || 'load';
    this.readyMode = waitUntil === 'ready';

    for (let i = 0; i <= MAX_SCRIPT_REDIRECTS; i++) {
      const deadline = Date.now() + timeoutMs;
      const start = performance.now();
      const method = (request.method || 'GET').toUpperCase();
      const guard = this.topPage.submitGuard;
      if (guard && method !== 'GET' && method !== 'HEAD') await guard({ url: target, method });
      const resp = await this.fetcher.request(target, { ...request, timeoutMs, subframe: !!this.parentFrame });
      if (i === 0) opts.onResponse?.(resp);
      this.url = resp.url;
      this.lastStatus = resp.status;
      this.lastHeaders = resp.headers;
      this.timing = { start, url: resp.url, type: opts.reload ? 'reload' : historyMode === 'none' ? 'back_forward' : 'navigate', response: performance.now(), bytes: Buffer.byteLength(resp.body) };
      // Documents (PDF, Office, CSV, JSON, images...): extract instead of parsing as HTML; no scripts
      const docKind = resp.rawBody ? detectDocumentKind({ bytes: resp.rawBody, contentType: resp.contentType, url: resp.url }) : null;
      const plain = docKind && this.parentFrame && resp.rawBody ? frameText(resp.contentType, resp.body) : null;
      if (docKind && resp.rawBody && !plain) {
        this.lastChallenge = null;
        this.lastChallengeCooldownSec = this.fetcher.recordChallenge(null);
        this.recordHistory(this.url, historyMode, entry);
        const extracted = extractDocument({ bytes: resp.rawBody, contentType: resp.contentType, url: resp.url }, {}, docKind);
        this.adoptDocument(this.parsePage(extracted.html));
        this.documentView = extracted;
        this.documentBytes = resp.rawBody;
        this.documentMimeType = (resp.contentType || extracted.mimeType).split(';')[0].trim();
        break;
      }
      this.lastChallenge = detectChallenge({ url: resp.url, status: resp.status, headers: resp.headers, html: resp.body });
      this.lastChallengeCooldownSec = this.fetcher.recordChallenge(this.lastChallenge);
      this.recordHistory(this.url, historyMode, entry);

      // Challenge pages need browser APIs the sandbox doesn't have and never complete; running
      // their scripts only burns the navigation timeout. Keep the markup for inspection only.
      if (this.lastChallenge?.blocking) {
        this.adoptDocument(this.parsePage(resp.body));
        if (this.network.onChallenge === 'stop') {
          throw new ChallengeDetectedError(this.lastChallenge, this.lastChallengeCooldownSec);
        }
        break;
      }

      // Parse HTML into high-speed DOM, then run its scripts (inline + external; SPAs /
      // client-side hydration) in a fresh V8 context
      await this.loadDocumentWithScripts(plain?.html ?? resp.body, deadline, waitUntil, resp.charset, plain?.type ?? resp.contentType);
      if (waitUntil !== 'commit') this.ensureInitContext();

      // Settle: let the fetch()/promise/timer work the scripts started finish before "load",
      // bounded by the settle timeout and never past the navigation timeout
      if ((waitUntil === 'load' || waitUntil === 'ready') && this._sandbox && settleMs > 0) {
        const budget = Math.min(settleMs, deadline - Date.now());
        if (budget > 0) await (waitUntil === 'ready' ? this.waitForReady(budget) : this.waitForIdle(budget));
      }

      // Scripts that assign window.location (or submit a form) trigger a follow-up navigation
      const pending = await this.takePendingRequest();
      if (!pending || (pending.url === this.url && !pending.init.method && !pending.init.entry)) break;
      target = pending.url;
      request = { method: pending.init.method ?? 'GET', body: pending.init.body, headers: pending.init.headers, initiator: pending.init.initiator };
      historyMode = pending.init.history ?? 'replace';
      ({ entry } = pending.init);
    }

    // Iframes load with the page (bounded by what is left of the navigation timeout); a slow one keeps
    // loading in the background and shows up in later snapshots
    const frames = this.loadFrames(timeoutMs, waitUntil);
    await Promise.race([frames, new Promise((r) => setTimeout(r, Math.max(0, Math.min(timeoutMs, 10000))).unref?.())]);
    if (this.frameRecords.size && this._sandbox && settleMs > 0 && (waitUntil === 'load' || waitUntil === 'ready')) {
      await this.settleFrames(Math.min(settleMs, waitUntil === 'ready' ? READY_FRAMES_MS : 2000));
    }

    return { status: this.lastStatus, url: this.url };
  }

  // This page as the one that makes a request. `policy`: of the element that asks, over the document's own
  public initiator(policy?: string | null): Initiator {
    // about:blank and srcdoc frames belong to the page around them
    const owner = (p: MemoraPage): MemoraPage => (p.parentFrame && /^about:/i.test(p.url) ? owner(p.parentFrame) : p);
    const page = owner(this);
    const ancestors: string[] = [];
    for (let p = page.parentFrame; p; p = p.parentFrame) ancestors.push(owner(p).url);
    return {
      url: page.url,
      ...(ancestors.length ? { ancestors } : {}),
      referrerPolicy: parseReferrerPolicy(policy) ?? page.referrerPolicy(),
      onBlocked: message => this._sandbox?.log('error', [message]),
    };
  }

  private referrerPolicy(): string | undefined {
    for (const el of this.document.head?.children ?? []) {
      if (el.localName !== 'meta' || getAttr(el, 'name')?.toLowerCase() !== 'referrer') continue;
      const policy = parseReferrerPolicy(getAttr(el, 'content'));
      if (policy) return policy;
    }
    return parseReferrerPolicy(this.lastHeaders['referrer-policy']);
  }

  // A frame of another site sees and sets only the cookies that allow it
  private embeddedElsewhere(): { crossSite: boolean } | undefined {
    if (!this.parentFrame || this.network.cors === false) return undefined;
    return { crossSite: isCrossSite(this.url, this.initiator()) };
  }

  // ── Frames ─────────────────────────────────────────────────────────────────────────────────────
  // The page this one is an iframe of (null for a tab's top document)
  public parentFrame: MemoraPage | null = null;
  private frameRecords = new Map<MemoraElement, FrameRecord>();
  private nextFrameId = 1;

  public get topPage(): MemoraPage {
    let p: MemoraPage = this;
    while (p.parentFrame) p = p.parentFrame;
    return p;
  }

  private get frameDepth(): number {
    let d = 0;
    for (let p = this.parentFrame; p; p = p.parentFrame) d++;
    return d;
  }

  // Loads every iframe/frame of the current document that is not loaded yet (or whose src changed),
  // each into its own page with the tab's cookies, network rules and firewall domain policy
  public async loadFrames(timeoutMs?: number, waitUntil?: NavigateOptions['waitUntil']): Promise<void> {
    if (this.frameDepth >= MAX_FRAME_DEPTH) return;
    const doc = this.document;
    const elements = frameElements(doc);
    const live = new Set(elements);
    for (const [el, rec] of this.frameRecords) {
      if (!live.has(el) || !el.isConnected) { rec.page?.close(); this.frameRecords.delete(el); }
    }
    const loads: Promise<void>[] = [];
    for (const el of elements) {
      const srcdoc = getAttr(el, 'srcdoc');
      const rawSrc = (getAttr(el, 'src') || '').trim();
      let src = srcdoc !== null ? 'about:srcdoc' : 'about:blank';
      if (srcdoc === null && rawSrc) {
        try { src = new URL(rawSrc, this.baseUrlFor(doc)).toString(); } catch { src = rawSrc; }
      }
      let rec = this.frameRecords.get(el);
      if (rec && rec.src === src) {
        if (rec.loading) loads.push(rec.loading);
        else if (rec.page) loads.push(rec.page.loader.writing ?? rec.page.loadFrames(timeoutMs, waitUntil));
        continue;
      }
      rec?.page?.close();
      rec = { id: rec?.id ?? `f${this.topPage.nextFrameId++}`, element: el, src, page: null, loading: null, history: rec?.page?.session };
      this.frameRecords.set(el, rec);
      const r = rec;
      r.loading = this.loadFrame(r, srcdoc, timeoutMs, waitUntil).catch((err: any) => { r.error = String(err?.message || err).split('\n')[0]; })
        .finally(() => { r.loading = null; });
      loads.push(r.loading);
    }
    await Promise.all(loads);
  }

  private async loadFrame(rec: FrameRecord, srcdoc: string | null, timeoutMs?: number, waitUntil?: NavigateOptions['waitUntil']): Promise<void> {
    // A frame may not embed a page that is already one of its ancestors (browsers refuse the recursion)
    for (let p: MemoraPage | null = this; p; p = p.parentFrame) {
      if (rec.src === p.url && !/^about:/.test(rec.src)) throw new Error('recursive frame (embeds an ancestor page)');
    }
    const child = new MemoraPage(this.stealth, this.network, this.pool, this.fetcher.cookieJar);
    child.parentFrame = this;
    child.session = new SessionHistory(child, this.session.tab, rec.history);
    child.initScripts = this.initScripts;
    child.autoNavigate = this.autoNavigate;
    child.settleTimeoutMs = this.settleTimeoutMs;
    child.fetcher.monitor = this.fetcher.monitor;
    child.setEmulation(this.emulation, this.extraHTTPHeaders, this.emulatedScreen);
    child.onDialog = (type, message, defaultValue) => (this.onDialog ? this.onDialog(type, message, defaultValue) : { accept: true });
    // Popups from a frame open from (and need the user activation of) the tab
    child.onPopup = (url, o) => (this.onPopup ? this.onPopup(url, { ...o, opener: this.topPage }) : false);
    rec.page = child;
    child.setContent('<html><head></head><body></body></html>');
    if (srcdoc !== null) {
      child.setContent(srcdoc, 'about:srcdoc');
      await child.loadFrames(timeoutMs);
      this.frameLoaded(rec.element);
      return;
    }
    if (rec.src === 'about:blank') { this.frameLoaded(rec.element); return; }
    await child.goto(rec.src, { ...(timeoutMs === undefined ? {} : { timeoutMs }), waitUntil, initiator: this.initiator(getAttr(rec.element, 'referrerpolicy')) });
    this.frameLoaded(rec.element);
  }

  // The page an iframe element shows, once it has loaded; null for other elements
  public async framePage(el: MemoraElement, timeoutMs?: number): Promise<MemoraPage | null> {
    this.loadFrames(timeoutMs).catch(() => {});
    const rec = this.frameRecords.get(el);
    await rec?.loading;
    return rec?.page ?? null;
  }

  // Whether scripts have run, or can listen, in the current document
  public get hasSandbox(): boolean { return !!this._sandbox; }

  // framePage() without waiting
  public loadedFrame(el: MemoraElement): MemoraPage | null { return this.frameRecords.get(el)?.page ?? null; }
  public elementOfFrame(frame: MemoraPage): MemoraElement | null {
    for (const rec of this.frameRecords.values()) if (rec.page === frame) return rec.element;
    return null;
  }

  // Whether this is a frame its parent still shows
  public get isLiveFrame(): boolean { return this.parentFrame?.elementOfFrame(this)?.isConnected ?? false; }

  // Page and frames exchange messages once both have loaded: lets that finish
  private async settleFrames(budgetMs: number): Promise<void> {
    const end = Date.now() + budgetMs;
    const busy = () => [this, ...[...this.frameRecords.values()].flatMap(r => (r.page ? [r.page] : []))].filter(p => p._sandbox?.busy);
    for (let round = 0; round < 10 && Date.now() < end; round++) {
      // One turn, in which posted messages arrive
      await new Promise<void>(r => setImmediate(r));
      const working = busy();
      if (!working.length && round) return;
      await Promise.all(working.map(p => p.waitForIdle(end - Date.now())));
    }
  }

  // <iframe onload>, for pages that run scripts
  private frameLoaded(el: MemoraElement): void {
    if (this._sandbox && el.ownerDocument === this.document) el._emit({ type: 'load', target: el, bubbles: false });
  }

  private closeFrames(): void {
    for (const rec of this.frameRecords.values()) rec.page?.close();
    this.frameRecords.clear();
  }

  // Frames in document order, depth first
  public listFrames(): FrameInfo[] {
    const out: FrameInfo[] = [];
    const top = this.topPage;
    const origin = (u: string) => { try { return new URL(u).origin; } catch { return 'null'; } };
    const visit = (page: MemoraPage, parentId: string | null) => {
      for (const el of frameElements(page.document)) {
        const rec = page.frameRecords.get(el);
        if (!rec) continue;
        out.push({
          id: rec.id,
          url: rec.page?.url ?? rec.src,
          name: getAttr(el, 'name') || '',
          parent: parentId,
          crossOrigin: origin(rec.page?.url ?? rec.src) !== origin(top.url),
          ...(rec.error ? { error: rec.error } : rec.loading ? { error: 'still loading' } : {}),
        });
        if (rec.page) visit(rec.page, rec.id);
      }
    };
    visit(this, null);
    return out;
  }

  public frameById(id: string): MemoraPage | null {
    for (const rec of this.frameRecords.values()) {
      if (rec.id === id) return rec.page;
      const inner = rec.page?.frameById(id);
      if (inner) return inner;
    }
    return null;
  }

  // The first frame whose document has an element matching a CSS selector / locator
  public findFrameWith(target: string): MemoraPage | null {
    for (const rec of this.frameRecords.values()) {
      if (!rec.page) continue;
      try { if (rec.page.resolveElement(target)) return rec.page; } catch { /* invalid in that document */ }
      const inner = rec.page.findFrameWith(target);
      if (inner) return inner;
    }
    return null;
  }

  // A document takes its place in the history. `entry`: the one it was loaded for again (back, forward)
  private recordHistory(url: string, mode: 'push' | 'replace' | 'none', entry?: HistoryEntry): void {
    const { session } = this;
    if (mode !== 'none') { session[mode](url); return; }
    if (entry) session.select(entry);
    session.current.url = url;
  }

  public canGoBack(): boolean { return this.session.tab.can(-1); }
  public canGoForward(): boolean { return this.session.tab.can(1); }
  public back(): Promise<{ status: number; url: string } | null> { return this.traverse(-1); }
  public forward(): Promise<{ status: number; url: string } | null> { return this.traverse(1); }

  // Moves through the history of the tab. Another state of the same document (history.pushState, a fragment) loads nothing
  private async traverse(delta: number): Promise<{ status: number; url: string } | null> {
    const moves = this.moves(delta);
    if (!moves) return null;
    for (const { page, entry, loads } of moves) {
      if (loads) await page.goto(entry.url, { history: 'none', entry });
      else { page.showEntry(entry); await page.waitForIdle(); }
    }
    return { status: this.lastStatus, url: this.url };
  }

  // The same, asked for by a script: documents are loaded like any navigation of a script
  private scriptTraversal(delta: number): void {
    for (const { page, entry, loads } of this.moves(delta) ?? []) {
      if (!loads) { page.showEntry(entry); continue; }
      page.pendingLink = { url: entry.url, init: { history: 'none', entry, initiator: page.initiator() } };
      page.scheduleAutoNavigation();
    }
  }

  private moves(delta: number): { page: MemoraPage; entry: HistoryEntry; loads: boolean }[] | null {
    const all = this.session.tab.move(delta)?.map(({ history, entry }) => ({ page: history.owner as MemoraPage, entry, loads: entry.document !== history.current.document })) ?? null;
    // Frames go with the document they are in
    return all?.filter(({ page }) => !all.some(m => m.loads && m.page !== page && isInside(page, m.page))) ?? null;
  }

  private showEntry(entry: HistoryEntry): void {
    if (this._sandbox) { this._sandbox.showEntry(entry); return; }
    this.session.select(entry);
    this.url = entry.url;
  }

  // Click with browser default actions: follows links, submits forms, toggles
  // checkboxes/radios and selects <option>s. Returns true when it navigated.
  // init: the mouse details of the click (button, modifiers...) for the click event and for
  // Ctrl/Meta+click (background tab) and Shift+click (new window) on links
  public async activate(target: string | MemoraElement, init?: ClickInit): Promise<boolean> {
    const elem = typeof target === 'string' ? this.resolveElement(target) : target;
    if (!elem) throw new Error(`Element "${target}" not found`);
    this.operation();

    if (!clickOn(this, elem, true, init) && !this.hasPendingRequest()) return false;
    if (elem.localName === 'option') this.selectOption(elem);
    // Where the click leads: a link, a form, or a handler that set location
    const pending = await this.takePendingRequest();
    if (!pending) return false;
    await this.goto(pending.url, pending.init);
    return true;
  }

  // What a click on a link does. The page is left after the current task, like with location.href
  public followLink(link: MemoraElement, event: Partial<ClickInit> = {}): void {
    let dest: URL;
    try { dest = new URL(getAttr(link, 'href')!.trim(), this.baseUrlFor(this.document)); } catch { return; }
    if (dest.protocol === 'javascript:') { this.sandbox.runJavaScriptUrl(dest.href); return; }
    if (hasAttr(link, 'download') && /^(blob|data):$/.test(dest.protocol)) return;
    const initiator = this.initiator(/(^|\s)noreferrer(\s|$)/i.test(getAttr(link, 'rel') ?? '') ? 'no-referrer' : getAttr(link, 'referrerpolicy'));
    const rawTarget = this.targetOf(link);
    const targetName = rawTarget.toLowerCase();
    const background = !!(event.ctrlKey || event.metaKey || event.button === 1);
    const frame = background || event.shiftKey ? null : this.frameFor(rawTarget);
    if (frame && frame !== this) { frame.navigateFrom(Promise.resolve({ url: dest.href, init: { initiator } })); return; }
    if (this.onPopup && !frame && (background || event.shiftKey || (targetName && targetName !== '_self' && targetName !== '_top' && targetName !== '_parent'))) {
      this.onPopup(dest.href, { foreground: !background, opener: this, initiator });
      return;
    }
    if (dest.hash || dest.href.endsWith('#')) {
      const [here, there] = [this.url.split('#')[0], dest.href.split('#')[0]];
      if (here === there) {
        if (this._sandbox) this._sandbox.toFragment(dest);
        else if (dest.href !== this.url) { this.session.push(dest.href, null, this.session.current.document); this.url = dest.href; }
        return;
      }
    }
    this.pendingLink = { url: dest.href, init: { initiator, ...(dest.href === this.url ? { history: 'replace' } : {}) } };
    this.scheduleAutoNavigation();
  }
  private pendingLink: { url: string; init: NavigateOptions } | null = null;

  private targetOf(el: MemoraElement, submitter?: MemoraElement | null): string {
    return ((submitter && getAttr(submitter, 'formtarget')) ?? getAttr(el, 'target') ?? this.document.querySelector('base[target]')?.getAttribute('target') ?? '').trim();
  }

  // The page of this tab a target names; null: none, a browser would open a window
  private frameFor(target: string): MemoraPage | null {
    const reachable = (page: MemoraPage | null) => (page && sameOriginPages(page, this) ? page : this);
    switch (target.toLowerCase()) {
      case '': case '_self': return this;
      case '_parent': return reachable(this.parentFrame);
      case '_top': return reachable(this.topPage);
      case '_blank': return null;
    }
    const named = (page: MemoraPage): MemoraPage | null => {
      // A frame has its page as soon as it is in the document
      if (frameElements(page.document).some(el => getAttr(el, 'name') === target && !page.loadedFrame(el))) page.loadFrames().catch(() => {});
      for (const rec of page.frameRecords.values()) if (rec.page && rec.element.isConnected && getAttr(rec.element, 'name') === target) return rec.page;
      for (const rec of page.frameRecords.values()) { const hit = rec.page && named(rec.page); if (hit) return hit; }
      return null;
    };
    return named(this) ?? (this.topPage === this ? null : named(this.topPage));
  }

  // A link or form of another document leads here. Of several in one task the last one counts
  private planned: object | null = null;
  private navigateFrom(request: Promise<{ url: string; init: NavigateOptions } | null>, stands: () => boolean = () => true): void {
    const plan = (this.planned = {});
    const parent = this.parentFrame;
    const rec = parent && [...parent.frameRecords.values()].find(r => r.page === this);
    if (!parent || !rec) {
      request.then(req => { if (req && this.planned === plan) { this.pendingLink = req; this.scheduleAutoNavigation(); } }).catch(() => {});
      return;
    }
    const run: Promise<void> = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      const req = await request;
      if (!req || !stands() || this.planned !== plan || rec.page !== this) return;
      await this.goto(req.url, req.init);
      if (rec.page === this) parent.frameLoaded(rec.element);
    }).catch((err: any) => { rec.error = String(err?.message || err).split('\n')[0]; }).finally(() => { if (rec.loading === run) rec.loading = null; });
    rec.loading = run;
  }

  public radioGroup(elem: MemoraElement): MemoraElement[] { return radioGroupOf(elem); }

  public setChecked(elem: MemoraElement, checked: boolean): void {
    keepInitial(elem, 'checked');
    if (checked) {
      if ((getAttr(elem, 'type') || '').toLowerCase() === 'radio') {
        for (const other of this.radioGroup(elem)) if (other !== elem) dropState(other, 'checked');
      }
      setAttr(elem, 'checked', '');
    } else {
      removeAttr(elem, 'checked');
    }
  }

  public selectOption(option: MemoraElement): void {
    const select = closest(option, e => e.localName === 'select');
    if (!select || hasAttr(select, 'multiple')) keepInitial(option, 'selected');
    if (select && !hasAttr(select, 'multiple')) {
      choose(select, [option]);
    } else if (hasAttr(option, 'selected')) {
      removeAttr(option, 'selected');
    } else {
      setAttr(option, 'selected', '');
    }
    if (select) {
      select._emit({ type: 'input', target: select, bubbles: true });
      select._emit({ type: 'change', target: select, bubbles: true });
    }
  }

  public formOwner(elem: MemoraElement): MemoraElement | null { return formOf(elem); }

  // Implicit/explicit form submission: fires "submit", then navigates with the form data.
  // fireEvent false is HTMLFormElement.submit(): no submit event, straight to the navigation
  public async submitForm(form: MemoraElement, submitter?: MemoraElement, opts: { fireEvent?: boolean } = {}): Promise<boolean> {
    if (opts.fireEvent !== false && !this.fireSubmitEvent(form, submitter)) {
      const pending = await this.takePendingRequest();
      if (pending) {
        await this.goto(pending.url, pending.init);
        return true;
      }
      return false;
    }
    const frame = this.frameFor(this.targetOf(form, submitter));
    if (frame && frame !== this && frame.parentFrame) {
      frame.navigateFrom(this.formSubmission(form, submitter));
      await [...frame.parentFrame.frameRecords.values()].find(r => r.page === frame)?.loading;
      return true;
    }
    const req = await this.formSubmission(form, submitter);
    if (!req) return false;
    await this.goto(req.url, req.init);
    return true;
  }

  // Dispatches "submit" on the form; false when a listener cancelled it
  // The checks a browser makes before it sends a form: a form with an invalid control stays
  public passesChecks(form: MemoraElement, submitter?: MemoraElement | null): boolean {
    if (hasAttr(form, 'novalidate') || (submitter && hasAttr(submitter, 'formnovalidate'))) return true;
    const wrong = invalidControls(form);
    if (!wrong) return true;
    if (wrong[0]) (wrong[0] as any).focus?.();
    for (const el of wrong) this._sandbox?.log('warn', [`Form not submitted: ${getAttr(el, 'name') || getAttr(el, 'id') || el.localName}: ${validationMessage(el)}`]);
    return false;
  }

  public fireSubmitEvent(form: MemoraElement, submitter?: MemoraElement | null): boolean {
    let event: any;
    try {
      const C = this.sandbox.evaluateRaw('globalThis.SubmitEvent');
      if (typeof C === 'function') event = new C('submit', { bubbles: true, cancelable: true, submitter: submitter ?? null });
    } catch { /* plain event below */ }
    event ??= {
      type: 'submit',
      submitter: submitter ?? null,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    };
    event.target = form;
    form._emit(event);
    return !event.defaultPrevented;
  }

  // <form method=dialog> closes its dialog instead of navigating
  private closesDialog(form: MemoraElement, submitter?: MemoraElement | null): boolean {
    if ((submitter?.getAttribute('formmethod') || getAttr(form, 'method') || '').toLowerCase() !== 'dialog') return false;
    const dialog = closest(form, e => e.localName === 'dialog');
    if (dialog) closeDialog(dialog, submitter ? getAttr(submitter, 'value') ?? undefined : '');
    return true;
  }

  // The navigation a form submission makes (method, URL, encoded body); null when it cannot navigate
  private async formSubmission(form: MemoraElement, submitter?: MemoraElement | null): Promise<{ url: string; init: NavigateOptions } | null> {
    if (this.closesDialog(form, submitter)) return null;
    const sub = submitter ?? undefined;
    const charset = (getAttr(form, 'accept-charset') || this.document._charset || 'UTF-8').trim().split(/\s+/)[0];
    const normal = (text: string) => text.replace(/\r\n?|\n/g, '\r\n');
    const entries = collectFormData(form, this.document, sub, charset);
    if (!form.isConnected) return null; // its "formdata" listener took it out
    // Non-multipart submissions send a file's name only, as browsers do
    const encoded = () => encodeForm(entries.map(([name, value]) => [normal(name), normal(typeof value === 'string' ? value : value.name)]), charset);

    const method = ((sub?.getAttribute('formmethod') || getAttr(form, 'method') || 'get')).toUpperCase();
    const actionAttr = ((sub && getAttr(sub, 'formaction')) ?? getAttr(form, 'action'))?.trim() || null;
    let action: URL;
    try {
      action = actionAttr === null ? new URL(this.url) : new URL(actionAttr, this.baseUrlFor(this.document));
    } catch {
      // e.g. a relative action on an about:blank document: browsers don't navigate either
      return null;
    }

    if (action.protocol === 'javascript:') { this.sandbox.runJavaScriptUrl(action.href); return null; }
    const enctype = (sub?.getAttribute('formenctype') || getAttr(form, 'enctype') || '').toLowerCase();
    const initiator = this.initiator();
    if (method === 'POST' && enctype === 'multipart/form-data') {
      const { body, contentType } = await encodeMultipart(entries.map(([name, value]) => [normal(name), value]), charset);
      return { url: action.toString(), init: { method: 'POST', body, headers: { 'Content-Type': contentType }, initiator } };
    }
    if (method === 'POST' && enctype === 'text/plain') {
      const body = entries.map(([name, value]) => `${normal(name)}=${normal(typeof value === 'string' ? value : value.name)}\r\n`).join('');
      return { url: action.toString(), init: { method: 'POST', body: new Uint8Array(encodeText(body, charset)), headers: { 'Content-Type': 'text/plain' }, initiator } };
    }
    if (method === 'POST') {
      return { url: action.toString(), init: { method: 'POST', body: encoded(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, initiator } };
    }
    action.search = encoded();
    if (!action.search) action.href = action.href.replace(/\??(#|$)/, '?$1');
    return { url: action.toString(), init: { initiator } };
  }

  // form.submit() / form.requestSubmit() from page script: the navigation happens after the script returns
  private pendingForm: { form: MemoraElement; submitter: MemoraElement | null; request: Promise<{ url: string; init: NavigateOptions } | null> } | null = null;
  // Set by NativeEngineAdapter: run script-requested navigations by themselves (location assignment,
  // form.submit() from a timer or an onchange handler), as a browser does. CDP / WebDriver keep
  // driving those navigations themselves.
  public autoNavigate = false;
  private autoNavigateQueued = false;
  // The script-requested navigation started by autoNavigate, from building its request (form data) to load
  public autoNavigation: Promise<void> | null = null;

  private readonly submitting = new WeakSet<MemoraElement>();
  private readonly plannedForms = new WeakMap<MemoraElement, object>();
  public requestFormSubmit(form: MemoraElement, submitter: MemoraElement | null, viaRequestSubmit: boolean): void {
    if (form.ownerDocument !== this.document || !form.isConnected) return;
    if (viaRequestSubmit) {
      // Asked again by its own listeners
      if (this.submitting.has(form)) return;
      this.submitting.add(form);
      try { if (!this.passesChecks(form, submitter) || !this.fireSubmitEvent(form, submitter)) return; } finally { this.submitting.delete(form); }
      if (!form.isConnected) return;
    }
    if (this.closesDialog(form, submitter)) return;
    // What the form holds now is sent, not what the script writes into it afterwards
    const request = this.formSubmission(form, submitter);
    request.catch(() => {});
    if (!form.isConnected) return;
    const frame = this.frameFor(this.targetOf(form, submitter));
    // What the button does by itself replaces the navigations its listeners asked for with submit()
    if (viaRequestSubmit || !this.plannedForms.has(form)) this.plannedForms.set(form, {});
    const plan = this.plannedForms.get(form);
    if (frame && frame !== this) {
      frame.navigateFrom(request, () => this.plannedForms.get(form) === plan);
      return;
    }
    this.pendingForm = { form, submitter, request };
    this.scheduleAutoNavigation();
  }

  // A pending script navigation: a form submission wins over a location assignment made in the same turn
  public async takePendingRequest(): Promise<{ url: string; init: NavigateOptions } | null> {
    const form = this.pendingForm;
    this.pendingForm = null;
    const link = this.pendingLink;
    this.pendingLink = null;
    const loc = this.takePendingNavigation();
    const history = this._sandbox?.pendingHistory;
    if (form) {
      const req = await form.request;
      if (req) return req;
    }
    if (link) return link;
    return loc ? { url: loc, init: { initiator: this.initiator(), ...(history ? { history } : {}) } } : null;
  }

  // Where it leads, as far as that is known before the form is encoded
  public pendingUrl(): string | null {
    if (this.pendingForm) try { return new URL(this.pendingForm.submitter?.getAttribute('formaction') || getAttr(this.pendingForm.form, 'action') || this.url, this.url).href; } catch { return null; }
    return this.pendingLink?.url ?? this._sandbox?.peekPendingNavigation() ?? null;
  }

  public hasPendingRequest(): boolean {
    return !!this.pendingForm || !!this.pendingLink || !!this._sandbox?.hasPendingNavigation();
  }

  public scheduleAutoNavigation(): void {
    if (!this.autoNavigate || this.autoNavigateQueued) return;
    this.autoNavigateQueued = true;
    // After the current task (the script and whatever action triggered it) completes
    setImmediate(() => {
      this.autoNavigateQueued = false;
      if (this.currentNavigation || !this.hasPendingRequest()) return;
      const run: Promise<void> = this.takePendingRequest().then((req) => {
        if (!req || this.currentNavigation) return;
        return this.goto(req.url, req.init).then(() => {
          // The frame element of the outer page hears of it
          const parent = this.parentFrame;
          const rec = parent && [...parent.frameRecords.values()].find(r => r.page === this);
          if (parent && rec) parent.frameLoaded(rec.element);
        });
      }).catch((err: any) => {
        this._sandbox?.log('error', [`Navigation failed: ${err?.message || err}`]);
      }).finally(() => {
        if (this.autoNavigation === run) this.autoNavigation = null;
      });
      this.autoNavigation = run;
    });
  }

  public setContent(html: string, url: string = 'about:blank'): void {
    this.url = url;
    this.session.refill(url);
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
    if (this.document._xml) return serializeXML(this.document);
    return `<!DOCTYPE html>${this.document.innerHTML}`;
  }

  public evaluate(script: string): any {
    return this.sandbox.evaluate(script);
  }

  public querySelector(selector: string): MemoraElement | null {
    return selectOne(selector, this.document);
  }

  public querySelectorAll(selector: string): MemoraElement[] {
    return selectAll(selector, this.document);
  }

  // Resolve target element using the modular LocatorEngine (Action IDs, labels, text, xpath, role, testid, css)
  public resolveElement(target: string): MemoraElement | null {
    return this.locatorEngine.resolve(target, {
      document: this.document,
      // Resolving must not move the diff() baseline
      getSemanticSnapshot: () => this.peekSemanticSnapshot(),
      lastSnapshot: () => (this.lastSnapshot && this.lastSnapshot.url === this.url ? this.lastSnapshot : null),
      actionElement: (id) => this.actionElement(id),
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
      
      let matchedOption = options.find(o => (getAttr(o, 'value') || '').toLowerCase() === valLower);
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
    clickOn(this, elem, true);
    
    // Look for options in document or within elem
    const candidates = this.document.querySelectorAll('[role="option"], [role="menuitem"], li, .dropdown-item, .select-option');
    const valLower = valueOrText.trim().toLowerCase();
    const matched = candidates.find(c => c.textContent.trim().toLowerCase() === valLower || c.textContent.trim().toLowerCase().includes(valLower));
    if (matched) {
      clickOn(this, matched, true);
      return true;
    }

    return false;
  }

  // Self-contained, script-free HTML+CSS copy of the page (test-failure evidence). Linked stylesheets
  // are fetched through this page's fetcher (same proxy, cookies, firewall rules), at most 8,
  // 3 s each; failures are skipped and their <link> stays (a <base href> lets it load later).
  public async captureDomSnapshot(options: { maxBytes?: number } = {}): Promise<FlightDomSnapshot> {
    const html = withShadowRoots(() => this.content());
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
  public async screenshot(options: { format?: 'png' | 'jpeg'; quality?: number; fullPage?: boolean; element?: string | MemoraElement; clip?: { x: number; y: number; width: number; height: number } } = {}): Promise<Buffer> {
    let marked: MemoraElement | null = null;
    if (options.element) {
      marked = typeof options.element === 'string' ? this.resolveElement(options.element) : options.element;
      if (!marked) throw new Error(`Element "${options.element}" not found`);
      setAttr(marked, 'data-orbis-screenshot-target', '');
    }
    let snapshot: FlightDomSnapshot;
    try {
      snapshot = await this.captureDomSnapshot();
    } finally {
      marked?.removeAttribute('data-orbis-screenshot-target');
    }
    const { renderSnapshotImage } = await import('./screenshot-renderer.js');
    const image = await renderSnapshotImage(snapshot.html, {
      width: this.emulation?.viewport.width ?? 1280,
      height: this.emulation?.viewport.height ?? 720,
      fullPage: options.fullPage,
      clip: options.clip,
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
    if (hasAttr(elem, 'disabled')) throw new Error('Cannot set files on a disabled input');
    const list = await toFiles(files);
    if (list.length > 1 && !hasAttr(elem, 'multiple')) {
      throw new Error('Non-multiple file input can only accept single file');
    }
    elem.files = list;
    elem._emit({ type: 'input', target: elem, bubbles: true, composed: true });
    elem._emit({ type: 'change', target: elem, bubbles: true });
  }

  public type(target: string, text: string): boolean {
    this.operation();
    const elem = this.resolveElement(target);
    if (!elem) return false;

    // If target is a <select>, auto-delegate to selectDropdownOption
    if (elem.localName.toLowerCase() === 'select') {
      return this.selectDropdownOption(elem, text);
    }

    setTextValue(elem, text);
    elem._emit({
      type: 'input',
      target: elem,
      bubbles: true,
      cancelable: false
    });
    elem._emit({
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
    return this.goto(this.url, { history: 'none', reload: true });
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
        return getAttr(el, attribute);
      }
      return {
        tag: el.localName,
        text: el.textContent.trim().replace(/\s+/g, ' '),
        attributes: Object.fromEntries(el.attributeMap)
      };
    });
  }

  // Stable action ids for this tab's current document (see distiller/refs.ts)
  public readonly refs = new RefRegistry();

  public getSemanticSnapshot(options: SnapshotOptions = {}): SemanticPageSnapshot {
    this.refs.begin(this.document);
    const snap = extractFramedSnapshot(this.snapshotParts(), this.url, this.document.title, options, this.refs);
    snap.documentKey = this.refs.documentKey;
    snap.frames = this.listFrames();
    this.lastSnapshot = snap;
    return snap;
  }

  // See LocatorContext.actionElement
  private actionElement(id: string): MemoraElement | null | undefined {
    if (this.refs.currentScope !== this.document) return undefined;
    if (!this.refs.has(id)) return null;
    const attached = (): MemoraElement | null => {
      const el = this.refs.nodeOf(id) as MemoraElement | undefined;
      return el && el.isConnected && el.ownerDocument === this.document ? el : null;
    };
    const el = attached();
    if (el) return el;
    // Re-rendered (a framework replaced the node): the registry hands the ID to the matching new element
    extractFramedSnapshot(this.snapshotParts(), this.url, this.document.title, { filterHidden: false }, this.refs);
    return attached();
  }

  // The documents a snapshot covers: this one, then its loaded iframes (depth first)
  protected snapshotParts(): SnapshotPart[] {
    const parts: SnapshotPart[] = [{ doc: this.document, url: this.url }];
    const visit = (page: MemoraPage) => {
      for (const el of frameElements(page.document)) {
        const rec = page.frameRecords.get(el);
        if (!rec?.page || rec.loading) continue;
        parts.push({ frame: rec.id, frameUrl: rec.page.url, frameName: getAttr(el, 'name') || undefined, doc: rec.page.document, url: rec.page.url });
        visit(rec.page);
      }
    };
    visit(this);
    return parts;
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

      const type = (getAttr(elem, 'type') || '').toLowerCase();
      if (elem.localName === 'input' && (type === 'checkbox' || type === 'radio')) {
        const shouldCheck = val === 'true' || val === '1' || val === 'yes' || val === 'checked' || val === 'on';
        const before = hasAttr(elem, 'checked');
        if (before !== shouldCheck) {
          // A person clicks the box, and frameworks listen for that click; a radio button cannot be clicked off
          if (type === 'checkbox' || shouldCheck) {
            if (!clickOn(this, elem, true)) { skipped.push(target); continue; }
          } else {
            this.setChecked(elem, false);
            elem._emit({ type: 'input', target: elem, bubbles: true });
            elem._emit({ type: 'change', target: elem, bubbles: true });
          }
        }
      } else if (elem.localName === 'select') {
        const option = elem.querySelector(`option[value="${val}"]`) ||
          elem.querySelectorAll('option').find(o => o.textContent.trim() === val);
        if (option) {
          this.selectOption(option);
        } else {
          writeValue(elem, val);
          elem._emit({ type: 'change', target: elem, bubbles: true });
        }
      } else if (getAttr(elem, 'contenteditable') === 'true' || getAttr(elem, 'contenteditable') === '') {
        elem.textContent = val;
        elem._emit({ type: 'input', target: elem, bubbles: true });
        elem._emit({ type: 'change', target: elem, bubbles: true });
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
        if (getAttr(el, 'aria-hidden') !== 'true' && isElementRendered(el) && visibilityOf(el) === 'visible') return el;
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
      html: withShadowRoots(() => this.document.outerHTML),
      cookies: this.fetcher.dumpCookies(this.url),
      cookieList: this.fetcher.cookieJar.list(),
      localStorage: this._sandbox ? this._sandbox.localStorage.dump() : {},
      sessionStorage: this._sandbox ? this._sandbox.sessionStorage.dump() : {},
    };
  }

  public restoreState(state: PageState, from?: MemoraPage): void {
    this.url = state.url;
    this.loadDocument(state.html, from?.loader);
    if (Array.isArray(state.cookieList)) this.fetcher.cookieJar.restore(state.cookieList);
    else this.fetcher.restoreCookies(state.cookies, /^https?:/.test(state.url || '') ? state.url : undefined);
    this.sandbox.localStorage.restore(state.localStorage);
    this.sandbox.sessionStorage.restore(state.sessionStorage);
  }

  public fork(options?: { isolated?: boolean }): MemoraPage {
    const cookieJar = options?.isolated ? undefined : this.fetcher.cookieJar.clone();
    const cloned = new MemoraPage(this.stealth, this.network, this.pool, cookieJar);
    cloned.setEmulation(this.emulation, this.extraHTTPHeaders, this.emulatedScreen);
    cloned.onDialog = this.onDialog;
    cloned.onPopup = this.onPopup;
    const state = this.dumpState();
    copyDatabases(this.fetcher.cookieJar, cloned.fetcher.cookieJar);
    cloned.restoreState(state, this);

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
// Text and XML in a frame: the document a browser makes of it, which the page around it may read
function frameText(contentType: string, body: string): { html: string; type: string } | null {
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (/[/+]xml$/.test(type)) return { html: body, type };
  if (!/^text\/(?!html$)|^application\/(json|javascript)$/.test(type)) return null;
  return { html: `<html><head></head><body><pre>${body.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre></body></html>`, type: 'text/html' };
}

export async function encodeMultipart(entries: Array<[string, string | File]>, charset = 'utf-8'): Promise<{ body: Uint8Array; contentType: string }> {
  const boundary = `----OrbisFormBoundary${crypto.randomBytes(12).toString('hex')}`;
  const esc = (v: string) => v.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
  const CRLF = '\r\n';
  const parts: Buffer[] = [];
  for (const [name, value] of entries) {
    if (typeof value === 'string') {
      const text = value.replace(/\r\n|\r|\n/g, CRLF);
      parts.push(encodeText(`--${boundary}${CRLF}Content-Disposition: form-data; name="${esc(name)}"${CRLF}${CRLF}${text}${CRLF}`, charset));
    } else {
      parts.push(encodeText(`--${boundary}${CRLF}Content-Disposition: form-data; name="${esc(name)}"; filename="${esc(value.name)}"${CRLF}Content-Type: ${value.type || 'application/octet-stream'}${CRLF}${CRLF}`, charset));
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
