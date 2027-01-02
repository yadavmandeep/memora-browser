import { SelfHealingLocator } from '../dom/healing.js';
import { AgentBlackboard } from '../memory/index.js';
import { SessionImporter } from '../vault/importer.js';
import { FlightRecorder, FlightSession, FlightDomSnapshot, buildDomSnapshot, SnapshotStylesheet } from '../recorder/index.js';
import { parseSameSite, type StoredCookie } from '../network/cookie-jar.js';
import { PIIMasker } from '../firewall/pii/index.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, Page, Frame, Response, CDPSession, Download, Locator, Request as PageRequest, Route } from 'playwright-core';
import { parseHTML } from '../dom/parser.js';
import { extractSemanticSnapshot, extractFramedSnapshot, type SnapshotPart } from '../distiller/semantic-tree.js';
import { RefRegistry } from '../distiller/refs.js';
import { convertToMarkdown, MarkdownOptions } from '../distiller/markdown.js';
import { detectDocumentKind, extractDocument, type DocumentExtraction } from '../distiller/document-extractor.js';
import { extractStructuredData, StructuredPageData } from '../distiller/structured-data.js';
import { extractWithSchema, DynamicExtractionSchema, UniversalExtractedData } from '../distiller/schema-extractor.js';
import { computePageDiff } from '../distiller/diff.js';
import { saveSessionToFile, loadSessionFromFile, validateSessionData } from './session.js';
import { smartWaitForPage } from './smart-wait.js';
import { captureVisionSnapshot } from '../vision/annotator.js';
import { SessionVault, SessionVaultConfig } from '../vault/index.js';
import { SmartWaitOptions, SmartWaitResult, VisionOptions, VisionSnapshot, VaultProfileSummary, SemanticPageSnapshot, FrameInfo, InteractiveElement, NetworkOptions, SnapshotOptions, PageDiff, FormFillOptions, FormFillResult, SessionData } from '../types/index.js';
import { RobotsStore, RobotsBlockedError } from '../network/robots.js';
import { toPlaywrightProxy } from '../network/proxy.js';
import { detectChallenge, ChallengeSignal } from '../challenge/detector.js';
import { ChallengeCooldown, DEFAULT_CHALLENGE_COOLDOWN_SEC } from '../challenge/cooldown.js';
import { ChallengeDetectedError } from '../challenge/errors.js';
import { DomainGuard, DomainDecision } from '../firewall/domains.js';
import { FirewallBlockedError } from '../firewall/errors.js';
import { mimeTypeFor } from './files.js';
import { NetworkMonitor, type NetworkEntry, type ResourceType } from '../network/network-log.js';
import { assertNavigableUrl } from '../network/local-urls.js';
import { signRequest } from '../network/fetcher.js';
import {
  DEFAULT_VIEWPORT,
  type ActionType, type ActOptions, type ActResult, type TabInfo, type WaitSpec, type WaitResult,
  type DialogPolicy, type DialogRecord, type DialogType, type EmulationOptions, type EmulationState,
  type DownloadOptions, type DownloadResult, type PdfOptions, type PdfResult, type ScreenshotOptions, type EngineAgentAPI,
  SubmitGuard, SubmitRequest,
} from './agent-api.js';
import { expandDevice, stripUndefined, urlMatcher, filenameFromDisposition, filenameFromUrl, safeFilename, hostSlug, paperSize } from './chrome-helpers.js';
import { resolveOutputDir, resolveOutputFile, freePath, writeNew } from './output-paths.js';

export interface ChromeEngineOptions {
  headless?: boolean;
  // Attach to a running Chrome (http://host:port or ws://...); the user's browser and tabs are never closed
  cdpUrl?: string;
  // Launch with this Chrome profile directory (cookies, logins and storage persist across runs)
  userDataDir?: string;
  emulation?: EmulationOptions;
}

