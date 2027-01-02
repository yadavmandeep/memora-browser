import { getAttr } from '../dom/node.js';
import { MemoraBrowser } from './browser.js';
import { MemoraPage } from './page.js';
import { NetworkMonitor } from '../network/network-log.js';
import type { StoredCookie } from '../network/cookie-jar.js';
import type { Initiator } from '../network/site.js';
import { collectPageSignals, type PageSignals } from './engine-fallback.js';
import type { MemoraElement } from '../dom/node.js';
import {
  InteractiveElement,
  FrameInfo,
  NetworkOptions,
  SemanticPageSnapshot,
  SnapshotOptions,
  PageDiff,
  FormFillOptions,
  SessionData,
  StructuredPageData
} from '../types/index.js';
import { MarkdownOptions } from '../distiller/markdown.js';
import type { ChallengeSignal } from '../challenge/detector.js';
import { FlightRecorder, FlightSession, FlightDomSnapshot, FlightRetry } from '../recorder/index.js';
import type { ActFailureHook } from './chrome-retry.js';
import type {
  EngineAgentAPI, ActionType, ActOptions, ActResult, TabInfo, WaitSpec, WaitResult, DialogPolicy, DialogRecord,
  EmulationOptions, EmulationState, DownloadOptions, DownloadResult, PdfOptions, PdfResult, ScreenshotOptions,
  SubmitGuard, SubmitRequest,
} from './agent-api.js';
import { defaultEmulation, resolveEmulation, resolveScreen, type ScreenSize } from './native-emulation.js';
import { performAction } from './native-actions.js';
import { waitFor, download as nativeDownload, pdf as nativePdf } from './native-agent.js';

export interface NativeAdapterOptions {
  emulation?: EmulationOptions;
}

export class NativeEngineAdapter implements EngineAgentAPI {
  public browser: MemoraBrowser;
  public page: MemoraPage;
  // @id -> element info from the snapshots of the current document (ids are stable within it)
  private actions: Map<string, InteractiveElement> = new Map();
  private actionsKey = '';
  // Network log and mocks of every tab (memora_network)
  public readonly network = new NetworkMonitor();
  private recorder: FlightRecorder | null = null;
  private failureHook: ActFailureHook | null = null;
  // Tabs: "t1", "t2"... in opening order; this.page is the active one
  private tabs: Map<string, MemoraPage> = new Map();
  private tabIds: WeakMap<MemoraPage, string> = new WeakMap();
  private nextTab = 1;
  private dialogPolicy: DialogPolicy = { action: 'accept' };
  private dialogs: DialogRecord[] = [];
  private emulation: EmulationState;
  private extraHTTPHeaders: Record<string, string> = {};
  // null: the stealth profile's screen (only a device or an explicit viewport changes it)
  private screen: ScreenSize | null = null;
  // User activation: the page an act() is running on. Popups need it, as in browsers (a page cannot
  // open tabs on its own, e.g. from a timer), and opening one consumes it
  private activation: MemoraPage | null = null;
  // addInitScript: one list shared by every tab and iframe
  private readonly initScripts: string[] = [];
  // Firewall submit guard (setSubmitGuard) and the submission it stopped during the running act()
  private submitGuard: SubmitGuard | null = null;
  private submitBlock: Error | null = null;

  constructor(network: NetworkOptions = {}, options: NativeAdapterOptions = {}) {
    this.browser = new MemoraBrowser({ stealth: true, network });
    this.emulation = defaultEmulation(network.userAgent);
    if (options.emulation) {
      const next = resolveEmulation(this.emulation, options.emulation);
      this.screen = resolveScreen(this.screen, options.emulation, next);
      this.emulation = next;
      if (options.emulation.extraHTTPHeaders) this.extraHTTPHeaders = { ...options.emulation.extraHTTPHeaders };
    }
    this.page = this.openTab();
  }

  // A new tab with the adapter's emulation, dialog policy and popup handling
  private openTab(): MemoraPage {
    const page = this.browser.newPage();
    this.adoptTab(page);
    return page;
  }

