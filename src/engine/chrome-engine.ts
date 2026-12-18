import { SelfHealingLocator } from '../dom/healing.js';
import { AgentBlackboard } from '../memory/index.js';
import { SessionImporter } from '../vault/importer.js';
import { FlightRecorder, FlightSession, FlightDomSnapshot, buildDomSnapshot, SnapshotStylesheet } from '../recorder/index.js';
import type { StoredCookie } from '../network/cookie-jar.js';
import { PIIMasker } from '../firewall/pii/index.js';
import fs from 'node:fs';
import { chromium, type Browser, type BrowserContext, type Page, type Response } from 'playwright-core';
import { parseHTML } from '../dom/parser.js';
import { extractSemanticSnapshot } from '../distiller/semantic-tree.js';
import { convertToMarkdown, MarkdownOptions } from '../distiller/markdown.js';
import { detectDocumentKind, extractDocument, type DocumentExtraction } from '../distiller/document-extractor.js';
import { extractStructuredData, StructuredPageData } from '../distiller/structured-data.js';
import { extractWithSchema, DynamicExtractionSchema, UniversalExtractedData } from '../distiller/schema-extractor.js';
import { computePageDiff } from '../distiller/diff.js';
import { saveSessionToFile, loadSessionFromFile, validateSessionData } from './session.js';
import { smartWaitForPage } from './smart-wait.js';
import { captureVisionSnapshot } from '../vision/annotator.js';
import { SessionVault, SessionVaultConfig } from '../vault/index.js';
import { SmartWaitOptions, SmartWaitResult, VisionOptions, VisionSnapshot, VaultProfileSummary, SemanticPageSnapshot, NetworkOptions, SnapshotOptions, PageDiff, FormFillOptions, FormFillResult, SessionData } from '../types/index.js';
import { RobotsStore } from '../network/robots.js';
import { toPlaywrightProxy } from '../network/proxy.js';
import { detectChallenge, ChallengeSignal } from '../challenge/detector.js';
import { ChallengeCooldown, DEFAULT_CHALLENGE_COOLDOWN_SEC } from '../challenge/cooldown.js';
import { ChallengeDetectedError } from '../challenge/errors.js';
import { DomainGuard, DomainDecision } from '../firewall/domains.js';
import { FirewallBlockedError } from '../firewall/errors.js';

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

export class ChromeEngine {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private logs: Array<{ type: string; text: string; timestamp: number }> = [];
  private actionSelectorMap: Map<string, string> = new Map();
  private visionTargetMap: Map<string, { center: { x: number; y: number } }> = new Map();
  private vault: SessionVault | null = null;
  private lastSnapshot: SemanticPageSnapshot | null = null;
  private recorder: FlightRecorder | null = null;
  private piiMasker: PIIMasker = new PIIMasker();
  private maskPII: boolean = false;
  private healingLocator: SelfHealingLocator = new SelfHealingLocator();
  private blackboard: AgentBlackboard = new AgentBlackboard();
  private chromePath: string;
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
  // the page URL after the rendering was injected; any later navigation makes the view stale.
  private documentView: { url: string; shownAt: string; extraction: DocumentExtraction } | null = null;

  constructor(network: NetworkOptions = {}, options: { headless?: boolean } = {}) {
    this.headless = options.headless ?? true;
    this.cooldown = new ChallengeCooldown(network.challengeCooldownSec ?? DEFAULT_CHALLENGE_COOLDOWN_SEC);
    this.domains = network.domainPolicy ? new DomainGuard(network.domainPolicy) : null;
    const found = findSystemChrome();
    if (!found) {
      throw new Error('No Google Chrome or Microsoft Edge executable found on this machine.');
    }
    this.chromePath = found;
    this.network = network;
    this.recycleAfter = (network as any).recycleAfter ?? 0;
    if (network.proxyBearerToken) {
      // Chrome cannot attach Proxy-Authorization to CONNECT tunnels; only basic auth works here
      process.stderr.write('[Memora] --proxy-bearer-token is ignored by the Chrome engine; put user:pass in the proxy URL instead\n');
    }
  }