// Headless Chrome announces itself as HeadlessChrome; this is what a regular desktop Chrome sends
const HEADLESS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export function findSystemChrome(): string | null {
  const candidatePaths = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ];

  for (const p of candidatePaths) {
    if (p && fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

// A navigation that carries a body: a form post (GET forms and links are plain navigations)
function isSubmission(method: string): boolean {
  const m = method.toUpperCase();
  return m !== 'GET' && m !== 'HEAD';
}

// How long settlePage waits for API calls, and for a page that only keeps changing
const REQUEST_SETTLE_MS = 6000;
const QUIET_SETTLE_MS = 1500;
// A call that ends later than this was held open by the server
const LONG_POLL_MS = 15000;
const requestKey = (req: PageRequest): string => `${req.method()} ${req.url().split(/[?#]/)[0]}`;

export class ChromeEngine implements EngineAgentAPI {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  // The active tab
  private page: Page | null = null;
  private logs: Array<{ type: string; text: string; timestamp: number }> = [];
  private actionSelectorMap: Map<string, string> = new Map();
  // @ids of elements inside iframes -> their frame; the documentKey the maps belong to
  private actionFrames: Map<string, Frame> = new Map();
  private actionInfo: Map<string, InteractiveElement> = new Map();
  private actionsKey = '';
  // Stable action ids per tab and stable frame ids per tab
  private refRegistries = new WeakMap<Page, RefRegistry>();
  // Network log and mocks (memora_network): entries per Playwright request, mock route state
  public readonly netlog = new NetworkMonitor();
  // Scripts and API calls in flight per tab, with their start time (settlePage)
  private runningRequests = new WeakMap<Page, Map<PageRequest, number>>();
  // Requests that were still open when settlePage gave up on them (long polling): not waited for again
  private readonly heldOpen = new Set<string>();
  private requestEntries = new WeakMap<object, NetworkEntry>();
  private mockedRequests = new WeakSet<object>();
  private mockRouteOn: BrowserContext | null = null;
  private mockRoutePages = new WeakSet<Page>();
  private readonly mockHandler = (route: Route) => this.routeMocks(route);
  private frameIds = new WeakMap<Page, { map: WeakMap<Frame, string>; next: number }>();
  private visionTargetMap: Map<string, { center: { x: number; y: number } }> = new Map();
  private vault: SessionVault | null = null;
  private lastSnapshot: SemanticPageSnapshot | null = null;
  private recorder: FlightRecorder | null = null;
  private piiMasker: PIIMasker = new PIIMasker();
  private maskPII: boolean = false;
  private healingLocator: SelfHealingLocator = new SelfHealingLocator();
  private blackboard: AgentBlackboard = new AgentBlackboard();
  private chromePath: string | null;
  private network: NetworkOptions;
  private cooldown: ChallengeCooldown;
  private lastChallenge: ChallengeSignal | null = null;
  private lastChallengeCooldownSec: number = 0;
  private headless: boolean;
  // Last main-frame document response and a counter of main-frame navigations (human handoff)
  private mainResponse: { url: string; status: number; headers: Record<string, string> } | null = null;
  private mainNavigations: number = 0;
  // Firewall domain rules (NetworkOptions.domainPolicy) and the last main-frame navigation they refused
  private domains: DomainGuard | null;
  private robots: RobotsStore | null = null;
  private firewallBlock: DomainDecision | null = null;
  private opCount: number = 0;
  private recycleAfter: number = 0;
  // Non-HTML main document (PDF, Office, CSV, JSON...) extracted from the response bytes. `shownAt` is
  // the page URL after the rendering was injected; any later navigation (or another tab) makes the view stale.
  // Kept per tab, so switching away and back keeps a shown document.
  private documentViews = new Map<Page, { url: string; shownAt: string; extraction: DocumentExtraction; bytes: Buffer }>();

  // How the browser was obtained decides what close() may tear down: a CDP-attached Chrome is the user's
  private mode: 'launch' | 'persistent' | 'cdp';
  private cdpUrl?: string;
  private userDataDir?: string;
  private starting: Promise<void> | null = null;
  private needsInterception = false;
  // Tabs: a stable id per page, the pages this engine opened, per-page setup and CDP sessions. Emulation
  // overrides live as long as their CDP session, so one session per page is kept open.
  private tabIds = new Map<Page, string>();
  private tabSeq = 0;
  private ownedPages = new Set<Page>();
  private userPages = new WeakSet<Page>();
  private pageReady = new Map<Page, Promise<void>>();
  private cdpSessions = new Map<Page, Promise<CDPSession>>();
  private dialogPolicy: DialogPolicy = { action: 'accept' };
  private dialogs: DialogRecord[] = [];
  private downloads: DownloadResult[] = [];
  // download({target}) takes the next download instead of the automatic saver
  private downloadWaiter: ((d: Download) => void) | null = null;
  // goto() turns document downloads into a document view; those are not saved as files too
  private navigatingPages = new Set<Page>();
  // Requested emulation (merged across calls) and the browser's own values for everything not requested.
  // liveEmulation: the requested state has to be pushed into each tab over CDP (after emulate(), or when
  // attached to a Chrome whose context options we don't control).
  private emu: EmulationOptions;
  private baseline: { userAgent: string; locale: string; timezoneId: string; viewport: { width: number; height: number }; deviceScaleFactor: number; colorScheme: 'light' | 'dark' } =
    { userAgent: '', locale: '', timezoneId: '', viewport: { ...DEFAULT_VIEWPORT }, deviceScaleFactor: 1, colorScheme: 'light' };
  private liveEmulation = false;
  // addInitScript sources, applied to every context this engine creates (or, attached over CDP, our tabs)
  private initScripts: string[] = [];
  // Firewall submit guard (setSubmitGuard): checks in flight and the first submission it stopped
  private submitGuard: SubmitGuard | null = null;
  private submitChecks = new Set<Promise<unknown>>();
  private submitBlock: Error | null = null;
  // Tabs whose own requests (main frame and in-process iframes, every redirect hop) go through our CDP
  // Fetch interception
  private interceptedPages = new WeakSet<Page>();

  constructor(network: NetworkOptions = {}, options: ChromeEngineOptions = {}) {
    this.headless = options.headless ?? true;
    this.cooldown = new ChallengeCooldown(network.challengeCooldownSec ?? DEFAULT_CHALLENGE_COOLDOWN_SEC);
    this.domains = network.domainPolicy ? new DomainGuard(network.domainPolicy) : null;
    this.cdpUrl = options.cdpUrl;
    this.userDataDir = options.userDataDir;
    this.mode = options.cdpUrl ? 'cdp' : options.userDataDir ? 'persistent' : 'launch';
    this.emu = options.emulation ? stripUndefined(expandDevice(options.emulation)) : {};
    // Attaching to a running Chrome needs no local executable
    const found = findSystemChrome();
    if (!found && !this.cdpUrl) {
      throw new Error('No Google Chrome or Microsoft Edge executable found on this machine.');
    }
    this.chromePath = found;
    this.network = network;
    this.recycleAfter = (network as any).recycleAfter ?? 0;
    if (network.proxyBearerToken) {
      // Chrome cannot attach Proxy-Authorization to CONNECT tunnels; only basic auth works here
      process.stderr.write('[Memora] --proxy-bearer-token is ignored by the Chrome engine; put user:pass in the proxy URL instead\n');
    }
    if (this.cdpUrl && network.proxy) {
      process.stderr.write('[Memora] --proxy is ignored when attaching to a running Chrome (--cdp-url); start that Chrome with --proxy-server instead\n');
    }
  }

  private launchArgs(): string[] {
    return [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-infobars',
      ...(this.network.lowMemory ? [
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--renderer-process-limit=2',
        '--disable-extensions',
        '--disable-component-extensions-with-background-pages',
        '--disable-default-apps',
        '--disable-background-networking',
        '--disable-sync',
        '--disable-translate',
        '--disable-speech-api',
        '--disable-features=AudioServiceOutOfProcess,IsolateOrigins,site-per-process,Translate,BackForwardCache',
        '--js-flags=--max-old-space-size=128 --optimize_for_size',
        '--force-color-profile=srgb',
        '--metrics-recording-only',
        '--mute-audio',
        '--no-first-run',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding'
      ] : [])
    ];
  }

  // Context options for a browser we launch: emulation goes in up front so the first document already sees it
  private contextOptions(): Record<string, any> {
    const e = this.emu;
    const headers = { ...(this.network.headers || {}), ...(e.extraHTTPHeaders || {}) };
    return stripUndefined({
      viewport: e.viewport ?? DEFAULT_VIEWPORT,
      // A visible window (human handoff) keeps the installed Chrome's own UA: a pinned UA that
      // doesn't match the real browser version makes challenges fail for the person solving them
      userAgent: e.userAgent || this.network.userAgent || (this.headless ? HEADLESS_UA : undefined),
      deviceScaleFactor: e.deviceScaleFactor,
      isMobile: e.isMobile,
      hasTouch: e.hasTouch,
      // locale and timezoneId are left out on purpose: Chrome allows one locale/timezone override per tab
      // and the session that set it is Playwright's, so emulate() could never change them later. They are
      // applied over our own CDP session instead (applyPageEmulation), before the tab is first used.
      geolocation: e.geolocation ? { latitude: e.geolocation.latitude, longitude: e.geolocation.longitude, accuracy: e.geolocation.accuracy ?? 0 } : undefined,
      permissions: e.geolocation ? ['geolocation'] : undefined,
      colorScheme: e.colorScheme,
      reducedMotion: e.reducedMotion,
      offline: e.offline,
      extraHTTPHeaders: Object.keys(headers).length ? headers : undefined,
      ignoreHTTPSErrors: this.network.insecureTls,
      acceptDownloads: this.network.acceptDownloads ?? true,
    });
  }

  private async ensurePage(): Promise<Page> {
    if (this.browser && !this.browser.isConnected()) this.resetBrowserState();
    if (!this.context) {
      this.starting ??= this.start().finally(() => { this.starting = null; });
      await this.starting;
    }
    if (!this.page || this.page.isClosed()) {
      const open = this.openTabs();
      this.page = open.length ? open[open.length - 1] : await this.openPage();
    }
    await this.pageReady.get(this.page);
    return this.page;
  }

  // Attached to a user's Chrome, only tabs we opened (and popups they opened) are ours to drive
  private isOurs(page: Page): boolean {
    return this.mode !== 'cdp' || this.ownedPages.has(page);
  }

  // Playwright dismisses dialogs on pages with no dialog listener; a user's own tab keeps its dialogs
  private leaveAlone(page: Page): void {
    if (this.isOurs(page) || this.userPages.has(page)) return;
    this.userPages.add(page);
    page.on('dialog', () => { /* the user answers it */ });
  }

  private onNewPage(page: Page): void {
    if (this.mode !== 'cdp' || this.ownedPages.has(page)) {
      this.attachPage(page);
      return;
    }
    this.leaveAlone(page);
    page.opener().then((op) => {
      if (this.ownedPages.has(page) || !op || !this.ownedPages.has(op)) return;
      this.ownedPages.add(page);
      this.attachPage(page);
    }).catch(() => {});
  }

  // Domain firewall through Playwright's router: registered before a popup's first request can leave
  // (the per-page Fetch interception attaches only after the page exists, and also covers redirect hops)
  private routeDomains(route: Route): Promise<void> {
    const req = route.request();
    const url = req.url();
    if (!this.domains || !/^https?:/i.test(url)) return route.fallback();
    let navigation = req.isNavigationRequest();
    // A popup's first navigation has no frame yet (frame() throws): that is a top-level navigation too
    try { navigation = navigation && req.frame().parentFrame() === null; } catch { /* frame not created yet */ }
    const d = this.domains.check(url, { navigation });
    if (!d.allowed) {
      this.domains.report(d);
      if (d.enforced) {
        if (navigation) this.firewallBlock = d;
        this.logs.push({ type: 'warning', text: `[Memora] blocked by firewall (${d.rule}): ${url}`, timestamp: Date.now() });
        return route.abort('blockedbyclient');
      }
    }
    return route.fallback();
  }

  private get usesAgentRoute(): boolean {
    return !!(this.domains || this.network.requestSigner);
  }

  // Firewall submit guard and Web Bot Auth signing through Playwright's router, which sees every frame
  // (out-of-process iframes too) and a popup's first request. Redirect hops are re-signed by the per-tab
  // Fetch interception (interceptRequests), which pauses each hop.
  private async routeAgent(route: Route): Promise<void> {
    const req = route.request();
    const url = req.url();
    if (!/^https?:/i.test(url)) return route.fallback();
    if (this.submitGuard && req.isNavigationRequest() && isSubmission(req.method())) {
      const verdict = this.checkSubmit({ url, method: req.method() });
      if (!(await verdict)) return route.abort('blockedbyclient');
    }
    if (!this.network.requestSigner || this.signedByFetch(req)) return route.fallback();
    const headers = await req.allHeaders().catch(() => req.headers());
    signRequest(this.network.requestSigner, req.method(), url, headers);
    return route.fallback({ headers });
  }

  // Main-frame requests of an intercepted tab are signed per hop by interceptRequests. Signing them here
  // too would be wrong: Playwright re-applies a route's header override to every redirect hop, so a hop to
  // another authority would carry this hop's signature.
  private signedByFetch(req: ReturnType<Route['request']>): boolean {
    try {
      const f = req.frame();
      return f.parentFrame() === null && this.interceptedPages.has(f.page());
    } catch {
      return false; // a popup's first request or a worker's: no frame yet
    }
  }

  // Runs the guard for one submission; false when it refused (the error is kept for the running act())
  private checkSubmit(r: SubmitRequest): Promise<boolean> {
    const guard = this.submitGuard;
    if (!guard) return Promise.resolve(true);
    const p = guard(r).then(() => true, (err) => {
      this.submitBlock ??= err instanceof Error ? err : new Error(String(err));
      this.logs.push({ type: 'warning', text: `[Memora] form submission stopped by the firewall: ${r.method} ${r.url}`, timestamp: Date.now() });
      return false;
    });
    this.submitChecks.add(p);
    p.finally(() => this.submitChecks.delete(p)).catch(() => {});
    return p;
  }

  public setSubmitGuard(guard: SubmitGuard | null): void {
    this.submitGuard = guard;
    this.submitBlock = null;
  }

  // Waits for submit checks started by the action (a confirmation can take a while), then reports a refusal
  private async settleSubmitChecks(): Promise<void> {
    while (this.submitChecks.size) await Promise.all([...this.submitChecks]);
    const blocked = this.submitBlock;
    this.submitBlock = null;
    if (blocked) throw blocked;
  }

  public async addInitScript(source: string): Promise<void> {
    this.initScripts.push(source);
    if (!this.context) return;
    if (this.mode === 'cdp') {
      for (const p of this.openTabs()) await p.addInitScript({ content: source }).catch(() => {});
    } else {
      await this.context.addInitScript({ content: source });
    }
  }

  // The active tab's Playwright page (null before the first navigation); live view, passkeys
  public getActivePage(): Page | null {
    return this.page && !this.page.isClosed() ? this.page : null;
  }

  private async start(): Promise<void> {
    // Loaded here, not at the top: it is most of what the MCP server would read from disk at start
    const { chromium } = await import('playwright-core');
    if (this.mode === 'cdp') {
      this.browser = await chromium.connectOverCDP(this.cdpUrl!);
      this.context = this.browser.contexts()[0] ?? await this.browser.newContext(this.contextOptions());
    } else if (this.mode === 'persistent') {
      this.context = await chromium.launchPersistentContext(this.userDataDir!, {
        executablePath: this.chromePath!,
        headless: this.headless,
        args: this.launchArgs(),
        proxy: toPlaywrightProxy(this.network),
        ...this.contextOptions(),
      });
      this.browser = this.context.browser();
    } else {
      if (!this.browser || !this.browser.isConnected()) {
        this.browser = await chromium.launch({
          executablePath: this.chromePath!,
          headless: this.headless,
          args: this.launchArgs(),
          proxy: toPlaywrightProxy(this.network),
        });
      }
      this.context = await this.browser.newContext(this.contextOptions());
    }
    const ctx = this.context;
    const browser = this.browser;
    ctx.on('close', () => {
      // A launched browser outlives its context (recycle): keep it so it is reused or closed, not orphaned
      if (this.context === ctx) this.resetBrowserState(this.mode === 'launch');
    });
    browser?.on('disconnected', () => {
      if (this.browser === browser) this.resetBrowserState();
    });

    // Same rules as the native engine: every http(s) request, subresources included
    this.robots = this.network.obeyRobots
      ? new RobotsStore({ agent: this.network.robotsAgent, userAgent: this.network.userAgent })
      : null;
    this.needsInterception = !!(
      this.robots ||
      this.domains ||
      this.network.requestSigner ||
      this.network.blockMedia ||
      this.network.blockImages ||
      this.network.stripMode
    );

    if (this.mode === 'cdp') {
      // The user's context was created without our options: everything goes per tab, into our tabs only
      if (this.network.userAgent && !this.emu.userAgent) this.emu.userAgent = this.network.userAgent;
      this.liveEmulation = Object.keys(this.emu).length > 0 || !!(this.network.headers && Object.keys(this.network.headers).length);
    } else {
      // Registered before the domain route, so the domain check (which Playwright runs first) refuses
      // blocked hosts before a person is asked to confirm anything
      if (this.usesAgentRoute) await ctx.route('**/*', (route) => this.routeAgent(route));
      if (this.domains) await ctx.route('**/*', (route) => this.routeDomains(route));
      for (const src of this.initScripts) await ctx.addInitScript({ content: src });
      this.liveEmulation = this.liveEmulation || this.emu.locale !== undefined || this.emu.timezoneId !== undefined;
    }

    if (this.netlog.hasMocks && this.mode !== 'cdp') await this.syncNetworkMocks();
    // Popups and target=_blank tabs become tabs too
    ctx.on('page', (p) => this.onNewPage(p));
    const existing = ctx.pages().filter((p) => !p.isClosed());
    for (const p of existing) this.onNewPage(p);
    // Attached to a user's Chrome we work in a tab of our own, never in one of theirs
    this.page = this.mode !== 'cdp' && existing.length ? existing[0] : await this.openPage();
    await this.pageReady.get(this.page);
    await this.captureBaseline(this.page);
    if (this.mode === 'cdp' && this.liveEmulation) await this.applyContextEmulation(this.emu);
  }

  private resetBrowserState(keepBrowser: boolean = false): void {
    this.context = null;
    this.mockRouteOn = null;
    this.page = null;
    if (!keepBrowser) this.browser = null;
    this.tabIds.clear();
    this.ownedPages.clear();
    this.pageReady.clear();
    this.cdpSessions.clear();
    this.navigatingPages.clear();
    this.documentViews.clear();
  }

  // What the browser reports for everything emulation leaves alone (getEmulation())
  private async captureBaseline(page: Page): Promise<void> {
    const b = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      locale: navigator.language,
      timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
      width: window.innerWidth,
      height: window.innerHeight,
      dpr: window.devicePixelRatio,
      dark: window.matchMedia('(prefers-color-scheme: dark)').matches,
    })).catch(() => null);
    if (!b) return;
    this.baseline = {
      userAgent: b.userAgent,
      locale: b.locale,
      timezoneId: b.timezoneId,
      viewport: page.viewportSize() ?? { width: b.width, height: b.height },
      deviceScaleFactor: this.emu.deviceScaleFactor === undefined ? b.dpr : this.baseline.deviceScaleFactor,
      colorScheme: this.emu.colorScheme === undefined ? (b.dark ? 'dark' : 'light') : this.baseline.colorScheme,
    };
  }

  private async openPage(): Promise<Page> {
    const p = await this.context!.newPage();
    this.ownedPages.add(p);
    this.attachPage(p);
    await this.pageReady.get(p);
    return p;
  }

  private cdpFor(page: Page): Promise<CDPSession> {
    let s = this.cdpSessions.get(page);
    if (!s) {
      s = page.context().newCDPSession(page);
      this.cdpSessions.set(page, s);
      s.catch(() => this.cdpSessions.delete(page));
    }
    return s;
  }

  // Listeners every tab needs (logs, handoff bookkeeping, dialogs, downloads), plus the firewall and
  // live emulation before the tab is used
  private attachPage(page: Page): void {
    if (this.tabIds.has(page) || !this.isOurs(page)) return;
    const id = `t${++this.tabSeq}`;
    this.tabIds.set(page, id);

    page.on('console', (msg) => {
      this.logs.push({
        type: msg.type(),
        text: msg.text(),
        timestamp: Date.now()
      });
    });
    page.on('response', (resp) => {
      if (page !== this.page) return;
      const req = resp.request();
      if (!req.isNavigationRequest() || resp.frame() !== page.mainFrame()) return;
      this.mainResponse = { url: resp.url(), status: resp.status(), headers: resp.headers() };
    });
    page.on('framenavigated', (frame) => {
      if (page === this.page && frame === page.mainFrame()) this.mainNavigations++;
    });
    page.on('pageerror', (err) => {
      this.logs.push({
        type: 'error',
        text: `[Page Uncaught Exception]: ${err.message}`,
        timestamp: Date.now()
      });
    });
    page.on('dialog', (dialog) => {
      const type = dialog.type() as DialogType;
      const policy = this.dialogPolicy;
      const rec: DialogRecord = {
        type,
        message: dialog.message(),
        handled: policy.action === 'accept' ? 'accepted' : 'dismissed',
        url: page.url(),
        timestamp: Date.now(),
      };
      if (type === 'prompt') rec.defaultValue = dialog.defaultValue();
      const response = policy.action === 'accept' && type === 'prompt' ? (policy.promptText ?? dialog.defaultValue()) : undefined;
      if (response !== undefined) rec.response = response;
      this.dialogs.push(rec);
      this.logs.push({
        type: 'dialog',
        text: `[dialog] ${type} ${JSON.stringify(rec.message)} -> ${rec.handled}${response !== undefined ? ` with ${JSON.stringify(response)}` : ''} (tab ${id})`,
        timestamp: rec.timestamp,
      });
      (policy.action === 'accept' ? dialog.accept(response) : dialog.dismiss()).catch(() => {});
    });
    page.on('download', (d) => { this.onDownload(page, d).catch(() => {}); });
    this.logNetwork(page);
    page.on('close', () => {
      this.tabIds.delete(page);
      this.ownedPages.delete(page);
      this.pageReady.delete(page);
      this.cdpSessions.delete(page);
      this.documentViews.delete(page);
      if (this.page === page) {
        const rest = this.openTabs();
        this.page = rest.length ? rest[rest.length - 1] : null;
        // The closed tab's @ids must not run in the tab that is now active (as switchTab / closeTab do)
        this.forgetTargets();
      }
    });

    if (this.page && page !== this.page) {
      this.logs.push({ type: 'info', text: `[tab] opened ${id}${page.url() && page.url() !== 'about:blank' ? ` ${page.url()}` : ''}`, timestamp: Date.now() });
    }
    if (this.network.onResponse) {
      page.on('response', (resp) => {
        if (resp.status() !== 402) return;
        (async () => {
          const headers = await resp.allHeaders().catch(() => resp.headers());
          const body = await resp.text().catch(() => undefined);
          this.network.onResponse?.({ url: resp.url(), status: 402, headers, ...(body !== undefined ? { body } : {}) });
        })().catch(() => {});
      });
    }
    const ready = (async () => {
      if (this.mode === 'cdp' && this.usesAgentRoute) await page.route('**/*', (route) => this.routeAgent(route));
      if (this.mode === 'cdp' && this.domains) await page.route('**/*', (route) => this.routeDomains(route));
      if (this.mode === 'cdp') for (const src of this.initScripts) await page.addInitScript({ content: src });
      // This page only: syncNetworkMocks() waits for every tab to be ready, this one included (it would wait for itself)
      if (this.mode === 'cdp' && this.netlog.hasMocks && !this.mockRoutePages.has(page)) {
        await page.route('**/*', this.mockHandler);
        this.mockRoutePages.add(page);
      }
      if (this.needsInterception) await this.interceptRequests(page);
      if (this.liveEmulation) {
        // The UA override needs the browser's own UA when only the locale changes
        if (!this.baseline.userAgent) await this.captureBaseline(page);
        await this.applyPageEmulation(page).catch(() => {});
      }
    })();
    ready.catch(() => {});
    this.pageReady.set(page, ready);
  }

  private async onDownload(page: Page, d: Download): Promise<void> {
    const waiter = this.downloadWaiter;
    if (waiter) {
      this.downloadWaiter = null;
      waiter(d);
      return;
    }
    if (this.navigatingPages.has(page)) {
      await d.cancel().catch(() => {});
      return;
    }
    try {
      const r = await this.saveDownload(d, this.defaultDownloadDir());
      this.logs.push({ type: 'info', text: `[download] saved ${r.path} (${r.bytes} bytes) from ${r.url}`, timestamp: Date.now() });
    } catch (e: any) {
      this.logs.push({ type: 'warning', text: `[download] failed for ${d.url()}: ${String(e?.message || e).split('\n')[0]}`, timestamp: Date.now() });
    }
  }

  private defaultDownloadDir(): string {
    return resolveOutputDir(undefined, 'downloads');
  }

  private async saveDownload(d: Download, dir: string, filename?: string): Promise<DownloadResult> {
    const name = safeFilename(filename || d.suggestedFilename() || filenameFromUrl(d.url()));
    const dest = freePath(dir, name);
    await d.saveAs(dest);
    const rec: DownloadResult = { path: dest, filename: path.basename(dest), bytes: fs.statSync(dest).size, mimeType: mimeTypeFor(dest), url: d.url() };
    this.downloads.push(rec);
    return rec;
  }

  public getDownloads(clear: boolean = false): DownloadResult[] {
    const copy = [...this.downloads];
    if (clear) this.downloads.length = 0;
    return copy;
  }

  public getChallenge(): { signal: ChallengeSignal | null; cooldownSec: number } {
    return { signal: this.lastChallenge, cooldownSec: this.lastChallengeCooldownSec };
  }

  private async detectOn(page: Page, resp: Response | null): Promise<void> {
    this.lastChallenge = resp
      ? detectChallenge({ url: page.url(), status: resp.status(), headers: await resp.allHeaders(), html: await page.content() })
      : null;
    this.lastChallengeCooldownSec = this.cooldown.record(this.lastChallenge);
    if (this.lastChallenge?.blocking && this.network.onChallenge === 'stop') {
      throw new ChallengeDetectedError(this.lastChallenge, this.lastChallengeCooldownSec);
    }
  }

  // ── Human handoff support ────────────────────────────────────────────────
  // Opens a URL for a person to look at: no cooldown check, no detection, never throws on a
  // challenge. The agent-facing goto() keeps its normal policy.
  public async openForHuman(url: string, timeoutMs: number = 30000): Promise<void> {
    const page = await this.ensurePage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => {});
  }

  public get navigationCount(): number {
    return this.mainNavigations;
  }

  public isClosed(): boolean {
    return !this.context || (this.browser !== null && !this.browser.isConnected()) || !this.page || this.page.isClosed();
  }

  // Challenge signal of what is on screen right now (after the person interacted with it)
  public async currentChallenge(): Promise<ChallengeSignal | null> {
    const page = await this.ensurePage();
    let html = '';
    try {
      html = await page.content();
    } catch {
      return null; // mid-navigation; caller polls again
    }
    const main = this.mainResponse;
    return detectChallenge({
      url: page.url(),
      // Status/headers belong to the document only while the URL still matches it
      status: main && main.url === page.url() ? main.status : 200,
      headers: main && main.url === page.url() ? main.headers : {},
      html,
    });
  }

  // Called when a handoff resolves and this engine becomes the agent's engine
  public adoptAfterHandoff(signal: ChallengeSignal | null): void {
    this.cooldown.clear();
    this.lastChallenge = signal;
    this.lastChallengeCooldownSec = 0;
  }

  // Local files and browser-internal pages are refused as top-level navigations unless allowFileUrls is set
  private assertNavigable(url: string): void {
    assertNavigableUrl(url, this.network.allowFileUrls);
  }

  // page.goto that survives Chrome still committing the error page of a previous failed navigation
  private async gotoOnce(page: Page, url: string, timeout: number): Promise<Response | null> {
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    } catch (e: any) {
      if (!/interrupted by another navigation/i.test(String(e?.message || e))) throw e;
      await page.waitForLoadState('load', { timeout: 3000 }).catch(() => {});
      return page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    }
  }

  // Client-rendered pages draw after the document loaded: a lazy route shows a spinner first, then its
  // content. Waits until an app shell shows text or controls, then until the scripts and API calls started
  // since `since` are done and the DOM is quiet. Bounded: a page that polls or animates is read as it is.
  // `loaded`: a new document; after an action a page with nothing under way is not held up.
  private async settlePage(page: Page, since: number, loaded = false): Promise<void> {
    await page.waitForFunction(() => {
      if (!document.querySelector('#root, #app, #__next, #__nuxt')) return true; // not an app shell
      const body = document.body;
      return !!body && (!!body.innerText.trim() || !!body.querySelector('a[href], button, input, select, textarea, canvas, img, video, iframe'));
    }, undefined, { timeout: 5000 }).catch(() => {});
    // Pages behind a login often need seconds for their API calls. A page that keeps starting new ones (polling)
    // or keeps changing by itself is not waited for that long
    const begin = Date.now();
    const deadline = begin + REQUEST_SETTLE_MS;
    const quietBy = begin + QUIET_SETTLE_MS;
    let workedAt = begin;
    let worked = false;
    // Calls the page made at once, and calls an answer led to (first the user, then their data)
    const awaited = () => [...(this.runningRequests.get(page) ?? [])]
      .filter(([req, at]) => at >= since && (worked || at <= Math.max(quietBy, workedAt + 300)) && !this.heldOpen.has(requestKey(req)));
    const busy = () => awaited().length > 0;
    if (!loaded && !busy()) return;
    while (!page.isClosed() && Date.now() < deadline) {
      if (busy()) {
        await new Promise((r) => setTimeout(r, 25));
        worked = true;
        continue;
      }
      // Counted from here, not from the last look: this process may have been held up in between
      if (worked) workedAt = Date.now();
      worked = false;
      // What the last answer draws gets a moment too, also when it came late
      const left = Math.min(deadline, Math.max(quietBy, workedAt + 300)) - Date.now();
      if (left <= 0) return;
      // (no named functions in here: they would call a helper of the build that the page does not have)
      const quiet = page.evaluate(async (maxMs) => {
        let observer: MutationObserver | undefined;
        await new Promise<void>((resolve) => {
          let timer = setTimeout(resolve, 100);
          observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(resolve, 100); });
          observer.observe(document, { childList: true, characterData: true, subtree: true });
          setTimeout(resolve, maxMs);
        });
        observer?.disconnect();
      }, left).then(() => true, () => false); // false: the page moved on to another document
      let giveUp: NodeJS.Timeout | undefined;
      const answered = await Promise.race([quiet, new Promise<boolean>((r) => { giveUp = setTimeout(() => r(true), left + 200); })]);
      clearTimeout(giveUp);
      if (answered && !busy()) return;
      if (!answered) await page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, deadline - Date.now()) }).catch(() => {});
    }
    if (this.heldOpen.size > 500) this.heldOpen.clear();
    for (const [req] of awaited()) this.heldOpen.add(requestKey(req));
  }

  // After net::ERR_* Chrome commits chrome-error://chromewebdata/ a moment after goto() rejected; that
  // commit would interrupt the agent's next navigation, so wait for it (bounded) before reporting the error
  private async settleErrorPage(page: Page, err: unknown): Promise<void> {
    const msg = String((err as any)?.message ?? err);
    if (!/net::ERR_/.test(msg) || /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/.test(msg)) return;
    await page.waitForURL((u) => u.protocol === 'chrome-error:', { timeout: 3000 }).catch(() => {});
    await page.waitForLoadState('load', { timeout: 3000 }).catch(() => {});
  }

  public async goto(url: string, timeoutMs: number = 20000): Promise<{ status: number; url: string }> {
    this.assertNavigable(url);
    this.opCount++;
    if (this.recycleAfter > 0 && this.opCount >= this.recycleAfter) {
      await this.recycle();
    }
    const page = await this.ensurePage();
    this.domains?.assertAllowed(url, { navigation: true });
    this.cooldown.assertClear(url);
    this.firewallBlock = null;
    this.documentViews.delete(page);
    let resp: Response | null;
    const started = Date.now();
    this.navigatingPages.add(page);
    try {
      resp = await this.gotoOnce(page, url, this.network.timeoutMs ?? timeoutMs);
    } catch (e) {
      // A redirect into a blocked domain aborts in the request router; report it as the firewall's refusal
      await this.settleBlockedNavigation(page, e);
      await this.settleErrorPage(page, e);
      this.throwIfFirewallBlocked();
      // Chrome turns PDFs, Office files, ZIPs... into downloads: fetch the bytes and extract them instead
      if (/Download is starting|net::ERR_ABORTED/i.test(String((e as any)?.message || e))) {
        const doc = await this.fetchDocument(page, url, this.network.timeoutMs ?? timeoutMs);
        if (doc) return doc;
      }
      throw e;
    } finally {
      this.navigatingPages.delete(page);
    }

    // Documents Chrome displays itself (text, JSON, CSV, XML, images, inline PDF viewer)
    if (resp) {
      const ct = resp.headers()['content-type'] || '';
      if (!/^\s*(text\/html|application\/xhtml\+xml)\b/i.test(ct)) {
        const body = await resp.body().catch(() => null);
        const kind = body && body.length ? detectDocumentKind({ bytes: body, contentType: ct, url: resp.url() }) : null;
        // Chrome's built-in PDF viewer hands Playwright its own HTML stub, not the file: fetch the bytes
        // with the tab's cookies instead
        if (!kind) {
          const doc = await this.fetchDocument(page, resp.url(), this.network.timeoutMs ?? timeoutMs);
          if (doc) return { status: resp.status(), url: doc.url };
        }
        if (body && kind) {
          await this.showDocument(page, resp.url(), extractDocument({ bytes: body, contentType: ct, url: resp.url() }, {}, kind), body);
          return { status: resp.status(), url: resp.url() };
        }
      }
    }

    await this.settlePage(page, started, true);
    await this.detectOn(page, resp);
    const status = resp ? resp.status() : 200;
    if (this.recorder?.active) {
      this.recorder.recordStep({ url: page.url(), title: await page.title().catch(() => ''), ...(await this.traceView(page)) });
    }
    return { status, url: page.url() };
  }

  // One navigation with extra request headers (e.g. a payment authorization) in the active tab. The
  // headers go on this request only; the agent route and Fetch interception still sign it afterwards.
  public async requestWithHeaders(url: string, headers: Record<string, string>): Promise<{ url: string; status: number; headers: Record<string, string>; body: string }> {
    this.assertNavigable(url);
    const page = await this.ensurePage();
    this.domains?.assertAllowed(url, { navigation: true });
    this.cooldown.assertClear(url);
    this.firewallBlock = null;
    this.documentViews.delete(page);
    const target = new URL(url).href;
    let used = false;
    const handler = async (route: Route) => {
      const req = route.request();
      if (used || !req.isNavigationRequest() || req.url() !== target) return route.fallback();
      used = true;
      const h = { ...(await req.allHeaders().catch(() => req.headers())), ...headers };
      signRequest(this.network.requestSigner, req.method(), req.url(), h);
      return route.fallback({ headers: h });
    };
    await page.route('**/*', handler);
    let resp: Response | null;
    try {
      resp = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: this.network.timeoutMs ?? 20000 });
    } catch (e) {
      await this.settleBlockedNavigation(page, e);
      this.throwIfFirewallBlocked();
      throw e;
    } finally {
      await page.unroute('**/*', handler).catch(() => {});
    }
    await this.detectOn(page, resp);
    if (!resp) return { url: page.url(), status: 200, headers: {}, body: '' };
    return { url: resp.url(), status: resp.status(), headers: await resp.allHeaders().catch(() => resp!.headers()), body: await resp.text().catch(() => '') };
  }

  // Bytes of a document Chrome would only download, fetched with the context's cookies
  private async fetchDocument(page: Page, url: string, timeoutMs: number): Promise<{ status: number; url: string } | null> {
    let r;
    try {
      r = await this.requestFollowingRedirects(page, url, timeoutMs);
    } catch (e) {
      // Firewall and robots refusals are answers; network failures just mean "not a document"
      if (e instanceof FirewallBlockedError || e instanceof RobotsBlockedError) throw e;
      return null;
    }
    const finalUrl = r.url();
    const ct = r.headers()['content-type'] || '';
    const body = await r.body().catch(() => null);
    const kind = body ? detectDocumentKind({ bytes: body, contentType: ct, url: finalUrl }) : null;
    if (!body || !kind) return null;
    await this.showDocument(page, finalUrl, extractDocument({ bytes: body, contentType: ct, url: finalUrl }, {}, kind), body);
    return { status: r.status(), url: finalUrl };
  }

  // Renders the extraction in the tab (screenshots, selectors) and keeps it for snapshot/markdown
  private async showDocument(page: Page, url: string, extraction: DocumentExtraction, bytes: Buffer): Promise<void> {
    this.lastChallenge = null;
    this.lastChallengeCooldownSec = 0;
    await page.setContent(extraction.html, { waitUntil: 'domcontentloaded' }).catch(() => {});
    this.documentViews.set(page, { url, shownAt: page.url(), extraction, bytes });
    if (this.recorder?.active) this.recorder.recordStep({ url, title: extraction.title });
  }

  /** The extracted document when the tab shows a PDF/DOCX/PPTX/XLSX/CSV/JSON/... response, else null */
  public getDocumentExtraction(): DocumentExtraction | null {
    return this.currentDocView()?.extraction ?? null;
  }

  // The active tab's shown document, dropped once that tab navigated away from it
  private currentDocView(): { url: string; shownAt: string; extraction: DocumentExtraction; bytes: Buffer } | null {
    const page = this.page;
    if (!page) return null;
    const d = this.documentViews.get(page);
    if (!d) return null;
    if (page.isClosed() || page.url() !== d.shownAt) {
      this.documentViews.delete(page);
      return null;
    }
    return d;
  }

  // GET with the tab's cookies, following redirects by hand so the firewall (and robots.txt when obeyed)
  // sees every hop; 20 hops is the usual protocol limit against redirect loops
  private async requestFollowingRedirects(page: Page, url: string, timeoutMs: number) {
    let current = url;
    for (let hop = 0; hop <= 20; hop++) {
      this.domains?.assertAllowed(current, { navigation: true });
      if (this.robots && RobotsStore.robotsUrlFor(current)) await this.robots.check(current);
      const signed: Record<string, string> = {};
      signRequest(this.network.requestSigner, 'GET', current, signed);
      const r = await page.context().request.get(current, { timeout: timeoutMs, maxRedirects: 0, headers: signed });
      const location = r.headers()['location'];
      if (r.status() >= 300 && r.status() < 400 && location) {
        current = new URL(location, current).href;
        await r.dispose().catch(() => {});
        continue;
      }
      return r;
    }
    throw new Error(`Too many redirects (more than 20) starting at ${url}`);
  }

  // Action map of the current page for the Flight Recorder (PII-masked when masking is on)
  private async traceView(page: Page): Promise<{ actionMapText?: string }> {
    try {
      const snap = extractSemanticSnapshot(parseHTML(await page.content()), page.url(), { maxActions: 50, compactSelectors: true });
      return { actionMapText: this.maskPII ? this.piiMasker.mask(snap.actionMapText).text : snap.actionMapText };
    } catch {
      return {};
    }
  }

  // Typed values go to disk in traces: masked like the agent sees them when PII masking is on
  private traceValue(text?: string): string | undefined {
    return this.maskPII && text ? this.piiMasker.mask(text).text : text;
  }

  // Firewall domain rules and --obey-robots for every request of a page. Uses the CDP Fetch domain rather
  // than Playwright's route(): route() is not called for redirect hops, Fetch pauses each one, so an
  // allowed site cannot redirect the browser to a blocked one.
  private async interceptRequests(page: Page): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    const domains = this.domains;
    const robots = this.robots;
    let mainFrameId: string = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
    await cdp.send('Page.enable');
    cdp.on('Page.frameNavigated', (e: any) => {
      if (!e.frame.parentId) mainFrameId = e.frame.id;
    });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    this.interceptedPages.add(page);
    cdp.on('Fetch.requestPaused', async (e: any) => {
      const url: string = e.request.url;
      const resType = e.resourceType;
      const block = (why: string) => {
        this.logs.push({ type: 'warning', text: `[Memora] blocked by ${why}: ${url}`, timestamp: Date.now() });
        return cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
      };
      try {
        // Level 3: Block Media, Audio, Video, Web Fonts
        if (this.network.blockMedia && (resType === 'Media' || resType === 'Font')) {
          return await block('media/font blocker (--block-media)');
        }
        // Level 3: Block Images
        if ((this.network.blockImages || this.network.blockMedia) && resType === 'Image') {
          return await block('image blocker (--block-images/--block-media)');
        }
        // Level 3: Strip-mode invisible (blocks stylesheets and media)
        if (this.network.stripMode === 'invisible' && (resType === 'Stylesheet' || resType === 'Image' || resType === 'Font' || resType === 'Media')) {
          return await block('strip-mode invisible');
        }

        if (domains) {
          const d = domains.check(url, { navigation: e.resourceType === 'Document' && e.frameId === mainFrameId });
          if (!d.allowed) {
            domains.report(d);
            if (d.enforced) {
              if (d.navigation) this.firewallBlock = d;
              return await block(`firewall (${d.rule})`);
            }
          }
        }
        if (robots && RobotsStore.robotsUrlFor(url)) {
          if (!(await robots.isAllowed(url))) return await block('robots.txt');
          await robots.waitTurn(url);
        }
        if (this.network.requestSigner && /^https?:/i.test(url)) {
          // continueRequest with headers replaces the list, so the original headers go back in
          const headers: Record<string, string> = { ...e.request.headers };
          signRequest(this.network.requestSigner, e.request.method, url, headers);
          return await cdp.send('Fetch.continueRequest', {
            requestId: e.requestId,
            headers: Object.entries(headers).map(([name, value]) => ({ name, value: String(value) })),
          });
        }
        await cdp.send('Fetch.continueRequest', { requestId: e.requestId });
      } catch {
        // Page closed mid-request, or the request is already gone
        await cdp.send('Fetch.continueRequest', { requestId: e.requestId }).catch(() => {});
      }
    });
  }

  // Chrome commits its error page (chrome-error://) for a refused navigation only after goto() has
  // rejected; without waiting for it, that commit interrupts the agent's next navigation
  private async settleBlockedNavigation(page: Page, err: unknown): Promise<void> {
    if (!/ERR_BLOCKED_BY_CLIENT/.test(String((err as any)?.message ?? err))) return;
    await page.waitForURL((u) => u.protocol === 'chrome-error:', { timeout: 2000 }).catch(() => {});
  }

  private throwIfFirewallBlocked(): void {
    const d = this.firewallBlock;
    if (!d) return;
    this.firewallBlock = null;
    throw new FirewallBlockedError(`Blocked by Orbis firewall: ${d.reason} (${d.url})`, d.rule, { url: d.url, capability: 'navigate' });
  }

  public async getSemanticSnapshot(options: SnapshotOptions = {}): Promise<SemanticPageSnapshot> {
    const page = await this.ensurePage();
    const view = this.getDocumentExtraction();
    const url = view ? this.currentDocView()!.url : page.url();
    const parts: SnapshotPart[] = [{ doc: parseHTML(view ? view.html : await liveHtml(page)), url }];
    const frames: FrameInfo[] = [];
    const frameById = new Map<string, Frame>();
    if (!view) {
      for (const { frame, info } of this.childFrames(page)) {
        frames.push(info);
        let html: string;
        try {
          html = await liveHtml(frame);
        } catch (e: any) {
          info.error = String(e?.message || e).split('\n')[0];
          continue;
        }
        frameById.set(info.id, frame);
        parts.push({ frame: info.id, frameUrl: info.url, frameName: info.name, doc: parseHTML(html), url: info.url });
      }
    }
    // A new document (not a same-document history change) restarts the ids
    const docScope = view ? `view:${this.currentDocView()!.shownAt}:${url}` : String(await page.evaluate(() => performance.timeOrigin).catch(() => page.url()));
    let refs = this.refRegistries.get(page);
    if (!refs) this.refRegistries.set(page, (refs = new RefRegistry()));
    const fresh = refs.begin(`${this.tabIds.get(page) ?? ''}|${docScope}`);
    const snapshot = extractFramedSnapshot(parts, url, parts[0].doc.title, options, refs);
    snapshot.documentKey = refs.documentKey;
    snapshot.frames = frames;

    // Cache actionId -> selector (and frame) for memora_act. Ids are stable within a document, so a
    // partial (focused) snapshot keeps the ids seen before resolvable.
    if (fresh || this.actionsKey !== refs.documentKey) {
      this.actionSelectorMap.clear();
      this.actionFrames.clear();
      this.actionInfo.clear();
    }
    this.actionsKey = refs.documentKey;
    // An earlier id whose selector now leads to another element belongs to an element that is gone
    const owners = new Map(snapshot.actions.map((a) => [`${a.frame ?? ''}\u0000${a.selector}`, a.actionId]));
    for (const [id, info] of this.actionInfo) {
      const owner = owners.get(`${info.frame ?? ''}\u0000${info.selector}`);
      if (!owner || owner === id) continue;
      this.actionSelectorMap.delete(id);
      this.actionFrames.delete(id);
      this.actionInfo.delete(id);
    }
    for (const act of snapshot.actions) {
      this.actionSelectorMap.set(act.actionId, act.selector);
      this.actionInfo.set(act.actionId, act);
      const f = act.frame ? frameById.get(act.frame) : undefined;
      if (f) this.actionFrames.set(act.actionId, f);
      else this.actionFrames.delete(act.actionId);
    }
    this.lastSnapshot = snapshot;

    return snapshot;
  }

  // ── Network log and mocks ─────────────────────────────────────────────────────────────────────
  private logNetwork(page: Page): void {
    const kind = (req: any): ResourceType => {
      const t = req.resourceType();
      if (t === 'document') {
        try { return req.frame().parentFrame() ? 'subdocument' : 'document'; } catch { return 'document'; }
      }
      return (['stylesheet', 'image', 'font', 'media', 'script', 'fetch', 'xhr', 'websocket'].includes(t) ? t : 'other') as ResourceType;
    };
    const running = new Map<PageRequest, number>();
    this.runningRequests.set(page, running);
    page.on('requestfinished', (req) => {
      // Only slow, not held open: wait for it the next time
      if (Date.now() - (running.get(req) ?? 0) < LONG_POLL_MS) this.heldOpen.delete(requestKey(req));
      running.delete(req);
    });
    page.on('requestfailed', (req) => { running.delete(req); });
    page.on('request', (req) => {
      if (['script', 'fetch', 'xhr'].includes(req.resourceType())) running.set(req, Date.now());
      const body = req.postData();
      const entry = this.netlog.start({ method: req.method(), url: req.url(), resourceType: kind(req), headers: req.headers(), ...(body !== null ? { body } : {}) });
      this.requestEntries.set(req, entry);
    });
    page.on('requestfinished', async (req) => {
      const entry = this.requestEntries.get(req);
      if (!entry) return;
      try {
        const resp = await req.response();
        const all = await req.allHeaders().catch(() => null);
        if (all) entry.requestHeaders = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, this.netlog.redact(v)]));
        const headers = resp ? await resp.allHeaders().catch(() => resp.headers()) : {};
        const sizes = await req.sizes().catch(() => null);
        const t = req.timing();
        const span = (a: number, b: number) => (a >= 0 && b >= 0 ? Math.max(0, b - a) : -1);
        this.netlog.finish(entry, {
          status: resp?.status() ?? 0, statusText: resp?.statusText() ?? '', headers,
          size: sizes ? sizes.responseBodySize : -1,
          mocked: this.mockedRequests.has(req),
          timing: {
            dns: span(t.domainLookupStart, t.domainLookupEnd), connect: span(t.connectStart, t.connectEnd), ssl: span(t.secureConnectionStart, t.connectEnd),
            send: 0, wait: span(t.requestStart, t.responseStart), receive: span(t.responseStart, t.responseEnd),
          },
        });
        if (t.responseEnd >= 0) entry.durationMs = Math.round(t.responseEnd);
        if (resp) {
          entry.loadBody = () => resp.body().then((b) => new Uint8Array(b));
          // Chrome drops bodies when the document goes away: keep page and API responses now, so a HAR
          // saved after navigating still has them (images, fonts, scripts are read on demand)
          if (['document', 'subdocument', 'fetch', 'xhr'].includes(entry.resourceType)) {
            resp.body().then((b) => { entry.body = new Uint8Array(b); }).catch(() => {});
          }
        }
      } catch (e: any) {
        this.netlog.fail(entry, String(e?.message || e).split('\n')[0]);
      }
    });
    page.on('requestfailed', (req) => {
      const entry = this.requestEntries.get(req);
      if (!entry) return;
      if (this.mockedRequests.has(req)) entry.mocked = true;
      this.netlog.fail(entry, req.failure()?.errorText || 'failed');
    });
  }

  private async routeMocks(route: Route): Promise<void> {
    const req = route.request();
    const rule = this.netlog.findMock(req.url(), req.method());
    if (!rule) return route.fallback();
    rule.hits++;
    this.mockedRequests.add(req);
    if (rule.abort) return route.abort(rule.abort === true ? 'failed' : String(rule.abort).toLowerCase());
    const m = NetworkMonitor.responseOf(rule);
    return route.fulfill({ status: m.status, headers: m.headers, body: m.body });
  }

  // Installs the mock route while there are mocks, removes it when there are none (routing disables the cache)
  public async syncNetworkMocks(): Promise<void> {
    await this.ensurePage();
    const want = this.netlog.hasMocks;
    if (this.mode === 'cdp') {
      // Attached to the user's Chrome: only our own tabs are routed
      for (const p of this.openTabs()) {
        if (want && !this.mockRoutePages.has(p)) { await p.route('**/*', this.mockHandler); this.mockRoutePages.add(p); }
        if (!want && this.mockRoutePages.has(p)) { await p.unroute('**/*', this.mockHandler).catch(() => {}); this.mockRoutePages.delete(p); }
      }
      return;
    }
    const ctx = this.context!;
    if (want && this.mockRouteOn !== ctx) {
      await ctx.route('**/*', this.mockHandler);
      this.mockRouteOn = ctx;
    } else if (!want && this.mockRouteOn === ctx) {
      await ctx.unroute('**/*', this.mockHandler).catch(() => {});
      this.mockRouteOn = null;
    }
  }

  public getNetworkMonitor(): NetworkMonitor {
    return this.netlog;
  }

  // What the last snapshots know about an @id (for action recording)
  public getActionInfo(target: string): InteractiveElement | null {
    if (!target.startsWith('@') || !this.actionSelectorMap.has(target)) return null;
    return this.actionInfo.get(target) ?? null;
  }

  // Iframes of a tab, depth first, with stable ids ("f1", "f2"... per tab)
  private childFrames(page: Page): Array<{ frame: Frame; info: FrameInfo }> {
    let ids = this.frameIds.get(page);
    if (!ids) this.frameIds.set(page, (ids = { map: new WeakMap(), next: 1 }));
    const idOf = (f: Frame): string => {
      let id = ids!.map.get(f);
      if (!id) ids!.map.set(f, (id = `f${ids!.next++}`));
      return id;
    };
    const main = page.mainFrame();
    const origin = (u: string) => { try { return new URL(u).origin; } catch { return u; } };
    const out: Array<{ frame: Frame; info: FrameInfo }> = [];
    const visit = (parent: Frame) => {
      for (const f of parent.childFrames()) {
        if (f.isDetached()) continue;
        const p = f.parentFrame();
        out.push({
          frame: f,
          info: { id: idOf(f), url: f.url(), name: f.name(), parent: !p || p === main ? null : idOf(p), crossOrigin: origin(f.url()) !== origin(main.url()) },
        });
        visit(f);
      }
    };
    visit(main);
    return out;
  }

  public async listFrames(): Promise<FrameInfo[]> {
    const page = await this.ensurePage();
    return this.childFrames(page).map((x) => x.info);
  }

  // Where a target lives: the frame of an @id from the last snapshot; for a CSS selector the top
  // document when it matches there, else the first iframe that has a match
  private async scopeFor(page: Page, target: string): Promise<Page | Frame> {
    if (target.startsWith('@')) {
      const f = this.actionFrames.get(target);
      // An id from an iframe that is gone must not run its frame-relative selector in the top document
      if (f && f.isDetached()) throw new Error(`${target} was in a frame that has changed or closed: take a new snapshot`);
      return f ?? page;
    }
    if (!target) return page;
    const inMain = await page.locator(target).count().catch(() => -1);
    if (inMain !== 0) return page;
    for (const { frame } of this.childFrames(page)) {
      if ((await frame.locator(target).count().catch(() => 0)) > 0) return frame;
    }
    return page;
  }

  public async getMarkdown(options: MarkdownOptions = {}): Promise<string> {
    const page = await this.ensurePage();
    const view = this.getDocumentExtraction();
    if (view && !options.focusSelector && !options.excludeSelectors?.length) return view.markdown;
    const html = await page.content();
    const doc = parseHTML(html);
    return convertToMarkdown(doc, options);
  }

  public async diff(previous?: SemanticPageSnapshot, options?: SnapshotOptions): Promise<PageDiff> {
    const prev = previous || this.lastSnapshot;
    const current = await this.getSemanticSnapshot(options);
    return computePageDiff(prev, current);
  }

  public async fillForm(options: FormFillOptions): Promise<FormFillResult> {
    if (options.steps && options.steps.length > 0) {
      const allFilled: string[] = [];
      const allSkipped: string[] = [];
      let anySubmitted = false;
      let lastUrl = '';
      let lastTitle = '';

      for (const step of options.steps) {
        const stepRes = await this.fillForm(step);
        allFilled.push(...stepRes.filled);
        allSkipped.push(...stepRes.skipped);
        if (stepRes.submitted) anySubmitted = true;
        lastUrl = stepRes.url;
        lastTitle = stepRes.title;
        await new Promise(r => setTimeout(r, 50));
      }

      return {
        success: true,
        filled: allFilled,
        skipped: allSkipped,
        fieldsFilled: allFilled.length,
        submitted: anySubmitted,
        url: lastUrl,
        title: lastTitle
      };
    }

    const page = await this.ensurePage();
    const started = Date.now();
    const filled: string[] = [];
    const skipped: string[] = [];

    for (const [target, val] of Object.entries(options.fields || {})) {
      let selector = target;
      if (target.startsWith('@')) {
        const mapped = this.actionSelectorMap.get(target);
        if (!mapped) {
          skipped.push(target);
          continue;
        }
        selector = mapped;
      }

      const scope = await this.scopeFor(page, target);
      const el = await scope.$(selector).catch(() => null);
      if (!el) {
        skipped.push(target);
        continue;
      }

      const tag = await scope.$eval(selector, e => e.tagName.toLowerCase()).catch(() => null);
      const inputType = await scope.$eval(selector, e => (e.getAttribute('type') || '').toLowerCase()).catch(() => '');

      if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
        const shouldCheck = val === 'true' || val === '1' || val === 'yes' || val === 'checked';
        await this.setChecked(scope.locator(selector).first(), shouldCheck);
      } else if (tag === 'select') {
        await scope.selectOption(selector, val);
      } else {
        await scope.fill(selector, val);
        await scope.dispatchEvent(selector, 'input');
        await scope.dispatchEvent(selector, 'change');
      }
      filled.push(target);
    }

    let submitted = false;
    const submitTarget = options.submitActionId ?? options.submit;
    if (submitTarget !== undefined && submitTarget !== false) {
      if (typeof submitTarget === 'string') {
        let submitSelector = submitTarget;
        if (submitTarget.startsWith('@')) {
          submitSelector = this.actionSelectorMap.get(submitTarget) || submitTarget;
        }
        const submitScope = await this.scopeFor(page, submitTarget);
        const submitEl = await submitScope.$(submitSelector).catch(() => null);
        if (submitEl) {
          await submitScope.click(submitSelector);
          submitted = true;
          await page.waitForTimeout(200);
        }
      } else if (submitTarget === true && filled.length > 0) {
        const formSubmitBtn = await page.$('button[type="submit"], input[type="submit"]').catch(() => null);
        if (formSubmitBtn) {
          await formSubmitBtn.click();
          submitted = true;
          await page.waitForTimeout(200);
        }
      }
    }

    await this.settlePage(page, started);
    // A field's change handler may post the form; give it the same window act() gives
    if (this.submitGuard) {
      await page.waitForTimeout(300);
      await this.settleSubmitChecks();
    }
    return {
      success: true,
      filled,
      skipped,
      fieldsFilled: filled.length,
      submitted,
      url: page.url(),
      title: await page.title()
    };
  }

  public async dumpSession(): Promise<SessionData> {
    const page = await this.ensurePage();
    const context = page.context();
    const cList = await context.cookies();
    const cookies: Record<string, string> = {};
    for (const c of cList) cookies[c.name] = c.value;

    const storageDump = await page.evaluate(() => {
      const loc: Record<string, string> = {};
      const sess: Record<string, string> = {};
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (k) loc[k] = window.localStorage.getItem(k) || '';
      }
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const k = window.sessionStorage.key(i);
        if (k) sess[k] = window.sessionStorage.getItem(k) || '';
      }
      return { loc, sess };
    });

    return {
      version: 1,
      createdAt: new Date().toISOString(),
      url: page.url(),
      cookies,
      localStorage: storageDump.loc,
      sessionStorage: storageDump.sess,
    };
  }

  public async restoreSession(session: SessionData): Promise<void> {
    validateSessionData(session);
    const page = await this.ensurePage();
    const context = page.context();

    if (Object.keys(session.cookies).length > 0) {
      const u = new URL(page.url() !== 'about:blank' ? page.url() : session.url);
      const cookieList = Object.entries(session.cookies).map(([name, value]) => ({
        name,
        value,
        domain: u.hostname,
        path: '/'
      }));
      await context.addCookies(cookieList);
    }

    await page.evaluate(({ loc, sess }) => {
      for (const [k, v] of Object.entries(loc)) {
        window.localStorage.setItem(k, v as string);
      }
      for (const [k, v] of Object.entries(sess)) {
        window.sessionStorage.setItem(k, v as string);
      }
    }, { loc: session.localStorage, sess: session.sessionStorage });
  }

  // Full-fidelity cookie import (domain, path, flags, expiry) from a Memora cookie jar
  public async addCookies(list: StoredCookie[]): Promise<void> {
    const page = await this.ensurePage();
    const cookies = list.filter(c => c.domain).map(c => ({
      name: c.name,
      value: c.value,
      domain: c.hostOnly ? c.domain : `.${c.domain.replace(/^\./, '')}`,
      path: c.path || '/',
      secure: c.secure,
      httpOnly: c.httpOnly,
      // Chrome refuses None without Secure
      ...(c.sameSite && (c.sameSite !== 'none' || c.secure) ? { sameSite: ({ strict: 'Strict', lax: 'Lax', none: 'None' } as const)[c.sameSite] } : {}),
      ...(c.expires ? { expires: Math.floor(c.expires / 1000) } : {}),
    }));
    if (cookies.length) await page.context().addCookies(cookies);
  }

  // Cookie handover when the server switches engines (engine fallback)
  public async exportCookieJar(): Promise<StoredCookie[]> {
    const page = await this.ensurePage();
    return (await page.context().cookies()).map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain.replace(/^\./, ''),
      hostOnly: !c.domain.startsWith('.'),
      path: c.path || '/',
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: parseSameSite(c.sameSite),
      ...(c.expires > 0 ? { expires: Math.round(c.expires * 1000) } : {}),
    }));
  }

  public async importCookieJar(list: StoredCookie[]): Promise<void> {
    await this.addCookies(list);
  }

  public async saveSession(filePath: string): Promise<void> {
    const data = await this.dumpSession();
    saveSessionToFile(filePath, data);
  }

  public async loadSession(filePath: string): Promise<void> {
    const data = loadSessionFromFile(filePath);
    await this.restoreSession(data);
  }

  public async getStructuredData(): Promise<StructuredPageData> {
    const page = await this.ensurePage();
    const html = await page.content();
    const doc = parseHTML(html);
    return extractStructuredData(doc, page.url());
  }

  public async extractSchema(schema?: DynamicExtractionSchema): Promise<UniversalExtractedData> {
    const page = await this.ensurePage();
    const html = await page.content();
    const doc = parseHTML(html);
    return extractWithSchema(doc, page.url(), schema);
  }

  // Tag, type attribute and form membership of an action target (firewall: is this click a form submit?)
  public async describeTarget(target: string): Promise<{ tag: string; type: string | null; inForm: boolean } | null> {
    const page = await this.ensurePage();
    const selector = target.startsWith('@') ? this.actionSelectorMap.get(target) : target;
    if (!selector) return null;
    try {
      return await (await this.scopeFor(page, target)).$eval(selector, (el: any) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type'),
        inForm: !!(el.form || el.closest('form')),
      }));
    } catch {
      return null;
    }
  }

  public async act(target: string, type: ActionType, text?: string, opts: ActOptions = {}): Promise<ActResult> {
    const page = await this.ensurePage();

    if (this.maskPII && text) {
      text = this.piiMasker.unmask(text);
    }

    if (target.startsWith('@v')) {
      const visualTarget = this.visionTargetMap.get(target);
      if (visualTarget) {
        const started = Date.now();
        await this.actAtPoint(page, target, visualTarget.center, type, text, opts);
        await page.waitForTimeout(600);
        await this.settlePage(page, started);
        return {
          success: true,
          url: page.url(),
          title: await page.title()
        };
      }
    }

    // Empty target: keyboard and scrolling act on the page itself
    const selector = target ? this.resolveSelector(target) : '';

    // Traces are files people share: never write what was typed into a password field
    let traced = this.traceValue(text);
    if (this.recorder?.active && (type === 'type' || type === 'fill') && text && selector) {
      const fieldType = await (await this.scopeFor(page, target)).$eval(selector, (e: any) => String(e.type || '')).catch(() => '');
      if (fieldType.toLowerCase() === 'password') traced = '••••••••';
    }
    return this.runAct(page, target, selector, type, text, opts, traced, false);
  }

  // A stored secret: no PII masking or unmasking (a placeholder must never stand for it), masked in the
  // trace, kept out of failure snapshots, and redacted from the network log should the page post it
  // `origin`: where the vault allows this secret. Checked against the document that holds the field,
  // read now (an iframe from another site, or a page that navigated since the last snapshot, is refused).
  public async fillSecret(target: string, value: string, origin?: string): Promise<ActResult> {
    const page = await this.ensurePage();
    if (origin) {
      const scope = await this.scopeFor(page, target);
      let actual = '';
      try { actual = new URL(scope.url()).origin; } catch { /* about:blank, data: */ }
      if (actual !== origin) throw new Error(`Refusing to fill a stored secret: the field is in a document from ${actual || 'an unknown origin'}, and the secret is bound to ${origin}`);
    }
    this.netlog.secrets.add(value);
    const selector = target ? this.resolveSelector(target) : '';
    return this.runAct(page, target, selector, 'fill', value, {}, '••••', true);
  }

  private async runAct(page: Page, target: string, selector: string, type: ActionType, text: string | undefined, opts: ActOptions, traced: string | undefined, secret: boolean): Promise<ActResult> {
    this.submitBlock = null;
    const started = Date.now();
    try {
      await this.performAct(page, target, selector, type, text, opts, secret);
    } catch (err: any) {
      if (this.recorder && this.recorder.active) {
        this.recorder.recordFailure({
          url: page.url(),
          title: await page.title().catch(() => ''),
          action: { type, target, value: traced },
          error: String(err?.message || err),
          domSnapshot: secret ? undefined : await this.captureDomSnapshot().catch(() => undefined),
          ...(await this.traceView(page)),
        });
      }
      throw err;
    }

    // Give time for any navigation or state transition
    await page.waitForTimeout(600);
    await this.settlePage(page, started);
    // A change/input handler that submitted the form during this action, stopped by the firewall
    await this.settleSubmitChecks();

    if (this.recorder && this.recorder.active) {
      this.recorder.recordStep({
        url: page.url(),
        title: await page.title().catch(() => ''),
        action: { type, target, value: traced, success: true },
        ...(await this.traceView(page)),
      });
    }

    return {
      success: true,
      url: page.url(),
      title: await page.title()
    };
  }

  // @id -> snapshot selector; anything else is a Playwright selector
  private resolveSelector(target: string): string {
    if (target.startsWith('@')) {
      const mapped = this.actionSelectorMap.get(target);
      if (!mapped) {
        throw new Error(`Action ID "${target}" not found in current snapshot. Run memora_inspect to view active action IDs.`);
      }
      return mapped;
    }
    return target;
  }

  // Self-contained HTML+CSS copy of the current page (CSSOM, so JS-injected rules are included)
  public async captureDomSnapshot(): Promise<FlightDomSnapshot> {
    const page = await this.ensurePage();
    const html = await page.content();
    const stylesheets: SnapshotStylesheet[] = await page.evaluate(() => {
      const out: Array<{ href: string | null; css: string }> = [];
      for (const sheet of Array.from(document.styleSheets)) {
        const owner = sheet.ownerNode as Element | null;
        // <style> elements are already in the HTML; only linked sheets and constructed CSSOM need inlining
        if (owner && owner.tagName === 'STYLE') continue;
        try {
          out.push({ href: sheet.href, css: Array.from(sheet.cssRules).map(r => r.cssText).join(String.fromCharCode(10)) });
        } catch { /* cross-origin sheet: keep the <link>, <base href> lets it load in the replay */ }
      }
      return out;
    }).catch(() => []);
    return buildDomSnapshot({ html, url: page.url(), stylesheets });
  }

  private async performAct(page: Page, target: string, selector: string, type: ActionType, text: string | undefined, opts: ActOptions, secret = false): Promise<void> {
    if (!selector) return this.pageAction(page, type, text, opts);
    const scope = await this.scopeFor(page, target);
    try {
      await this.runAction(page, scope.locator(selector).first(), type, text, opts, 2500);
    } catch (err: any) {
      // No guessing for a stored secret (a loose match could be another field), and no healing inside a
      // frame (the healer reads the top document, so its selector would not belong to the frame)
      if (secret || scope !== page) throw err;
      const html = await page.content();
      const doc = parseHTML(html);
      const healed = this.healingLocator.heal(target, doc, this.lastSnapshot);
      if (healed) {
        process.stderr.write(`[Self-Healing] Target "${target}" failed -> Healed with "${healed.healedSelector}" (Strategy: ${healed.strategy}, Confidence: ${healed.confidence})\n`);
        await this.runAction(page, scope.locator(healed.healedSelector).first(), type, text, opts);
      } else {
        throw err;
      }
    }
  }

  // Playwright's check() reads the box again after the click. When the click submits the form or opens another
  // page, the box is gone by then and check() times out although the action worked.
  private async setChecked(el: Locator, want: boolean, t: { timeout?: number } = {}): Promise<void> {
    if (await el.isChecked(t) === want) return;
    await el.click(t);
    let now: boolean;
    try {
      now = await el.isChecked({ timeout: 500 });
    } catch {
      return; // the page or the element was replaced
    }
    if (now !== want) throw new Error(`Clicking the element did not ${want ? 'check' : 'uncheck'} it`);
  }

  // One action on one element. Vision targets pass an ElementHandle, which has the same methods (except dragTo).
  private async runAction(page: Page, el: Locator, type: ActionType, text: string | undefined, opts: ActOptions, timeout?: number): Promise<void> {
    const t = timeout === undefined ? {} : { timeout };
    switch (type) {
      case 'click':
        await el.click({ ...t, button: opts.button, modifiers: opts.modifiers, clickCount: opts.clickCount });
        return;
      case 'dblclick':
        await el.dblclick({ ...t, button: opts.button, modifiers: opts.modifiers });
        return;
      case 'rightclick':
        await el.click({ ...t, button: 'right', modifiers: opts.modifiers });
        return;
      case 'type':
        await el.fill(text || '', t);
        await el.dispatchEvent('input');
        await el.dispatchEvent('change');
        return;
      case 'fill':
        await el.fill(text ?? '', t);
        return;
      case 'press':
        await el.press(this.keyOf(text, opts), t);
        return;
      case 'hover':
        await el.hover({ ...t, modifiers: opts.modifiers });
        return;
      case 'focus':
        await el.focus(t);
        return;
      case 'select': {
        const value = opts.value ?? text;
        if (value === undefined) throw new Error('select needs opts.value (or text): option value(s) or label(s)');
        // Playwright matches each string against option values and labels
        await el.selectOption(value, t);
        return;
      }
      case 'check':
        await this.setChecked(el, true, t);
        return;
      case 'uncheck':
        await this.setChecked(el, false, t);
        return;
      case 'scroll':
        if (!opts.direction) {
          await el.scrollIntoViewIfNeeded(t);
        } else {
          await el.evaluate((node: Element, a: { direction: string; amount?: number }) => {
            const vertical = a.direction === 'up' || a.direction === 'down';
            const amount = a.amount ?? (vertical ? node.clientHeight : node.clientWidth);
            const sign = a.direction === 'up' || a.direction === 'left' ? -1 : 1;
            node.scrollBy(vertical ? { top: sign * amount } : { left: sign * amount });
          }, { direction: opts.direction, amount: opts.amount });
        }
        return;
      case 'upload': {
        const files = opts.files ?? (text ? [text] : []);
        if (!files.length) throw new Error('upload needs opts.files');
        await el.setInputFiles(files.map((f) => path.resolve(f)), t);
        return;
      }
      case 'drag': {
        if (!opts.toTarget) throw new Error('drag needs opts.toTarget');
        if (typeof (el as any).dragTo === 'function' && !opts.toTarget.startsWith('@v')) {
          await el.dragTo((await this.scopeFor(page, opts.toTarget)).locator(this.resolveSelector(opts.toTarget)).first(), t);
        } else {
          const box = await el.boundingBox();
          if (!box) throw new Error('drag source is not visible');
          await this.mouseDrag(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, await this.pointOf(page, opts.toTarget));
        }
        return;
      }
      default:
        throw new Error(`Unknown action type "${type}"`);
    }
  }

  private keyOf(text: string | undefined, opts: ActOptions): string {
    const key = opts.key ?? text;
    if (!key) throw new Error('press needs opts.key (or text), e.g. "Enter" or "Control+A"');
    return key;
  }

  // Actions without a target: keyboard input and page scrolling
  private async pageAction(page: Page, type: ActionType, text: string | undefined, opts: ActOptions): Promise<void> {
    if (type === 'press') return page.keyboard.press(this.keyOf(text, opts));
    if (type === 'type') return page.keyboard.type(text || '');
    if (type === 'scroll') {
      // The wheel scrolls whatever is under the pointer: aim it at the middle of the viewport, where the
      // main content is, not wherever the last click left it
      const vp = page.viewportSize() ?? await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      await page.mouse.move(vp.width / 2, vp.height / 2);
      return this.wheel(page, opts);
    }
    throw new Error(`Action "${type}" needs a target`);
  }

  private async wheel(page: Page, opts: ActOptions): Promise<void> {
    const direction = opts.direction ?? 'down';
    const vertical = direction === 'up' || direction === 'down';
    const vp = page.viewportSize() ?? await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    const amount = opts.amount ?? (vertical ? vp.height : vp.width);
    const sign = direction === 'up' || direction === 'left' ? -1 : 1;
    await page.mouse.wheel(vertical ? 0 : sign * amount, vertical ? sign * amount : 0);
  }

  // Vision targets are screen points: pointer actions happen there (canvas-safe), the rest go to the element under it
  private async actAtPoint(page: Page, target: string, at: { x: number; y: number }, type: ActionType, text: string | undefined, opts: ActOptions): Promise<void> {
    const mouse = page.mouse;
    switch (type) {
      case 'click':
      case 'rightclick':
      case 'dblclick': {
        const button = type === 'rightclick' ? 'right' : opts.button;
        const mods = opts.modifiers ?? [];
        for (const m of mods) await page.keyboard.down(m);
        try {
          if (type === 'dblclick') await mouse.dblclick(at.x, at.y, { button });
          else await mouse.click(at.x, at.y, { button, clickCount: opts.clickCount });
        } finally {
          for (const m of mods.reverse()) await page.keyboard.up(m);
        }
        return;
      }
      case 'type':
        await mouse.click(at.x, at.y);
        if (text) await page.keyboard.type(text);
        return;
      case 'hover':
        await mouse.move(at.x, at.y);
        return;
      case 'scroll':
        // A vision target is on screen already; with a direction, wheel over it
        if (opts.direction) {
          await mouse.move(at.x, at.y);
          await this.wheel(page, opts);
        }
        return;
      case 'drag':
        if (!opts.toTarget) throw new Error('drag needs opts.toTarget');
        await this.mouseDrag(page, at, await this.pointOf(page, opts.toTarget));
        return;
      default: {
        const handle = (await page.evaluateHandle((p) => document.elementFromPoint(p.x, p.y), at)).asElement();
        if (!handle) throw new Error(`No element at ${target} (${at.x}, ${at.y})`);
        await this.runAction(page, handle as unknown as Locator, type, text, opts);
      }
    }
  }

  private async pointOf(page: Page, target: string): Promise<{ x: number; y: number }> {
    const vt = target.startsWith('@v') ? this.visionTargetMap.get(target) : undefined;
    if (vt) return vt.center;
    const box = await (await this.scopeFor(page, target)).locator(this.resolveSelector(target)).first().boundingBox();
    if (!box) throw new Error(`Target "${target}" is not visible`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }

  private async mouseDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.up();
  }

  public async inspect(): Promise<SemanticPageSnapshot> {
    return this.getSemanticSnapshot();
  }

  public async extract(selector: string, attribute?: string, limit: number = 50): Promise<any[]> {
    const page = await this.ensurePage();
    const elements = await page.$$(selector);
    const sliced = elements.slice(0, limit);
    const results: any[] = [];

    for (const el of sliced) {
      if (attribute === 'text' || attribute === 'textContent') {
        const txt = await el.innerText();
        results.push(txt.trim());
      } else if (attribute === 'html' || attribute === 'innerHTML') {
        const h = await el.innerHTML();
        results.push(h);
      } else if (attribute) {
        const attrVal = await el.getAttribute(attribute);
        results.push(attrVal);
      } else {
        const tag = await el.evaluate(e => e.tagName.toLowerCase());
        const text = (await el.innerText()).trim();
        results.push({ tag, text });
      }
    }

    return results;
  }

  public async storage(storageType: 'local' | 'session', action: string, key?: string, value?: string): Promise<string> {
    const page = await this.ensurePage();
    return await page.evaluate(({ type, act, k, v }) => {
      const store = type === 'session' ? window.sessionStorage : window.localStorage;
      switch (act) {
        case 'get':
          return store.getItem(k || '') ?? `Key "${k}" not found`;
        case 'set':
          if (!k || v === undefined) throw new Error('Key and value required');
          store.setItem(k, v);
          return `Set ${type}Storage["${k}"] = "${v}"`;
        case 'remove':
          if (!k) throw new Error('Key required');
          store.removeItem(k);
          return `Removed "${k}" from ${type}Storage`;
        case 'clear':
          store.clear();
          return `Cleared ${type}Storage`;
        case 'list': {
          const out: Record<string, string> = {};
          for (let i = 0; i < store.length; i++) {
            const itemKey = store.key(i);
            if (itemKey) out[itemKey] = store.getItem(itemKey) || '';
          }
          return JSON.stringify(out, null, 2);
        }
        default:
          throw new Error(`Unknown action: ${act}`);
      }
    }, { type: storageType, act: action, k: key, v: value });
  }

  public async cookies(action: string, name?: string, value?: string): Promise<string> {
    const page = await this.ensurePage();
    const context = page.context();

    switch (action) {
      case 'list': {
        const cList = await context.cookies();
        const dump: Record<string, string> = {};
        for (const c of cList) dump[c.name] = c.value;
        return JSON.stringify(dump, null, 2);
      }
      case 'set': {
        if (!name || value === undefined) throw new Error('Cookie name and value required');
        const u = new URL(page.url());
        await context.addCookies([{
          name,
          value,
          domain: u.hostname,
          path: '/'
        }]);
        return `Cookie "${name}" set`;
      }
      case 'clear': {
        await context.clearCookies();
        return 'All cookies cleared';
      }
      default:
        throw new Error(`Cookie action "${action}" not supported`);
    }
  }

  public getLogs(clear: boolean = false): Array<{ type: string; text: string; timestamp: number }> {
    const copy = [...this.logs];
    if (clear) {
      this.logs.length = 0;
    }
    return copy;
  }

  public async reload(): Promise<{ status: number; url: string }> {
    const page = await this.ensurePage();
    // A shown document is re-fetched and re-extracted, not reloaded (its tab holds injected HTML)
    const shown = this.currentDocView()?.url ?? null;
    if (shown) return this.goto(shown);
    this.cooldown.assertClear(page.url());
    this.firewallBlock = null;
    let resp: Response | null;
    const started = Date.now();
    try {
      resp = await page.reload({ waitUntil: 'load' });
    } catch (e) {
      await this.settleBlockedNavigation(page, e);
      this.throwIfFirewallBlocked();
      throw e;
    }
    await page.waitForTimeout(500);
    await this.settlePage(page, started, true);
    await this.detectOn(page, resp);
    return { status: resp ? resp.status() : 200, url: page.url() };
  }

  public async html(selector?: string): Promise<string> {
    const page = await this.ensurePage();
    if (selector) {
      const el = await page.$(selector);
      if (!el) return `Element "${selector}" not found.`;
      return await el.evaluate(e => e.outerHTML);
    }
    return await page.content();
  }

  public async evaluate(code: string): Promise<any> {
    const page = await this.ensurePage();
    try {
      return await page.evaluate(code);
    } catch {
      return await page.evaluate((script) => {
        try {
          return window.eval(script);
        } catch (e: any) {
          return { error: e.message || String(e) };
        }
      }, code);
    }
  }

  public async fork(): Promise<string> {
    const page = await this.ensurePage();
    const newPage = await this.openPage();
    await newPage.goto(page.url(), { waitUntil: 'load' });
    this.page = newPage;
    return `Forked tab created! Switched active context to new tab at ${page.url()}`;
  }

  public async waitForSelector(
    selector: string,
    options: { timeoutMs?: number; state?: 'attached' | 'visible' } = {}
  ): Promise<void> {
    const page = await this.ensurePage();
    let actualSelector = selector;
    if (selector.startsWith('@')) {
      const mapped = this.actionSelectorMap.get(selector);
      if (mapped) actualSelector = mapped;
    }
    await page.waitForSelector(actualSelector, {
      state: options.state || 'visible',
      timeout: options.timeoutMs || 5000
    });
  }

  public async waitForFunction(
    fn: string | (() => boolean),
    options: { timeoutMs?: number; pollIntervalMs?: number } = {}
  ): Promise<boolean> {
    const page = await this.ensurePage();
    await page.waitForFunction(fn as any, null, {
      timeout: options.timeoutMs || 5000,
      polling: options.pollIntervalMs || 50
    });
    return true;
  }

  public async settleOnDOMMutation(options: { quietPeriodMs?: number; timeoutMs?: number } = {}): Promise<boolean> {
    const page = await this.ensurePage();
    try {
      await page.waitForLoadState('networkidle', { timeout: options.timeoutMs || 2500 });
      return true;
    } catch {
      return false;
    }
  }

  public async collectGarbage(): Promise<void> {
    if (this.page) {
      try {
        const cdp = await this.page.context().newCDPSession(this.page);
        await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
        await cdp.detach().catch(() => {});
      } catch {}
    }
    if (typeof (global as any).gc === 'function') {
      try { (global as any).gc(); } catch {}
    }
  }

  public async recycle(): Promise<void> {
    // An attached Chrome is the user's: its context is never closed
    if (this.mode === 'cdp') {
      this.opCount = 0;
      await this.collectGarbage();
      return;
    }
    if (this.context) {
      try {
        if (this.context) {
          await this.context.close().catch(() => {});
          this.context = null;
          this.page = null;
        }
        this.opCount = 0;
        await this.collectGarbage();
        await this.ensurePage();
      } catch {
        await this.close();
        await this.ensurePage();
      }
    }
  }

  // ── History ──────────────────────────────────────────────────────────────
  public async goBack(): Promise<{ url: string; moved: boolean }> {
    return this.history(-1);
  }

  public async goForward(): Promise<{ url: string; moved: boolean }> {
    return this.history(1);
  }

  // page.goBack() returns null both for "no entry" and for same-document entries; the history list tells them apart
  private async history(delta: -1 | 1): Promise<{ url: string; moved: boolean }> {
    const page = await this.ensurePage();
    const cdp = await this.cdpFor(page);
    const h: any = await cdp.send('Page.getNavigationHistory');
    const idx = h.currentIndex + delta;
    if (idx < 0 || idx >= h.entries.length) return { url: page.url(), moved: false };
    this.documentViews.delete(page);
    this.firewallBlock = null;
    let resp: Response | null;
    const opts = { waitUntil: 'domcontentloaded' as const, timeout: this.network.timeoutMs ?? 20000 };
    const started = Date.now();
    try {
      resp = delta < 0 ? await page.goBack(opts) : await page.goForward(opts);
    } catch (e) {
      await this.settleBlockedNavigation(page, e);
      this.throwIfFirewallBlocked();
      throw e;
    }
    await this.settlePage(page, started, true);
    if (resp) await this.detectOn(page, resp);
    return { url: page.url(), moved: true };
  }

  // ── Tabs ─────────────────────────────────────────────────────────────────
  private async tabInfo(p: Page): Promise<TabInfo> {
    return { id: this.tabIds.get(p) ?? '', url: p.url(), title: await p.title().catch(() => ''), active: p === this.page };
  }

  private openTabs(): Page[] {
    const pages = this.context?.pages().filter((p) => !p.isClosed() && this.isOurs(p)) ?? [];
    for (const p of pages) this.attachPage(p);
    return pages;
  }

  private tabById(id: string): Page {
    const p = this.openTabs().find((x) => this.tabIds.get(x) === id);
    if (!p) throw new Error(`No tab "${id}". Open tabs: ${this.openTabs().map((x) => this.tabIds.get(x)).join(', ')}`);
    return p;
  }

  public async listTabs(): Promise<TabInfo[]> {
    await this.ensurePage();
    return Promise.all(this.openTabs().map((p) => this.tabInfo(p)));
  }

  public async newTab(url?: string): Promise<TabInfo> {
    if (url) this.assertNavigable(url);
    await this.ensurePage();
    const p = await this.openPage();
    this.page = p;
    this.forgetTargets();
    await p.bringToFront().catch(() => {});
    if (url) await this.goto(url);
    return this.tabInfo(p);
  }

  public async switchTab(id: string): Promise<TabInfo> {
    await this.ensurePage();
    const p = this.tabById(id);
    if (p !== this.page) this.forgetTargets();
    this.page = p;
    await p.bringToFront().catch(() => {});
    await this.pageReady.get(p);
    return this.tabInfo(p);
  }

  public async closeTab(id?: string): Promise<TabInfo[]> {
    const active = await this.ensurePage();
    const p = id ? this.tabById(id) : active;
    if (this.openTabs().length <= 1) await this.openPage();
    await p.close();
    if (!this.page || this.page.isClosed() || this.page === p) {
      const rest = this.openTabs();
      this.page = rest[rest.length - 1];
    }
    if (this.page !== active) this.forgetTargets();
    await this.page!.bringToFront().catch(() => {});
    return this.listTabs();
  }

  // @ids and @v ids describe one tab's snapshot: they must not resolve to elements of another tab
  private forgetTargets(): void {
    this.actionSelectorMap.clear();
    this.actionFrames.clear();
    this.actionsKey = '';
    this.visionTargetMap.clear();
    this.lastSnapshot = null;
  }

  // ── Waits ────────────────────────────────────────────────────────────────
  public async wait(spec: WaitSpec): Promise<WaitResult> {
    const page = await this.ensurePage();
    const timeout = spec.timeoutMs ?? 30000;
    const started = Date.now();
    const done = (ok: boolean, detail: string): WaitResult => ({ ok, elapsedMs: Date.now() - started, detail });
    const value = spec.value ?? '';
    try {
      switch (spec.kind) {
        case 'selector': {
          const state = spec.state ?? 'visible';
          await (value.startsWith('@') ? await this.scopeFor(page, value) : page).waitForSelector(this.resolveSelector(value), { state, timeout });
          return done(true, `${value} is ${state}`);
        }
        case 'text':
          await page.waitForFunction((t: string) => (document.body?.innerText ?? '').includes(t), value, { timeout });
          return done(true, `text ${JSON.stringify(value)} is on the page`);
        case 'url': {
          const match = urlMatcher(value);
          await page.waitForURL((u) => match(u.href), { timeout, waitUntil: 'commit' });
          return done(true, `url is ${page.url()}`);
        }
        case 'load': {
          const state = (value || 'load') as 'load' | 'domcontentloaded' | 'networkidle';
          if (!['load', 'domcontentloaded', 'networkidle'].includes(state)) return done(false, `unknown load state "${value}" (load, domcontentloaded, networkidle)`);
          await page.waitForLoadState(state, { timeout });
          return done(true, `load state ${state} reached`);
        }
        case 'function':
          await page.waitForFunction(value, undefined, { timeout });
          return done(true, `${value} is truthy`);
        case 'time': {
          const ms = spec.value !== undefined && spec.value !== '' ? Number(spec.value) : timeout;
          if (!Number.isFinite(ms) || ms < 0) return done(false, `invalid time "${spec.value}"`);
          await page.waitForTimeout(ms);
          return done(true, `waited ${ms}ms`);
        }
        default:
          return done(false, `unknown wait kind "${(spec as any).kind}"`);
      }
    } catch (e: any) {
      return done(false, String(e?.message || e).split('\n')[0]);
    }
  }

  // ── Dialogs ──────────────────────────────────────────────────────────────
  public setDialogPolicy(policy: DialogPolicy): void {
    this.dialogPolicy = { ...policy };
  }

  public getDialogs(clear: boolean = false): DialogRecord[] {
    const copy = [...this.dialogs];
    if (clear) this.dialogs.length = 0;
    return copy;
  }

  // ── Emulation ────────────────────────────────────────────────────────────
  public getEmulation(): EmulationState {
    const e = this.emu;
    const b = this.baseline;
    const intl = Intl.DateTimeFormat().resolvedOptions();
    return {
      viewport: { ...(e.viewport ?? b.viewport) },
      deviceScaleFactor: e.deviceScaleFactor ?? b.deviceScaleFactor,
      isMobile: e.isMobile ?? false,
      hasTouch: e.hasTouch ?? false,
      userAgent: e.userAgent ?? (b.userAgent || this.network.userAgent || (this.headless ? HEADLESS_UA : '')),
      locale: e.locale ?? (b.locale || intl.locale),
      timezoneId: e.timezoneId ?? (b.timezoneId || intl.timeZone),
      geolocation: e.geolocation ? { latitude: e.geolocation.latitude, longitude: e.geolocation.longitude, accuracy: e.geolocation.accuracy ?? 0 } : null,
      colorScheme: e.colorScheme ?? b.colorScheme,
      reducedMotion: e.reducedMotion ?? 'no-preference',
      offline: e.offline ?? false,
    };
  }

  public async emulate(opts: EmulationOptions): Promise<EmulationState> {
    await this.ensurePage();
    const next = stripUndefined(expandDevice(opts)) as EmulationOptions;
    this.emu = { ...this.emu, ...next };
    this.liveEmulation = true;
    await this.applyContextEmulation(next);
    for (const p of this.openTabs()) await this.applyPageEmulation(p);
    return this.getEmulation();
  }

  // Context-wide settings: one call covers every tab, current and future. Attached to a user's Chrome the
  // context is theirs, so these go per tab instead (applyPageEmulation) and only the permission is granted
  // here, to the origins of our tabs rather than to every site.
  private async applyContextEmulation(next: EmulationOptions): Promise<void> {
    const ctx = this.context!;
    if (this.mode === 'cdp') {
      if (next.geolocation) {
        for (const p of this.openTabs()) await this.grantGeolocation(p);
      }
      return;
    }
    if ('geolocation' in next) {
      if (next.geolocation) {
        await ctx.grantPermissions(['geolocation']);
        await ctx.setGeolocation({ latitude: next.geolocation.latitude, longitude: next.geolocation.longitude, accuracy: next.geolocation.accuracy ?? 0 });
      } else {
        await ctx.setGeolocation(null);
      }
    }
    if (next.offline !== undefined) await ctx.setOffline(next.offline);
    if (next.extraHTTPHeaders) await ctx.setExtraHTTPHeaders({ ...(this.network.headers || {}), ...next.extraHTTPHeaders });
  }

  // Per-tab settings, pushed over the tab's own CDP session (Playwright has no live setter for most of them)
  private async applyPageEmulation(page: Page): Promise<void> {
    const e = this.emu;
    const s = this.getEmulation();
    const cdp = await this.cdpFor(page);
    if (e.viewport) await page.setViewportSize(s.viewport);
    if (e.deviceScaleFactor !== undefined || e.isMobile !== undefined) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: s.viewport.width,
        height: s.viewport.height,
        deviceScaleFactor: s.deviceScaleFactor,
        mobile: s.isMobile,
        screenWidth: s.viewport.width,
        screenHeight: s.viewport.height,
      });
    }
    if (e.hasTouch !== undefined) {
      await cdp.send('Emulation.setTouchEmulationEnabled', s.hasTouch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
    }
    if ((e.userAgent !== undefined || e.locale !== undefined) && s.userAgent) {
      // acceptLanguage drives navigator.language(s) and the Accept-Language header
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: s.userAgent, acceptLanguage: s.locale });
    }
    if (e.locale !== undefined) await cdp.send('Emulation.setLocaleOverride', { locale: s.locale });
    if (e.timezoneId !== undefined) await cdp.send('Emulation.setTimezoneOverride', { timezoneId: s.timezoneId });
    if (e.colorScheme !== undefined || e.reducedMotion !== undefined) {
      await page.emulateMedia({ colorScheme: s.colorScheme, reducedMotion: s.reducedMotion });
    }
    if (this.mode === 'cdp') {
      const headers = { ...(this.network.headers || {}), ...(e.extraHTTPHeaders || {}) };
      const needsNetwork = e.offline !== undefined || Object.keys(headers).length > 0;
      if (needsNetwork) await cdp.send('Network.enable');
      if (e.offline !== undefined) {
        await cdp.send('Network.emulateNetworkConditions', { offline: s.offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      }
      if (Object.keys(headers).length) await cdp.send('Network.setExtraHTTPHeaders', { headers });
      if (s.geolocation) {
        await this.grantGeolocation(page);
        await cdp.send('Emulation.setGeolocationOverride', s.geolocation);
      } else if ('geolocation' in e) {
        await cdp.send('Emulation.clearGeolocationOverride');
      }
    }
  }

  private async grantGeolocation(page: Page): Promise<void> {
    let origin = '';
    try { origin = new URL(page.url()).origin; } catch { /* about:blank */ }
    if (/^https?:/.test(origin)) await this.context!.grantPermissions(['geolocation'], { origin });
  }

  // ── Downloads ────────────────────────────────────────────────────────────
  public async download(opts: DownloadOptions): Promise<DownloadResult> {
    const page = await this.ensurePage();
    const dir = resolveOutputDir(opts.dir, 'downloads');
    const timeout = opts.timeoutMs ?? 60000;

    if (opts.url) {
      const base = /^https?:/i.test(page.url()) ? page.url() : undefined;
      const url = new URL(opts.url, base).href;
      // context.request shares the tab's cookie jar
      const r = await this.requestFollowingRedirects(page, url, timeout);
      if (!r.ok()) throw new Error(`Download failed: HTTP ${r.status()} for ${r.url()}`);
      const body = await r.body();
      const headers = r.headers();
      const name = safeFilename(opts.filename || filenameFromDisposition(headers['content-disposition']) || filenameFromUrl(r.url()));
      const dest = writeNew(freePath(dir, name), body);
      const ct = (headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const rec: DownloadResult = {
        path: dest,
        filename: path.basename(dest),
        bytes: body.length,
        // A generic octet-stream says less than the file extension does
        mimeType: ct && ct !== 'application/octet-stream' ? ct : mimeTypeFor(dest),
        url: r.url(),
      };
      this.downloads.push(rec);
      return rec;
    }

    if (opts.target) {
      let waiter: ((d: Download) => void) | null = null;
      let timer: NodeJS.Timeout | undefined;
      const started = new Promise<Download>((resolve, reject) => {
        waiter = (d) => { clearTimeout(timer); resolve(d); };
        timer = setTimeout(() => {
          if (this.downloadWaiter === waiter) this.downloadWaiter = null;
          reject(new Error(`No download started within ${timeout}ms after clicking ${opts.target}`));
        }, timeout);
      });
      started.catch(() => {});
      this.downloadWaiter = waiter;
      try {
        await this.act(opts.target, 'click');
      } catch (e) {
        clearTimeout(timer);
        if (this.downloadWaiter === waiter) this.downloadWaiter = null;
        throw e;
      }
      return this.saveDownload(await started, dir, opts.filename);
    }

    throw new Error('download needs a url or a target');
  }

  // ── PDF ──────────────────────────────────────────────────────────────────
  public async pdf(opts: PdfOptions = {}): Promise<PdfResult> {
    const page = await this.ensurePage();
    const view = this.currentDocView();
    const sourceUrl = view ? view.url : page.url();
    // Agent-chosen paths stay inside the output folder and never replace a file
    const target = resolveOutputFile(opts.path, 'pdf', `${hostSlug(sourceUrl)}-${Date.now()}.pdf`, '.pdf');

    // A PDF on screen is saved as the file itself, not a print of our rendering of it
    if (view && view.extraction.kind === 'pdf') {
      const dest = writeNew(target, view.bytes);
      return { path: dest, bytes: view.bytes.length, source: 'original' };
    }

    let buf: Buffer;
    try {
      buf = await page.pdf({ format: opts.format, landscape: opts.landscape, printBackground: opts.printBackground, scale: opts.scale });
    } catch (printErr: any) {
      // page.pdf() is headless-only; a visible or attached Chrome can still print over CDP
      try {
        const cdp = await this.cdpFor(page);
        const r: any = await cdp.send('Page.printToPDF', {
          landscape: opts.landscape,
          printBackground: opts.printBackground,
          scale: opts.scale,
          ...paperSize(opts.format),
        });
        buf = Buffer.from(r.data, 'base64');
      } catch (cdpErr: any) {
        throw new Error(`PDF failed. page.pdf(): ${String(printErr?.message || printErr).split('\n')[0]}; Page.printToPDF: ${String(cdpErr?.message || cdpErr).split('\n')[0]}`);
      }
    }
    const dest = writeNew(target, buf);
    return { path: dest, bytes: buf.length, source: 'print' };
  }

  public async smartWait(options: SmartWaitOptions = {}): Promise<SmartWaitResult> {
    const page = await this.ensurePage();
    return await smartWaitForPage(page, options);
  }

  public async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    const page = await this.ensurePage();
    const type = options.format === 'jpeg' ? 'jpeg' : 'png';
    const quality = type === 'jpeg' ? (options.quality ?? 80) : undefined;
    if (options.target) {
      return await (await this.scopeFor(page, options.target)).locator(this.resolveSelector(options.target)).first().screenshot({ type, quality });
    }
    return await page.screenshot({ type, quality, clip: options.clip, fullPage: options.fullPage });
  }

  public async getVisionSnapshot(options: VisionOptions = {}): Promise<VisionSnapshot> {
    const page = await this.ensurePage();
    const snapshot = await captureVisionSnapshot(page, options);
    this.visionTargetMap.clear();
    for (const el of snapshot.elements) {
      this.visionTargetMap.set(el.id, { center: el.center });
    }
    return snapshot;
  }

  public getVault(vaultConfig?: SessionVaultConfig): SessionVault {
    if (!this.vault) {
      this.vault = new SessionVault(vaultConfig);
    }
    return this.vault;
  }

  public async saveProfile(profileName: string, passphrase?: string): Promise<VaultProfileSummary> {
    const session = await this.dumpSession();
    return this.getVault().saveProfile(profileName, session, passphrase);
  }

  public async loadProfile(profileName: string, passphrase?: string): Promise<boolean> {
    const session = this.getVault().loadProfile(profileName, passphrase);
    if (!session) return false;
    await this.restoreSession(session);
    return true;
  }

  public enableRecording(name?: string, options: { traceDir?: string } = {}): FlightSession {
    if (options.traceDir) this.recorder = new FlightRecorder({ traceDir: options.traceDir });
    if (!this.recorder) {
      this.recorder = new FlightRecorder();
    }
    this.recorder.redact = (t) => this.netlog.redact(t);
    return this.recorder.startSession(this.page?.url() || 'about:blank', name);
  }

  public stopRecording(): FlightSession | null {
    if (this.recorder && this.recorder.active) {
      return this.recorder.endSession();
    }
    return null;
  }

  public getFlightRecorder(): FlightRecorder {
    if (!this.recorder) {
      this.recorder = new FlightRecorder();
    }
    return this.recorder;
  }

  public setPIIMasking(enabled: boolean): void {
    this.maskPII = enabled;
  }

  public getPIIMasker(): PIIMasker {
    return this.piiMasker;
  }

  public getBlackboard(): AgentBlackboard {
    return this.blackboard;
  }

  public async importCookies(filePath: string, targetUrl?: string): Promise<SessionData> {
    const page = await this.ensurePage();
    const url = targetUrl || page.url() || 'https://example.com';
    const session = SessionImporter.importFromFile(filePath, url);
    await this.restoreSession(session);
    return session;
  }

  public async close(): Promise<void> {
    const { browser, context } = this;
    if (this.mode === 'cdp') {
      // Only the tabs this engine opened; closing a connectOverCDP browser just disconnects
      for (const p of [...this.ownedPages]) await p.close().catch(() => {});
      if (browser) await browser.close().catch(() => {});
    } else if (this.mode === 'persistent') {
      if (context) await context.close().catch(() => {});
    } else if (browser) {
      await browser.close().catch(() => {});
    }
    this.resetBrowserState();
    await this.collectGarbage();
  }
}