  private adoptTab(page: MemoraPage): string {
    const id = `t${this.nextTab++}`;
    this.tabs.set(id, page);
    this.tabIds.set(page, id);
    page.setEmulation(this.emulation, this.extraHTTPHeaders, this.screen);
    page.autoNavigate = true;
    page.initScripts = this.initScripts;
    page.submitGuard = (req) => this.checkSubmit(req);
    page.fetcher.monitor = this.network;
    page.onDialog = (type, message, defaultValue) => this.handleDialog(page, type, message, defaultValue);
    page.onPopup = (url, { foreground, opener, initiator }) => this.handlePopup(url, foreground, opener, initiator);
    return id;
  }

  private async checkSubmit(req: SubmitRequest): Promise<void> {
    const guard = this.submitGuard;
    if (!guard) return;
    try {
      await guard(req);
    } catch (err: any) {
      this.submitBlock ??= err instanceof Error ? err : new Error(String(err));
      throw err;
    }
  }

  public setSubmitGuard(guard: SubmitGuard | null): void {
    this.submitGuard = guard;
    this.submitBlock = null;
  }

  public async addInitScript(source: string): Promise<void> {
    this.initScripts.push(source);
  }

  private handleDialog(page: MemoraPage, type: 'alert' | 'confirm' | 'prompt', message: string, defaultValue?: string): { accept: boolean; promptText?: string } {
    const accept = this.dialogPolicy.action === 'accept';
    const response = type === 'prompt' && accept ? (this.dialogPolicy.promptText ?? defaultValue ?? '') : undefined;
    this.dialogs.push({
      type,
      message,
      ...(type === 'prompt' ? { defaultValue: defaultValue ?? '' } : {}),
      handled: accept ? 'accepted' : 'dismissed',
      ...(response !== undefined ? { response } : {}),
      url: page.url,
      timestamp: Date.now(),
    });
    return { accept, promptText: response };
  }

  // window.open / target=_blank / Ctrl+click: a new tab loading url in the background
  private handlePopup(url: string, foreground: boolean, opener: MemoraPage, initiator?: Initiator): boolean {
    if (this.activation !== opener) {
      opener.sandbox.log('warn', [`[popup blocked] ${url}`]);
      return false;
    }
    this.activation = null;
    const page = this.openTab();
    if (foreground) this.activate(page);
    if (url !== 'about:blank') {
      page.goto(url, { initiator }).catch((err: any) => {
        page.sandbox.log('error', [`Failed to load ${url}: ${err?.message || err}`]);
      });
    }
    return true;
  }

  private activate(page: MemoraPage): void {
    if (this.page === page) return;
    this.page = page;
    this.actions.clear();
    this.actionsKey = '';
    if (page.lastSnapshot) this.remember(page.lastSnapshot);
  }

  private tabInfo(id: string, page: MemoraPage): TabInfo {
    return { id, url: page.url, title: page.title(), active: page === this.page };
  }

  public async goto(url: string, timeoutMs?: number): Promise<{ status: number; url: string }> {
    const res = await this.page.goto(url, timeoutMs === undefined ? {} : timeoutMs);
    this.remember(this.page.getSemanticSnapshot());
    if (this.recorder?.active) {
      this.recorder.recordStep({ url: this.page.url, title: this.page.title(), ...this.traceView() });
    }
    return res;
  }

  public getChallenge(): { signal: ChallengeSignal | null; cooldownSec: number } {
    return { signal: this.page.lastChallenge, cooldownSec: this.page.lastChallengeCooldownSec };
  }

  public async getSemanticSnapshot(options: SnapshotOptions = {}): Promise<SemanticPageSnapshot> {
    // Iframes added or retargeted by script since the load
    await this.page.loadFrames();
    const snap = this.page.getSemanticSnapshot(options);
    this.remember(snap);
    return snap;
  }

  // Ids are stable within a document: a partial (focused) snapshot keeps earlier ids resolvable
  private remember(snap: SemanticPageSnapshot): void {
    if (snap.documentKey !== this.actionsKey) {
      this.actions.clear();
      this.actionsKey = snap.documentKey ?? '';
    }
    for (const act of snap.actions) this.actions.set(act.actionId, act);
  }

