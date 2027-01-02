export * from '../distiller/structured-data.js';
import type { DomainPolicy } from '../firewall/domains.js';
import type { StoredCookie } from '../network/cookie-jar.js';

export interface NodeAttribute {
  name: string;
  value: string;
}

// Standard DOM numeric node types: ELEMENT_NODE, TEXT_NODE, COMMENT_NODE, DOCUMENT_NODE
export type NodeType = 1 | 2 | 3 | 4 | 7 | 8 | 9 | 10 | 11;

export interface BoundingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InteractiveElement {
  actionId: string; // e.g. "@1", "@2"
  // Frame the element is in ("f1", "f2"...; absent for the top document)
  frame?: string;
  // id attribute (element fingerprint for stable ids and action replay)
  domId?: string;
  tag: string;
  role: string;
  text: string;
  name?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  href?: string;
  selector: string;
  isClickable: boolean;
  isInput: boolean;
  disabled: boolean;
  checked?: boolean;
  expanded?: boolean;
  selected?: boolean;
  // `value` is text the user typed: not printed in action maps or diff summaries (passwords have no value at all)
  valueHidden?: boolean;
  // A text field that currently has content
  filled?: boolean;
}

export interface SnapshotOptions {
  focusSelector?: string;
  excludeSelectors?: string[];
  filterHidden?: boolean;
  maxActions?: number;
  compactSelectors?: boolean;
  // Only the action map: no Markdown content
  interactiveOnly?: boolean;
  // Elements nested deeper than this below the snapshot root are left out (actions and content)
  maxDepth?: number;
  // Shorter action map lines (no placeholders, hrefs or values)
  compact?: boolean;
}

export interface SemanticPageSnapshot {
  url: string;
  title: string;
  tokenEstimate: number;
  interactiveCount: number;
  actions: InteractiveElement[];
  actionMapText: string;
  markdown: string;
  // Changes when the page shows a new document (navigation): action ids restart, deltas compare within one key
  documentKey?: string;
  // Iframes of the page (both engines)
  frames?: FrameInfo[];
}

export interface FrameInfo {
  id: string;          // "f1", "f2"...
  url: string;
  name: string;
  parent: string | null; // parent frame id (null: the top document)
  crossOrigin: boolean;
  // Why the frame has no content (refused by the firewall, failed to load, ...)
  error?: string;
}

export interface PageDiff {
  urlChanged: boolean;
  previousUrl: string;
  currentUrl: string;
  titleChanged: boolean;
  previousTitle: string;
  currentTitle: string;
  addedActions: InteractiveElement[];
  removedActions: InteractiveElement[];
  mutatedActions: Array<{
    actionId: string;
    selector: string;
    role: string;
    text: string;
    changes: Record<string, { from: any; to: any }>;
  }>;
  summary: string;
}

export interface FormFillOptions {
  fields?: Record<string, string>; // target (actionId or selector) -> value
  submit?: string | boolean; // selector/actionId of button to click, or boolean to auto-submit form
  submitActionId?: string; // alias for submit (backward compatibility)
  steps?: FormFillOptions[]; // sequence of form steps
}

export type FormStep = FormFillOptions;

export interface FormFillResult {
  success: boolean;
  filled: string[];
  skipped: string[];
  fieldsFilled: number;
  submitted: boolean;
  url: string;
  title: string;
}