  private async ensurePage(): Promise<Page> {
    if (!this.browser) {
      this.browser = await chromium.launch({
        executablePath: this.chromePath,
        headless: this.headless,
        args: [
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
        ],
        proxy: toPlaywrightProxy(this.network),
      });

      this.context = await this.browser.newContext({
        viewport: { width: 1280, height: 800 },
        // A visible window (human handoff) keeps the installed Chrome's own UA: a pinned UA that
        // doesn't match the real browser version makes challenges fail for the person solving them
        userAgent: this.network.userAgent || (this.headless ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' : undefined),
        extraHTTPHeaders: this.network.headers,
        ignoreHTTPSErrors: this.network.insecureTls,
        acceptDownloads: this.network.acceptDownloads ?? true,
      });

      // Same rules as the native engine: every http(s) request, subresources included
      this.robots = this.network.obeyRobots
        ? new RobotsStore({ agent: this.network.robotsAgent, userAgent: this.network.userAgent })
        : null;
      const needsInterception = !!(
        this.robots ||
        this.domains ||
        this.network.blockMedia ||
        this.network.blockImages ||
        this.network.stripMode
      );
      if (needsInterception) {
        // Popups opened by the page get the same checks
        this.context.on('page', (p) => {
          if (p !== this.page) this.interceptRequests(p).catch(() => {});
        });
      }

      this.page = await this.context.newPage();
      if (needsInterception) await this.interceptRequests(this.page);

      this.page.on('console', (msg) => {
        this.logs.push({
          type: msg.type(),
          text: msg.text(),
          timestamp: Date.now()
        });
      });

      const page = this.page;
      page.on('response', (resp) => {
        const req = resp.request();
        if (!req.isNavigationRequest() || resp.frame() !== page.mainFrame()) return;
        this.mainResponse = { url: resp.url(), status: resp.status(), headers: resp.headers() };
      });
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) this.mainNavigations++;
      });