  // The page (top document or iframe) and selector an action target refers to
  private locate(target: string): { page: MemoraPage; selector: string } {
    if (target.startsWith('@')) {
      const act = this.actions.get(target);
      if (act?.frame) {
        const page = this.page.frameById(act.frame);
        const el = page?.querySelector(act.selector);
        const seen = this.page.refs.nodeOf(target) as MemoraElement | undefined;
        // While the element is still in the frame, its selector must still lead to it
        if (page && el && (!seen?.isConnected || seen === el)) return { page, selector: act.selector };
        // An id from an iframe must not fall back to the top document, where its selector means something else
        throw new Error(`${target} was in a frame that has changed or closed: take a new snapshot`);
      }
      return { page: this.page, selector: target };
    }
    let found: MemoraElement | null = null;
    try { found = this.page.resolveElement(target); } catch { /* not a selector for this document */ }
    if (!found && target) {
      const frame = this.page.findFrameWith(target);
      if (frame) return { page: frame, selector: target };
    }
    return { page: this.page, selector: target };
  }

  public async listFrames(): Promise<FrameInfo[]> {
    await this.page.loadFrames();
    return this.page.listFrames();
  }

  // What the last snapshots know about an @id (for action recording)
  public getActionInfo(target: string): InteractiveElement | null {
    return this.actions.get(target) ?? null;
  }

  public getNetworkMonitor(): NetworkMonitor {
    return this.network;
  }

  // Cookie handover when the server switches engines (engine fallback)
  public async exportCookieJar(): Promise<StoredCookie[]> {
    return this.page.fetcher.cookieJar.list();
  }

  public async importCookieJar(list: StoredCookie[]): Promise<void> {
    for (const c of list) this.page.fetcher.cookieJar.add(c);
  }

  // One navigation with extra request headers (e.g. a payment authorization), rendered in the active tab
  public async requestWithHeaders(url: string, headers: Record<string, string>): Promise<{ url: string; status: number; headers: Record<string, string>; body: string }> {
    let raw: { url: string; status: number; headers: Record<string, string>; body: string } | null = null;
    await this.page.goto(url, { headers, onResponse: (r) => { raw = { url: r.url, status: r.status, headers: r.headers, body: r.body }; } });
    this.remember(this.page.getSemanticSnapshot());
    return raw ?? { url: this.page.url, status: this.page.lastStatus, headers: this.page.lastHeaders, body: '' };
  }

  // Structural signals of the current document, for deciding whether it is an unrendered app shell
  public pageSignals(): PageSignals | null {
    return this.page.document ? collectPageSignals(this.page.document as any) : null;
  }

  public async getMarkdown(options: MarkdownOptions = {}): Promise<string> {
    return this.page.getMarkdown(options);
  }

  public getDocumentExtraction() {
    return this.page.getDocumentExtraction();
  }

  public async diff(previous?: SemanticPageSnapshot, options?: SnapshotOptions): Promise<PageDiff> {
    const diff = this.page.diff(previous, options);
    if (this.page.lastSnapshot) this.remember(this.page.lastSnapshot);
    return diff;
  }

  public async fillForm(options: FormFillOptions): Promise<{
    success: boolean;
    fieldsFilled: number;
    submitted: boolean;
    url: string;
    title: string;
  }> {
    const page = this.page;
    this.submitBlock = null;
    const running = page.pendingFetches();
    const res = await page.fillForm(options);
    // A field's change handler may have posted the form (see runAct)
    await settleAction(page, running);
    if (this.submitBlock) throw this.submitBlock;
    return res;
  }

  public async act(target: string, type: ActionType, text?: string, opts: ActOptions = {}): Promise<ActResult> {
    // Traces are files people share: never write what was typed into a password field
    const traced = this.recorder?.active && (type === 'type' || type === 'fill') && text && (await this.describeTarget(target))?.type?.toLowerCase() === 'password'
      ? '••••••••'
      : text ?? (opts.key || (Array.isArray(opts.value) ? opts.value.join(', ') : opts.value) || opts.toTarget || opts.direction);
    return this.runAct(target, type, text, opts, traced, false);
  }

  // A stored secret: masked in the trace, never handed to the failure hook (it would type it into Chrome),
  // and redacted from the network log should the page post it
  // `origin`: where the vault allows this secret, checked against the document that holds the field now
  public async fillSecret(target: string, value: string, origin?: string): Promise<ActResult> {
    if (origin) {
      const doc = target ? this.locate(target).page : this.page;
      let actual = '';
      try { actual = new URL(doc.url).origin; } catch { /* about:blank */ }
      if (actual !== origin) throw new Error(`Refusing to fill a stored secret: the field is in a document from ${actual || 'an unknown origin'}, and the secret is bound to ${origin}`);
    }
    this.network.secrets.add(value);
    return this.runAct(target, 'fill', value, {}, '••••', true);
  }