export interface SessionData {
  version: 1;
  createdAt: string;
  url: string;
  cookies: Record<string, string>;
  // 0.2.0+: every cookie with its site, path and expiry (`cookies` keeps the current site's values for older readers)
  cookieList?: StoredCookie[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

export interface PageState {
  url: string;
  html: string;
  cookies: Record<string, string>;
  cookieList?: StoredCookie[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

export interface CDPRequest {
  id: number;
  method: string;
  params?: Record<string, any>;
  sessionId?: string;
}

export interface CDPResponse {
  id: number;
  result?: Record<string, any>;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
  sessionId?: string;
}

export interface CDPEvent {
  method: string;
  params: Record<string, any>;
  sessionId?: string;
}

export interface NetworkOptions {
  // Proxy URL: http://, https://, socks5:// (credentials allowed as user:pass@host)
  proxy?: string;
  // Sent as "Proxy-Authorization: Bearer <token>"
  proxyBearerToken?: string;
  // Hosts that bypass the proxy, e.g. ["localhost", ".internal.corp", "10.0.0.5"]
  noProxy?: string[];
  // Fall back to HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY when no explicit proxy is set
  useEnvProxy?: boolean;
  // Extra headers added to every outgoing request
  headers?: Record<string, string>;
  userAgent?: string;
  timeoutMs?: number;
  // Native engine: what navigations wait for unless page.goto() says otherwise (default 'load', see NavigateOptions)
  waitUntil?: 'load' | 'ready' | 'domcontentloaded' | 'commit';
  // Skip TLS certificate verification (self-signed staging certs, MITM proxies)
  insecureTls?: boolean;
  // Check every request against the target origin's robots.txt (RFC 9309) and block disallowed ones
  obeyRobots?: boolean;
  // Product token matched against robots.txt User-agent lines (default "MemoraBrowser")
  robotsAgent?: string;
  // Seconds to pause requests to a host after a blocking challenge or 429 (default 60, 0 disables).
  // A Retry-After header from the site takes precedence.
  challengeCooldownSec?: number;
  // What navigation does on a blocking challenge (interstitial, block page, 429):
  // 'report' (default) loads it and exposes the signal; 'stop' throws ChallengeDetectedError
  onChallenge?: 'report' | 'stop';
  // Firewall domain rules, enforced on every request in the network layer (navigations, redirects,
  // clicks, form posts; subresources only against the block list). Set by PromptFirewall.applyToNetwork
  // or the --allow-domain / --block-domain / --block-sensitive-domains flags.
  domainPolicy?: DomainPolicy;
  // Chrome engine: let pages download files (default true, Playwright's default). The firewall sets false.
  acceptDownloads?: boolean;
  // Memory optimization (Level 2 & Level 3)
  lowMemory?: boolean;
  blockMedia?: boolean;
  blockImages?: boolean;
  stripMode?: 'none' | 'invisible' | 'all';
  // Native engine: largest response body in megabytes, after decompression (default 100, 0: no limit)
  maxResponseMb?: number;
  // Native engine: load the page's stylesheets, to know what they hide (default true)
  loadStylesheets?: boolean;
  // Native engine: let pages register service workers (default true)
  serviceWorkers?: boolean;
  // Native engine: the rules between sites that browsers enforce: CORS for what page code requests, and SameSite for
  // cookies (default true). False lets every page read every site with the cookies of the session. Chrome has its own
  cors?: boolean;
  // Let top-level navigations open local and browser-internal URLs (file:, chrome:, view-source:...).
  // Off by default: an agent reading local files is a data leak (--allow-file-urls)
  allowFileUrls?: boolean;
  // Web Bot Auth (RFC 9421 HTTP message signatures, src/auth/web-bot-auth.ts): returns the
  // Signature-Agent / Signature-Input / Signature headers for a request whose other headers are final.
  // Both engines call it for every request that leaves the browser (each redirect hop, subresources,
  // iframes, page fetch()).
  requestSigner?: (req: { method: string; url: string; headers: Record<string, string> }) => Record<string, string>;
  // Called for every HTTP 402 the engines receive (x402 / pay per crawl quotes, src/payments/)
  onResponse?: (r: { url: string; status: number; headers: Record<string, string>; body?: string }) => void;
}

export interface BrowserOptions {
  port?: number;
  host?: string;
  stealth?: boolean;
  userAgent?: string;
  viewport?: { width: number; height: number };
  timeout?: number;
  network?: NetworkOptions;
  engine?: 'native' | 'chrome' | 'auto';
  apiKey?: string;
  unixSocket?: string;
  lowMemory?: boolean;
  blockMedia?: boolean;
  blockImages?: boolean;
  stripMode?: 'none' | 'invisible' | 'all';
  maxPages?: number;
  recycleAfter?: number;
  // No new pages while the process uses more memory than this; idle ones are closed
  maxMemoryMb?: number;
  // HTTP sessions (POST /orbis/sessions): how many, and how long one may be unused (0: forever)
  maxSessions?: number;
  sessionIdleTimeoutMs?: number;
  idleTimeoutSec?: number;
}


export interface SmartWaitOptions {
  networkIdleMs?: number;
  mutationQuietMs?: number;
  checkHydration?: boolean;
  timeoutMs?: number;
}

export interface SmartWaitResult {
  settled: boolean;
  networkIdle: boolean;
  hydrated: boolean;
  mutationsQuiet: boolean;
  elapsedMs: number;
  frameworkDetected?: string;
  reason?: string;
}

export interface VisualElementBox {
  id: string;
  tag: string;
  role: string;
  text: string;
  selector?: string;
  box: { x: number; y: number; width: number; height: number };
  center: { x: number; y: number };
  confidence?: number;
}

export interface VisionSnapshot {
  imageBuffer: Buffer;
  mimeType: 'image/png' | 'image/webp' | 'image/jpeg';
  width: number;
  height: number;
  elements: VisualElementBox[];
  hasCanvas: boolean;
  base64DataUri: string;
}

export interface VisionOptions {
  format?: 'png' | 'webp' | 'jpeg';
  quality?: number;
  withOverlay?: boolean;
  maxElements?: number;
  clip?: { x: number; y: number; width: number; height: number };
}

export interface VaultProfileSummary {
  name: string;
  domain: string;
  url: string;
  createdAt: string;
  expiresAt?: number;
  isExpired: boolean;
}

export interface VaultProfile {
  name: string;
  domain: string;
  url: string;
  createdAt: string;
  expiresAt?: number;
  session: SessionData;
}