      this.page.on('pageerror', (err) => {
        this.logs.push({
          type: 'error',
          text: `[Page Uncaught Exception]: ${err.message}`,
          timestamp: Date.now()
        });
      });
    }

    return this.page!;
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
    return !this.browser || !this.browser.isConnected() || !this.page || this.page.isClosed();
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

  public async goto(url: string, timeoutMs: number = 20000): Promise<{ status: number; url: string }> {
    this.opCount++;
    if (this.recycleAfter > 0 && this.opCount >= this.recycleAfter) {
      await this.recycle();
    }
    const page = await this.ensurePage();
    this.domains?.assertAllowed(url, { navigation: true });
    this.cooldown.assertClear(url);
    this.firewallBlock = null;
    this.documentView = null;
    let resp: Response | null;
    try {
      resp = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: this.network.timeoutMs ?? timeoutMs
      });
    } catch (e) {
      // A redirect into a blocked domain aborts in the request router; report it as the firewall's refusal
      await this.settleBlockedNavigation(page, e);
      this.throwIfFirewallBlocked();
      // Chrome turns PDFs, Office files, ZIPs... into downloads: fetch the bytes and extract them instead
      if (/Download is starting|net::ERR_ABORTED/i.test(String((e as any)?.message || e))) {
        const doc = await this.fetchDocument(page, url, this.network.timeoutMs ?? timeoutMs);
        if (doc) return doc;
      }
      throw e;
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
          await this.showDocument(page, resp.url(), extractDocument({ bytes: body, contentType: ct, url: resp.url() }, {}, kind));
          return { status: resp.status(), url: resp.url() };
        }
      }
    }

    // If an empty SPA root container (#root or #app) exists, wait for React/Vue hydration
    try {
      await page.waitForFunction(() => {
        const root = document.querySelector('#root, #app');
        if (!root) return true; // not an SPA shell, proceed immediately
        return root.children.length > 0; // wait until children mount
      }, { timeout: 2500 });
    } catch {
      // Graceful fallback
    }

    await this.detectOn(page, resp);
    const status = resp ? resp.status() : 200;
    if (this.recorder?.active) {
      this.recorder.recordStep({ url: page.url(), title: await page.title().catch(() => ''), ...(await this.traceView(page)) });
    }
    return { status, url: page.url() };
  }

  // Bytes of a document Chrome would only download, fetched with the context's cookies
  private async fetchDocument(page: Page, url: string, timeoutMs: number): Promise<{ status: number; url: string } | null> {
    let r;
    try {
      r = await page.context().request.get(url, { timeout: timeoutMs, maxRedirects: 20 });
    } catch {
      return null;
    }
    const finalUrl = r.url();
    this.domains?.assertAllowed(finalUrl, { navigation: true });
    const ct = r.headers()['content-type'] || '';
    const body = await r.body().catch(() => null);
    const kind = body ? detectDocumentKind({ bytes: body, contentType: ct, url: finalUrl }) : null;
    if (!body || !kind) return null;
    await this.showDocument(page, finalUrl, extractDocument({ bytes: body, contentType: ct, url: finalUrl }, {}, kind));
    return { status: r.status(), url: finalUrl };
  }

  // Renders the extraction in the tab (screenshots, selectors) and keeps it for snapshot/markdown
  private async showDocument(page: Page, url: string, extraction: DocumentExtraction): Promise<void> {
    this.lastChallenge = null;
    this.lastChallengeCooldownSec = 0;
    await page.setContent(extraction.html, { waitUntil: 'domcontentloaded' }).catch(() => {});
    this.documentView = { url, shownAt: page.url(), extraction };
    if (this.recorder?.active) this.recorder.recordStep({ url, title: extraction.title });
  }

  /** The extracted document when the tab shows a PDF/DOCX/PPTX/XLSX/CSV/JSON/... response, else null */
  public getDocumentExtraction(): DocumentExtraction | null {
    const d = this.documentView;
    if (!d) return null;
    if (!this.page || this.page.isClosed() || this.page.url() !== d.shownAt) {
      this.documentView = null;
      return null;
    }
    return d.extraction;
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
    const html = view ? view.html : await page.content();
    const url = view ? this.documentView!.url : page.url();
    const doc = parseHTML(html);
    const snapshot = extractSemanticSnapshot(doc, url, options);

    // Cache actionId -> selector mapping for memora_act
    this.actionSelectorMap.clear();
    for (const act of snapshot.actions) {
      this.actionSelectorMap.set(act.actionId, act.selector);
    }
    this.lastSnapshot = snapshot;

    return snapshot;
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

      const el = await page.$(selector).catch(() => null);
      if (!el) {
        skipped.push(target);
        continue;
      }

      const tag = await page.$eval(selector, e => e.tagName.toLowerCase()).catch(() => null);
      const inputType = await page.$eval(selector, e => (e.getAttribute('type') || '').toLowerCase()).catch(() => '');

      if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
        const shouldCheck = val === 'true' || val === '1' || val === 'yes' || val === 'checked';
        await page.setChecked(selector, shouldCheck);
      } else if (tag === 'select') {
        await page.selectOption(selector, val);
      } else {
        await page.fill(selector, val);
        await page.dispatchEvent(selector, 'input');
        await page.dispatchEvent(selector, 'change');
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
        const submitEl = await page.$(submitSelector).catch(() => null);
        if (submitEl) {
          await page.click(submitSelector);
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
      ...(c.expires ? { expires: Math.floor(c.expires / 1000) } : {}),
    }));
    if (cookies.length) await page.context().addCookies(cookies);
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
      return await page.$eval(selector, (el: any) => ({
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type'),
        inForm: !!(el.form || el.closest('form')),
      }));
    } catch {
      return null;
    }
  }

  public async act(target: string, type: 'click' | 'type', text?: string): Promise<{ success: boolean; url: string; title: string }> {
    const page = await this.ensurePage();

    if (this.maskPII && text) {
      text = this.piiMasker.unmask(text);
    }

    if (target.startsWith('@v')) {
      const visualTarget = this.visionTargetMap.get(target);
      if (visualTarget) {
        if (type === 'type') {
          await page.mouse.click(visualTarget.center.x, visualTarget.center.y);
          if (text) await page.keyboard.type(text);
        } else {
          await page.mouse.click(visualTarget.center.x, visualTarget.center.y);
        }
        await page.waitForTimeout(600);
        return {
          success: true,
          url: page.url(),
          title: await page.title()
        };
      }
    }

    let selector = target;

    if (target.startsWith('@')) {
      const mapped = this.actionSelectorMap.get(target);
      if (!mapped) {
        throw new Error(`Action ID "${target}" not found in current snapshot. Run memora_inspect to view active action IDs.`);
      }
      selector = mapped;
    }

    // Traces are files people share: never write what was typed into a password field
    let traced = this.traceValue(text);
    if (this.recorder?.active && type === 'type' && text) {
      const fieldType = await page.$eval(selector, (e: any) => String(e.type || '')).catch(() => '');
      if (fieldType.toLowerCase() === 'password') traced = '••••••••';
    }

    try {
      await this.performAct(page, target, selector, type, text);
    } catch (err: any) {
      if (this.recorder && this.recorder.active) {
        this.recorder.recordFailure({
          url: page.url(),
          title: await page.title().catch(() => ''),
          action: { type, target, value: traced },
          error: String(err?.message || err),
          domSnapshot: await this.captureDomSnapshot().catch(() => undefined),
          ...(await this.traceView(page)),
        });
      }
      throw err;
    }

    // Give time for any navigation or state transition
    await page.waitForTimeout(600);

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

  private async performAct(page: Page, target: string, selector: string, type: 'click' | 'type', text?: string): Promise<void> {
    try {
      if (type === 'type') {
        await page.fill(selector, text || '', { timeout: 2500 });
        await page.dispatchEvent(selector, 'input');
        await page.dispatchEvent(selector, 'change');
      } else {
        await page.click(selector, { timeout: 2500 });
      }
    } catch (err: any) {
      const html = await page.content();
      const doc = parseHTML(html);
      const healed = this.healingLocator.heal(target, doc, this.lastSnapshot);
      if (healed) {
        process.stderr.write(`[Self-Healing] Target "${target}" failed -> Healed with "${healed.healedSelector}" (Strategy: ${healed.strategy}, Confidence: ${healed.confidence})\n`);
        if (type === 'type') {
          await page.fill(healed.healedSelector, text || '');
          await page.dispatchEvent(healed.healedSelector, 'input');
          await page.dispatchEvent(healed.healedSelector, 'change');
        } else {
          await page.click(healed.healedSelector);
        }
      } else {
        throw err;
      }
    }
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
    const shown = this.getDocumentExtraction() ? this.documentView!.url : null;
    if (shown) return this.goto(shown);
    this.cooldown.assertClear(page.url());
    this.firewallBlock = null;
    let resp: Response | null;
    try {
      resp = await page.reload({ waitUntil: 'load' });
    } catch (e) {
      await this.settleBlockedNavigation(page, e);
      this.throwIfFirewallBlocked();
      throw e;
    }
    await page.waitForTimeout(500);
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
    const context = page.context();
    const newPage = await context.newPage();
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
    if (this.browser) {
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

  public async smartWait(options: SmartWaitOptions = {}): Promise<SmartWaitResult> {
    const page = await this.ensurePage();
    return await smartWaitForPage(page, options);
  }

  public async screenshot(options: { format?: 'png' | 'jpeg'; quality?: number; clip?: any } = {}): Promise<Buffer> {
    const page = await this.ensurePage();
    return await page.screenshot({
      type: options.format === 'jpeg' ? 'jpeg' : 'png',
      quality: options.format === 'jpeg' ? (options.quality ?? 80) : undefined,
      clip: options.clip
    });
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
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
      this.context = null;
      this.page = null;
    }
    await this.collectGarbage();
  }
}