  private async runAct(target: string, type: ActionType, text: string | undefined, opts: ActOptions, traced: string | undefined, secret: boolean): Promise<ActResult> {
    const page = this.page;
    this.activation = page;
    this.submitBlock = null;
    try {
      // @ids from the snapshots map to a frame and selector; anything else goes to the locator engine
      const loc = target ? this.locate(target) : { page, selector: '' };
      const resolvedOpts = opts.toTarget ? { ...opts, toTarget: this.locate(opts.toTarget).selector } : opts;
      const running = page.pendingFetches();
      const runningInFrame = loc.page.pendingFetches();
      await performAction(loc.page, loc.selector, type, text, resolvedOpts);
      await settleAction(loc.page, runningInFrame);
      if (loc.page !== page) await settleAction(page, running);
      // A form post the firewall stopped (an onchange handler calling form.submit() fails silently in the
      // page's own navigation task): the agent gets the firewall's error
      if (this.submitBlock) throw this.submitBlock;
    } catch (err: any) {
      const error = String(err?.message || err);
      // A stopped submission is a policy decision: never retried in Chrome, where it would go through
      const blocked = !!this.submitBlock;
      // Nothing extra runs on the failure path unless recording or a retry hook was asked for
      if (!this.recorder?.active && (!this.failureHook || blocked || secret)) throw this.submitBlock ?? err;
      const url = this.page.url;
      const title = this.page.title();
      const domSnapshot = this.recorder?.active && !secret ? await this.captureDomSnapshot().catch(() => undefined) : undefined;
      // The Chrome retry hook replays clicks and typing
      const retry = !blocked && !secret && (type === 'click' || type === 'type') ? await this.runFailureHook(target, type, text, error) : undefined;
      if (this.recorder?.active) this.recorder.recordFailure({ url, title, action: { type, target, value: traced }, error, domSnapshot, retry, ...this.traceView() });
      if (retry?.success) {
        // Diagnosis only: the native page did not change, so report the failure, with the hint
        throw new Error(`${error} [Chrome retry: the same action succeeded in Chrome — likely a Memora engine gap. Use --engine chrome for this page.]`);
      }
      throw this.submitBlock ?? err;
    } finally {
      this.activation = null;
    }
    if (this.recorder?.active) {
      this.recorder.recordStep({ url: this.page.url, title: this.page.title(), action: { type, target, value: traced, success: true }, ...this.traceView() });
    }
    return {
      success: true,
      url: this.page.url,
      title: this.page.title()
    };
  }

  public async goBack(): Promise<{ url: string; moved: boolean }> {
    const res = await this.page.back();
    return { url: this.page.url, moved: res !== null };
  }

  public async goForward(): Promise<{ url: string; moved: boolean }> {
    const res = await this.page.forward();
    return { url: this.page.url, moved: res !== null };
  }

  public async listTabs(): Promise<TabInfo[]> {
    return [...this.tabs].map(([id, page]) => this.tabInfo(id, page));
  }

  public async newTab(url?: string): Promise<TabInfo> {
    const page = this.openTab();
    this.activate(page);
    if (url && url !== 'about:blank') await page.goto(url);
    return this.tabInfo(this.tabIds.get(page)!, page);
  }

  public async switchTab(id: string): Promise<TabInfo> {
    const page = this.tabs.get(id);
    if (!page) throw new Error(`No tab "${id}" (open tabs: ${[...this.tabs.keys()].join(', ')})`);
    this.activate(page);
    return this.tabInfo(id, page);
  }

  public async closeTab(id?: string): Promise<TabInfo[]> {
    const closing = id ?? this.tabIds.get(this.page)!;
    const page = this.tabs.get(closing);
    if (!page) throw new Error(`No tab "${closing}" (open tabs: ${[...this.tabs.keys()].join(', ')})`);
    const ids = [...this.tabs.keys()];
    const index = ids.indexOf(closing);
    this.tabs.delete(closing);
    page.close();
    if (!this.tabs.size) {
      // never zero tabs: a browser window keeps a blank one
      this.activate(this.openTab());
    } else if (page === this.page) {
      // like a browser: the tab to the right, else the one to the left
      const rest = [...this.tabs.keys()];
      this.activate(this.tabs.get(rest[Math.min(index, rest.length - 1)])!);
    }
    return this.listTabs();
  }

