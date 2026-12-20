// Shared contract for the agent-facing browser surface (actions, navigation, tabs, waits, dialogs,
// emulation, downloads, PDF). Both ChromeEngine and NativeEngineAdapter implement EngineAgentAPI;
// the MCP server and CLI only talk to engines through these types.

export type ActionType =
  | 'click' | 'dblclick' | 'rightclick'
  | 'type'   // set the field's text (existing behaviour)
  | 'fill'   // clear, then set the value
  | 'press'  // keyboard key or chord on the target (or the page when target is empty), e.g. "Enter", "Control+A"
  | 'hover' | 'focus'
  | 'select' // <select>: value or visible label, one or many
  | 'check' | 'uncheck'
  | 'scroll' // scroll the target into view, or the page/element by direction+amount
  | 'upload' // <input type=file>
  | 'drag';  // drag target onto opts.toTarget

export type KeyModifier = 'Alt' | 'Control' | 'Meta' | 'Shift';

export interface ActOptions {
  key?: string;                       // press
  value?: string | string[];          // select
  files?: string[];                   // upload (absolute or cwd-relative paths)
  toTarget?: string;                  // drag destination (same target syntax as target)
  modifiers?: KeyModifier[];          // click variants
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  direction?: 'up' | 'down' | 'left' | 'right'; // scroll
  amount?: number;                    // scroll pixels (default: one viewport)
}

export interface ActResult { success: boolean; url: string; title: string }

export interface TabInfo { id: string; url: string; title: string; active: boolean }

export type WaitKind = 'selector' | 'text' | 'url' | 'load' | 'function' | 'time';
export interface WaitSpec {
  kind: WaitKind;
  // selector: CSS selector or @id; text: substring of visible text; url: substring, glob (*) or /regex/;
  // load: 'load' | 'domcontentloaded' | 'networkidle'; function: JS expression that must become truthy;
  // time: milliseconds
  value?: string;
  state?: 'attached' | 'detached' | 'visible' | 'hidden'; // selector only (default visible)
  timeoutMs?: number; // default 30000
}
export interface WaitResult { ok: boolean; elapsedMs: number; detail: string }

export type DialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload';
export interface DialogPolicy { action: 'accept' | 'dismiss'; promptText?: string }
export interface DialogRecord { type: DialogType; message: string; defaultValue?: string; handled: 'accepted' | 'dismissed'; response?: string; url: string; timestamp: number }

export interface EmulationOptions {
  device?: string;                    // a Playwright device descriptor name, e.g. "iPhone 15", "Pixel 7"
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  userAgent?: string;
  locale?: string;                    // BCP 47, e.g. "de-DE"
  timezoneId?: string;                // IANA, e.g. "Asia/Kolkata"
  geolocation?: { latitude: number; longitude: number; accuracy?: number } | null; // null clears
  colorScheme?: 'light' | 'dark' | 'no-preference';
  reducedMotion?: 'reduce' | 'no-preference';
  offline?: boolean;
  extraHTTPHeaders?: Record<string, string>;
}
// What is in effect after the call (all fields resolved)
export interface EmulationState {
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  userAgent: string;
  locale: string;
  timezoneId: string;
  geolocation: { latitude: number; longitude: number; accuracy: number } | null;
  colorScheme: 'light' | 'dark' | 'no-preference';
  reducedMotion: 'reduce' | 'no-preference';
  offline: boolean;
}

export interface DownloadOptions {
  url?: string;        // fetch this URL with the page's cookies/session
  target?: string;     // or click this element and capture the download it starts
  dir?: string;        // default <cwd>/.orbis/downloads
  filename?: string;   // default: server-suggested name, else derived from the URL
  timeoutMs?: number;  // default 60000
}
export interface DownloadResult { path: string; filename: string; bytes: number; mimeType: string; url: string }

export interface PdfOptions {
  path?: string;       // default <cwd>/.orbis/pdf/<host>-<timestamp>.pdf
  format?: string;     // 'A4' | 'Letter' | ...
  landscape?: boolean;
  printBackground?: boolean;
  scale?: number;
}
export interface PdfResult { path: string; bytes: number; source: 'print' | 'original' }

export interface ScreenshotOptions {
  format?: 'png' | 'jpeg';
  quality?: number;
  fullPage?: boolean;
  target?: string;     // element (CSS selector or @id) to capture
  clip?: { x: number; y: number; width: number; height: number };
}

// Every engine implements this in addition to IMemoraEngine's existing methods.
export interface EngineAgentAPI {
  // Replaces the old act(target, 'click' | 'type', text)
  act(target: string, type: ActionType, text?: string, opts?: ActOptions): Promise<ActResult>;

  goBack(): Promise<{ url: string; moved: boolean }>;
  goForward(): Promise<{ url: string; moved: boolean }>;

  listTabs(): Promise<TabInfo[]>;
  newTab(url?: string): Promise<TabInfo>;
  switchTab(id: string): Promise<TabInfo>;
  closeTab(id?: string): Promise<TabInfo[]>; // id omitted: the active tab. Returns remaining tabs; never leaves zero (opens about:blank)

  wait(spec: WaitSpec): Promise<WaitResult>;

  setDialogPolicy(policy: DialogPolicy): void; // default { action: 'accept' }
  getDialogs(clear?: boolean): DialogRecord[];

  emulate(opts: EmulationOptions): Promise<EmulationState>;
  getEmulation(): EmulationState;

  download(opts: DownloadOptions): Promise<DownloadResult>;
  pdf(opts?: PdfOptions): Promise<PdfResult>;
  screenshot(opts?: ScreenshotOptions): Promise<Buffer>;

  // Optional (Phase 3 hooks, docs/PHASE3_INTEGRATION.md). Both engines implement them; callers check.
  // Source evaluated in every new document before its own scripts (all tabs, iframes and navigations)
  addInitScript?(source: string): Promise<void>;
  // act(target, 'fill', value) for a secret: the value is never recorded in traces, PII-masked, retried in
  // another engine, or kept in the network log (form posts that carry it are redacted)
  // origin: where the secret may be used; the engine checks the document that holds the field
  fillSecret?(target: string, value: string, origin?: string): Promise<ActResult>;
  // One top-level request with extra headers (not applied to subresources), loaded into the current tab
  requestWithHeaders?(url: string, headers: Record<string, string>): Promise<{ url: string; status: number; headers: Record<string, string>; body: string }>;
  // Firewall: while set, a form post / POST navigation started by the page is held and passed to the
  // guard; the guard throws to stop it (the request never leaves) and the running act() fails with that error
  setSubmitGuard?(guard: SubmitGuard | null): void;
}

export interface SubmitRequest { url: string; method: string }
export type SubmitGuard = (req: SubmitRequest) => Promise<void>;

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