// The document's HTML with the live form state (typed values, checked boxes, selected options) written
// into the markup, so snapshots show what the user entered. The copy is made in an inert document: no
// custom-element constructors, scripts or resource loads run, and the page's own DOM is not touched.
async function liveHtml(target: Page | Frame): Promise<string> {
  try {
    return await target.evaluate(() => {
      const inert = document.implementation.createHTMLDocument('');
      const clone = inert.importNode(document.documentElement, true) as HTMLElement;
      const sel = 'input, textarea, select, option';
      const src = document.documentElement.querySelectorAll(sel);
      const dst = clone.querySelectorAll(sel);
      for (let i = 0; i < src.length && i < dst.length; i++) {
        const s = src[i] as any;
        const d = dst[i] as Element;
        if (s.tagName === 'INPUT') {
          if (s.type === 'checkbox' || s.type === 'radio') {
            if (s.checked) d.setAttribute('checked', ''); else d.removeAttribute('checked');
          } else if (s.type !== 'file') {
            d.setAttribute('value', s.value);
          }
        } else if (s.tagName === 'TEXTAREA') {
          d.textContent = s.value;
        } else if (s.tagName === 'OPTION') {
          if (s.selected) d.setAttribute('selected', ''); else d.removeAttribute('selected');
        }
      }
      const dt = document.doctype ? `<!DOCTYPE ${document.doctype.name}>` : '';
      return dt + clone.outerHTML;
    });
  } catch {
    return target.content();
  }
}