  public async wait(spec: WaitSpec): Promise<WaitResult> {
    return waitFor(() => this.page, spec);
  }

  public setDialogPolicy(policy: DialogPolicy): void {
    if (policy.action !== 'accept' && policy.action !== 'dismiss') throw new Error(`Dialog action must be "accept" or "dismiss"`);
    this.dialogPolicy = { ...policy };
  }

  public getDialogs(clear: boolean = false): DialogRecord[] {
    const out = this.dialogs.map(d => ({ ...d }));
    if (clear) this.dialogs.length = 0;
    return out;
  }

  // Applies to every open tab and to tabs opened later
  public async emulate(opts: EmulationOptions): Promise<EmulationState> {
    const next = resolveEmulation(this.emulation, opts);
    this.screen = resolveScreen(this.screen, opts, next);
    this.emulation = next;
    if (opts.extraHTTPHeaders !== undefined) this.extraHTTPHeaders = { ...opts.extraHTTPHeaders };
    for (const page of this.tabs.values()) page.setEmulation(this.emulation, this.extraHTTPHeaders, this.screen);
    return this.getEmulation();
  }

  public getEmulation(): EmulationState {
    const e = this.emulation;
    return { ...e, viewport: { ...e.viewport }, geolocation: e.geolocation ? { ...e.geolocation } : null };
  }

  public async download(opts: DownloadOptions): Promise<DownloadResult> {
    return nativeDownload(this.page, opts, (t) => this.resolveTarget(t));
  }

  public async pdf(opts: PdfOptions = {}): Promise<PdfResult> {
    return nativePdf(this.page, opts);
  }

  private elementAt({ page, selector }: { page: MemoraPage; selector: string }): MemoraElement | null {
    return (selector.startsWith('@') ? null : page.querySelector(selector)) ?? page.resolveElement(selector);
  }

  private resolveTarget(target: string) {
    return this.elementAt(this.locate(target));
  }

  private async runFailureHook(target: string, type: 'click' | 'type', text: string | undefined, error: string): Promise<FlightRetry | undefined> {
    if (!this.failureHook) return undefined;
    const t0 = Date.now();
    try {
      const out = await this.failureHook({
        target,
        selector: (target.startsWith('@') ? this.actions.get(target)?.selector : undefined) || target,
        type,
        text,
        error,
        url: this.page.url,
        cookies: this.page.fetcher.cookieJar.list(),
      });
      if (!out) return undefined;
      return { engine: 'chrome', success: out.success, error: out.error, durationMs: Date.now() - t0 };
    } catch (e: any) {
      return { engine: 'chrome', success: false, error: String(e?.message || e), durationMs: Date.now() - t0 };
    }
  }

  // Self-contained HTML+CSS copy of the current page (see MemoraPage.captureDomSnapshot)
  public async captureDomSnapshot(): Promise<FlightDomSnapshot> {
    return this.page.captureDomSnapshot();
  }

  // Action map of the current page for the Flight Recorder (does not move the diff() baseline)
  private traceView(): { actionMapText?: string } {
    try {
      return { actionMapText: this.page.peekSemanticSnapshot({ maxActions: 50, compactSelectors: true }).actionMapText };
    } catch {
      return {};
    }
  }

  // memora_screenshot on the native engine: the page rendered by the installed Chrome/Edge
  public async screenshot(options: ScreenshotOptions = {}): Promise<Buffer> {
    return this.page.screenshot({ format: options.format, quality: options.quality, fullPage: options.fullPage, clip: options.clip, element: options.target ? (this.resolveTarget(options.target) ?? options.target) : undefined });
  }

  // Called on every failed act() (after the snapshot): e.g. createChromeRetryHook() to retry in real Chrome
  public setFailureHook(hook: ActFailureHook | null): void {
    this.failureHook = hook;
  }

  public enableRecording(name?: string, options: { traceDir?: string } = {}): FlightSession {
    if (options.traceDir) this.recorder = new FlightRecorder({ traceDir: options.traceDir });
    this.recorder ??= new FlightRecorder();
    this.recorder.redact = (t) => this.network.redact(t);
    return this.recorder.startSession(this.page.url || 'about:blank', name);
  }

  public stopRecording(): FlightSession | null {
    return this.recorder?.active ? this.recorder.endSession() : null;
  }

  public getFlightRecorder(): FlightRecorder {
    return (this.recorder ??= new FlightRecorder());
  }

  // Tag, type attribute and form membership of an action target (firewall: is this click a form submit?)
  public async describeTarget(target: string): Promise<{ tag: string; type: string | null; inForm: boolean } | null> {
    let el;
    let page = this.page;
    try {
      const loc = this.locate(target);
      page = loc.page;
      el = this.elementAt(loc);
    } catch {
      return null;
    }
    if (!el) return null;
    return { tag: el.localName.toLowerCase(), type: getAttr(el, 'type'), inForm: !!page.formOwner(el) };
  }

  public async inspect(): Promise<SemanticPageSnapshot> {
    return this.getSemanticSnapshot();
  }

  public async extract(selector: string, attribute?: string, limit: number = 50): Promise<any[]> {
    return this.page.extract(selector, attribute, limit);
  }

  public async storage(storageType: 'local' | 'session', action: string, key?: string, value?: string): Promise<string> {
    const store = storageType === 'session' ? this.page.sandbox.sessionStorage : this.page.sandbox.localStorage;
    switch (action) {
      case 'get':
        return store.getItem(key || '') ?? `Key "${key}" not found`;
      case 'set':
        if (!key || value === undefined) throw new Error('Key and value required');
        store.setItem(key, value);
        return `Set ${storageType}Storage["${key}"] = "${value}"`;
      case 'remove':
        if (!key) throw new Error('Key required');
        store.removeItem(key);
        return `Removed "${key}" from ${storageType}Storage`;
      case 'clear':
        store.clear();
        return `Cleared ${storageType}Storage`;
      case 'list': {
        const out = store.dump();
        return JSON.stringify(out, null, 2);
      }
      default:
        throw new Error(`Unknown storage action: ${action}`);
    }
  }

  public async cookies(action: string, name?: string, value?: string): Promise<string> {
    switch (action) {
      case 'list': {
        // Cookies the current site receives
        const dump = this.page.fetcher.dumpCookies(/^https?:/.test(this.page.url) ? this.page.url : undefined);
        return JSON.stringify(dump, null, 2);
      }
      case 'set': {
        if (!name || value === undefined) throw new Error('Cookie name and value required');
        this.page.fetcher.setCookie(name, value, /^https?:/.test(this.page.url) ? this.page.url : undefined);
        return `Cookie "${name}" set for ${/^https?:/.test(this.page.url) ? new URL(this.page.url).host : 'every site'}`;
      }
      case 'clear': {
        this.page.fetcher.clearCookies();
        return 'All cookies cleared';
      }
      default:
        throw new Error(`Cookie action "${action}" not supported`);
    }
  }

  public getLogs(clear: boolean = false): Array<{ type: string; text: string; timestamp: number }> {
    const logs = this.page.getLogs();
    if (clear) this.page.clearLogs();
    return logs;
  }

  public async reload(): Promise<{ status: number; url: string }> {
    return await this.page.reload();
  }

  public async html(selector?: string): Promise<string> {
    if (selector) {
      const el = this.page.querySelector(selector);
      if (!el) return `Element "${selector}" not found.`;
      return el.outerHTML;
    }
    return this.page.content();
  }

  // Runs code in the page; awaits a returned promise (10 s) and returns a plain, JSON-safe value.
  // Thrown errors and rejections propagate as errors.
  public async evaluate(code: string, promiseTimeoutMs: number = 10000): Promise<any> {
    let value = this.page.sandbox.evaluateRaw(code, 5000);
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for the promise')), promiseTimeoutMs);
      });
      try {
        value = await Promise.race([this.page.sandbox.settled(value), timeout]);
      } catch (err: any) {
        throw err instanceof Error ? err : new Error(err?.message || String(err));
      } finally {
        clearTimeout(timer);
      }
    }
    return toPlainValue(value);
  }

  public async getStructuredData(): Promise<StructuredPageData> {
    return this.page.getStructuredData();
  }

  public async extractSchema(schema?: any): Promise<any> {
    return this.page.extractSchema(schema);
  }

  public async fork(): Promise<string> {
    const forked = this.page.fork();
    this.adoptTab(forked);
    this.activate(forked);
    return `Forked tab created! Switched active context to cloned tab at ${this.page.url}`;
  }

  public async saveSession(filePath: string): Promise<void> {
    this.page.saveSession(filePath);
  }

  public async loadSession(filePath: string): Promise<void> {
    this.page.loadSession(filePath);
  }

  public async waitForSelector(
    selector: string,
    options: { timeoutMs?: number; state?: 'attached' | 'visible' } = {}
  ): Promise<any> {
    return await this.page.waitForSelector(selector, options);
  }

  public async waitForFunction(
    fn: string | (() => boolean),
    options: { timeoutMs?: number; pollIntervalMs?: number } = {}
  ): Promise<boolean> {
    return await this.page.waitForFunction(fn, options);
  }

  public async settleOnDOMMutation(options: { quietPeriodMs?: number; timeoutMs?: number } = {}): Promise<boolean> {
    return await this.page.settleOnDOMMutation(options);
  }

  public async close(): Promise<void> {
    for (const page of this.tabs.values()) page.close();
    this.tabs.clear();
    this.browser.close();
  }
}

// A handler the action triggered may have asked for a navigation (form.submit() in onchange, location
// assignment): it starts after the current task, so give it that turn and wait for it to load
async function settleScriptNavigation(page: MemoraPage): Promise<void> {
  await new Promise<void>((r) => setImmediate(r));
  if (page.autoNavigation) await page.autoNavigation;
  if (page.currentNavigation) await page.currentNavigation.catch(() => {});
}

// Then the work the action started (a lazy route's script, an API call) and what it draws, so the reply
// shows the page after the action. `running`: requests already open before it (long polling), not waited for.
async function settleAction(page: MemoraPage, running: number): Promise<void> {
  await settleScriptNavigation(page);
  const deadline = Date.now() + ACTION_SETTLE_MS;
  if (running === 0) await page.waitForIdle(ACTION_SETTLE_MS);
  else while (page.pendingFetches() > running && Date.now() < deadline) await new Promise<void>((r) => setTimeout(r, 20));
  await settleScriptNavigation(page);
}
const ACTION_SETTLE_MS = 5000;

// Page value -> JSON-safe value: undefined -> "undefined", functions and DOM nodes -> short strings
function toPlainValue(val: any, depth = 0, seen: WeakSet<object> = new WeakSet()): any {
  if (val === undefined) return depth === 0 ? 'undefined' : null;
  if (val === null) return null;
  const t = typeof val;
  if (t === 'string' || t === 'boolean') return val;
  if (t === 'number') return Number.isFinite(val) ? val : String(val);
  if (t === 'bigint') return `${val}n`;
  if (t === 'symbol') return val.toString();
  if (t === 'function') return `[Function${val.name ? ` ${val.name}` : ''}]`;
  if (typeof val.nodeType === 'number' && typeof val.nodeName === 'string') {
    if (val.nodeType === 1) {
      const id = val.getAttribute?.('id');
      return `<${String(val.localName).toLowerCase()}${id ? `#${id}` : ''}>`;
    }
    return `[${val.nodeName}]`;
  }
  if (seen.has(val)) return '[Circular]';
  if (depth >= 8) return '[Object]';
  seen.add(val);
  try {
    if (Array.isArray(val)) return val.slice(0, 1000).map(v => toPlainValue(v, depth + 1, seen));
    if (val instanceof Error || (typeof val.message === 'string' && typeof val.stack === 'string')) return `${val.name || 'Error'}: ${val.message}`;
    if (typeof val.toJSON === 'function') {
      try { return toPlainValue(val.toJSON(), depth + 1, seen); } catch { /* fall through */ }
    }
    const out: Record<string, any> = {};
    for (const key of Object.keys(val).slice(0, 1000)) {
      let v: any;
      try { v = val[key]; } catch { continue; }
      if (v === undefined) continue;
      out[key] = toPlainValue(v, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(val);
  }
}

