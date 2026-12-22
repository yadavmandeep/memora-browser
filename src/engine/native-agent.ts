import { getAttr, hasAttr } from '../dom/node.js';
// Waits, downloads and PDF output for NativeEngineAdapter (EngineAgentAPI on the native engine)
import path from 'node:path';
import type { MemoraElement } from '../dom/node.js';
import type { MemoraPage } from './page.js';
import type { WaitSpec, WaitResult, DownloadOptions, DownloadResult, PdfOptions, PdfResult } from './agent-api.js';
import { computedStyle, isElementRendered } from '../cdp/dom-compat.js';
import { collectFormData } from '../dom/form-data.js';
import { resolveOutputDir, resolveOutputFile, freePath, writeNew } from './output-paths.js';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const POLL_MS = 50;

// ── wait ───────────────────────────────────────────────────────────────────────────────────────

function isVisible(el: MemoraElement): boolean {
  if (!isElementRendered(el)) return false;
  for (let cur: MemoraElement | null = el; cur && cur.nodeType === 1; cur = cur.parentNode) {
    const style = computedStyle(cur);
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
  }
  return true;
}

// Text a person sees: rendered text nodes (no <script>/<style>/hidden subtrees)
export function visibleText(page: MemoraPage): string {
  const out: string[] = [];
  const walk = (node: any) => {
    for (const child of node.childNodes || []) {
      if (child.nodeType === 3) out.push(child.data);
      else if (child.nodeType === 1 && computedStyle(child).display !== 'none') walk(child);
    }
  };
  const root: any = (page.document as any).body || page.document.documentElement || page.document;
  if (root && (root.nodeType !== 1 || computedStyle(root).display !== 'none')) walk(root);
  return out.join(' ').replace(/\s+/g, ' ');
}

// "/regex/flags", a glob with *, or a substring
export function urlMatcher(pattern: string): (url: string) => boolean {
  const re = /^\/(.+)\/([a-z]*)$/s.exec(pattern);
  if (re) {
    const rx = new RegExp(re[1], re[2]);
    return (u) => rx.test(u);
  }
  if (pattern.includes('*')) {
    const rx = new RegExp('^' + pattern.split(/(\*\*|\*)/).map(part =>
      part === '**' || part === '*' ? '.*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('') + '$');
    return (u) => rx.test(u);
  }
  return (u) => u.includes(pattern);
}

// Polls check() until it returns a detail string (done) or the deadline passes
async function poll(deadline: number, check: () => string | null | Promise<string | null>): Promise<string | null> {
  for (;;) {
    const done = await check();
    if (done !== null) return done;
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await sleep(Math.min(POLL_MS, left));
  }
}

function truthy(page: MemoraPage, expr: string): { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }> {
  try {
    const v = page.sandbox.evaluateRaw(expr, 5000);
    if (v !== null && (typeof v === 'object' || typeof v === 'function') && typeof v.then === 'function') {
      return Promise.resolve(v).then(r => ({ ok: !!r }), e => ({ ok: false, error: String(e?.message || e) }));
    }
    return { ok: !!v };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// getPage: the page may be replaced while waiting (the agent's active tab), so read it each poll
export async function waitFor(getPage: () => MemoraPage, spec: WaitSpec): Promise<WaitResult> {
  const start = Date.now();
  const timeoutMs = spec.timeoutMs ?? 30000;
  const deadline = start + timeoutMs;
  const value = spec.value ?? '';
  const result = (ok: boolean, detail: string): WaitResult => ({ ok, elapsedMs: Date.now() - start, detail });
  const timedOut = (what: string, extra = '') => result(false, `Timeout ${timeoutMs}ms exceeded waiting for ${what}${extra}`);

  switch (spec.kind) {
    case 'time': {
      const ms = Number(spec.value ?? spec.timeoutMs ?? 0);
      if (!Number.isFinite(ms) || ms < 0) return result(false, `Invalid time "${spec.value}"`);
      await sleep(ms);
      return result(true, `waited ${ms}ms`);
    }
    case 'selector': {
      if (!value) return result(false, 'selector wait needs a value');
      const state = spec.state ?? 'visible';
      const done = await poll(deadline, () => {
        let el: MemoraElement | null = null;
        try { el = getPage().resolveElement(value); } catch { el = null; }
        switch (state) {
          case 'attached': return el ? `"${value}" is attached` : null;
          case 'detached': return el ? null : `"${value}" is detached`;
          case 'visible': return el && isVisible(el) ? `"${value}" is visible` : null;
          case 'hidden': return !el || !isVisible(el) ? `"${value}" is hidden` : null;
        }
      });
      return done !== null ? result(true, done) : timedOut(`selector "${value}" to be ${state}`);
    }
    case 'text': {
      if (!value) return result(false, 'text wait needs a value');
      const done = await poll(deadline, () => (visibleText(getPage()).includes(value) ? `text "${value}" is visible` : null));
      return done !== null ? result(true, done) : timedOut(`text "${value}"`);
    }
    case 'url': {
      if (!value) return result(false, 'url wait needs a value');
      let match: (u: string) => boolean;
      try { match = urlMatcher(value); } catch (e: any) { return result(false, `Invalid URL pattern: ${e.message}`); }
      const done = await poll(deadline, () => (match(getPage().url) ? `URL is ${getPage().url}` : null));
      return done !== null ? result(true, done) : timedOut(`URL matching "${value}"`, ` (current: ${getPage().url})`);
    }
    case 'function': {
      if (!value) return result(false, 'function wait needs a JS expression');
      let lastError = '';
      const done = await poll(deadline, async () => {
        const r = await truthy(getPage(), value);
        if (r.error) lastError = r.error;
        return r.ok ? 'expression is truthy' : null;
      });
      return done !== null ? result(true, done) : timedOut(`${value} to be truthy`, lastError ? ` (last error: ${lastError})` : '');
    }
    case 'load': {
      const state = value || 'load';
      if (state !== 'load' && state !== 'domcontentloaded' && state !== 'networkidle') return result(false, `Unknown load state "${state}" (load, domcontentloaded, networkidle)`);
      // The current navigation (goto() parses, runs scripts and settles before it resolves)
      for (;;) {
        const nav = getPage().currentNavigation;
        if (!nav) break;
        const left = deadline - Date.now();
        if (left <= 0) return timedOut(`${state} of ${getPage().url}`);
        await Promise.race([nav.catch(() => {}), sleep(left)]);
      }
      if (state === 'domcontentloaded') return result(true, `domcontentloaded: ${getPage().url}`);
      if (state === 'load') {
        const left = deadline - Date.now();
        const idle = left > 0 ? await getPage().waitForIdle(left) : false;
        return idle ? result(true, `load: ${getPage().url}`) : timedOut(`load of ${getPage().url}`, ' (scripts still have pending work)');
      }
      // networkidle: no request in flight for 500 ms
      let quietSince = Date.now();
      const done = await poll(deadline, () => {
        const page = getPage();
        const busy = !!page.currentNavigation || page.pendingFetches() > 0;
        if (busy) quietSince = Date.now();
        return Date.now() - quietSince >= 500 ? `networkidle: ${page.url}` : null;
      });
      return done !== null ? result(true, done) : timedOut(`networkidle of ${getPage().url}`);
    }
    default:
      return result(false, `Unknown wait kind "${(spec as any).kind}"`);
  }
}

// ── download ───────────────────────────────────────────────────────────────────────────────────

// Windows-safe file name (no path separators, reserved characters or names)
export function safeFileName(name: string): string {
  let n = name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  return n || 'download';
}

// RFC 6266: filename* (RFC 5987, percent-encoded with charset) wins over filename
export function filenameFromDisposition(header: string | undefined): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  if (star) {
    const enc = star[2].trim().replace(/^"|"$/g, '');
    const charset = star[1].trim().toLowerCase();
    try {
      return charset === 'iso-8859-1' || charset === 'latin1'
        ? enc.replace(/%([0-9a-f]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
        : decodeURIComponent(enc);
    } catch { /* malformed: fall back to filename= */ }
  }
  const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quoted) return quoted[1].replace(/\\(.)/g, '$1');
  const bare = /filename\s*=\s*([^;]+)/i.exec(header);
  return bare ? bare[1].trim() : null;
}

function filenameFromUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : u.hostname || null;
  } catch {
    return null;
  }
}

interface DownloadRequest { url: string; method?: string; body?: string; headers?: Record<string, string>; suggested?: string | null }

// What clicking the element would download: a link's href (download attribute = suggested name),
// or the submission of the form it belongs to
function requestForTarget(page: MemoraPage, el: MemoraElement): DownloadRequest {
  const closest = (test: (e: MemoraElement) => boolean) => {
    for (let cur: MemoraElement | null = el; cur && cur.nodeType === 1; cur = cur.parentNode) if (test(cur)) return cur;
    return null;
  };
  const link = closest(e => (e.localName === 'a' || e.localName === 'area') && hasAttr(e, 'href'));
  if (link) {
    const href = getAttr(link, 'href')!;
    if (/^javascript:/i.test(href.trim())) throw new Error('The link runs JavaScript instead of pointing at a file; click it with act() instead');
    const dl = getAttr(link, 'download');
    return { url: new URL(href, page.url).toString(), suggested: dl ? dl : null };
  }
  // Only what a click would submit: a submit button (or the form itself). A text field, select or plain
  // button inside a form submits nothing when clicked, so it must not post the form here either.
  const type = (getAttr(el, 'type') || '').toLowerCase();
  const isSubmitter = (el.localName === 'button' && (!type || type === 'submit')) || (el.localName === 'input' && (type === 'submit' || type === 'image'));
  const form = el.localName === 'form' ? el : isSubmitter ? page.formOwner(el) : null;
  if (form) {
    const submitter = el.localName === 'form' ? undefined : el;
    const method = (submitter?.getAttribute('formmethod') || getAttr(form, 'method') || 'get').toUpperCase();
    const action = new URL(submitter?.getAttribute('formaction') || getAttr(form, 'action') || page.url, page.url);
    const params = new URLSearchParams();
    for (const [name, value] of collectFormData(form, page.document, submitter)) params.append(name, typeof value === 'string' ? value : value.name);
    if (method === 'POST') {
      // Origin is the page's own (a cross-site post must look cross-site to the server)
      const origin = /^https?:/i.test(page.url) ? new URL(page.url).origin : 'null';
      return { url: action.toString(), method: 'POST', body: params.toString(), headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Origin': origin, 'Referer': page.url } };
    }
    action.search = params.toString();
    return { url: action.toString() };
  }
  const src = getAttr(el, 'src') || getAttr(el, 'data');
  if (src) return { url: new URL(src, page.url).toString() };
  throw new Error('The element is not a link, a form control, or an element with a src: nothing to download');
}

export async function download(page: MemoraPage, opts: DownloadOptions, resolve: (t: string) => MemoraElement | null): Promise<DownloadResult> {
  let req: DownloadRequest;
  if (opts.url) {
    req = { url: new URL(opts.url, /^https?:/i.test(page.url) ? page.url : undefined).toString() };
  } else if (opts.target) {
    const el = resolve(opts.target);
    if (!el) throw new Error(`Element "${opts.target}" not found`);
    req = requestForTarget(page, el);
  } else {
    throw new Error('download needs a url or a target');
  }
  if (!/^https?:/i.test(req.url)) throw new Error(`Cannot download ${req.url}: only http(s) URLs`);
  const headers = { ...(req.headers || {}) };
  if (/^https?:/i.test(page.url) && !headers['Referer']) headers['Referer'] = page.url;
  // Same fetcher as navigations: cookies, proxy, firewall domain rules, robots, offline emulation
  const resp = await page.fetcher.request(req.url, { method: req.method || 'GET', body: req.body, headers, timeoutMs: opts.timeoutMs ?? 60000, raw: true });
  if (resp.status >= 400) throw new Error(`Download failed: HTTP ${resp.status} ${resp.statusText} for ${resp.url}`);
  const bytes = resp.rawBody ?? new Uint8Array(Buffer.from(resp.body, 'utf8'));
  // Agent-chosen locations stay inside the output root (ORBIS_OUTPUT_DIR, default <cwd>/.orbis)
  const dir = resolveOutputDir(opts.dir, 'downloads');
  const name = safeFileName(opts.filename ?? filenameFromDisposition(resp.headers['content-disposition']) ?? req.suggested ?? filenameFromUrl(resp.url) ?? 'download');
  // never overwrites: " (1)", " (2)"... when the name is taken
  const file = writeNew(freePath(dir, name), bytes);
  return {
    path: file,
    filename: path.basename(file),
    bytes: bytes.byteLength,
    mimeType: (resp.headers['content-type'] || 'application/octet-stream').split(';')[0].trim(),
    url: resp.url,
  };
}

// ── pdf ────────────────────────────────────────────────────────────────────────────────────────

function defaultPdfName(url: string): string {
  let host = 'page';
  try { host = new URL(url).hostname || host; } catch { /* about:blank */ }
  return `${safeFileName(host)}-${Date.now()}.pdf`;
}

export async function pdf(page: MemoraPage, opts: PdfOptions = {}): Promise<PdfResult> {
  // Inside the output root, .pdf extension, never replacing an existing file
  const out = resolveOutputFile(opts.path, 'pdf', defaultPdfName(page.url), '.pdf');
  const original = page.getDocumentBytes();
  if (original && page.getDocumentExtraction()?.kind === 'pdf') {
    // The page is a PDF: its own bytes, unchanged
    const written = writeNew(out, original.bytes);
    return { path: written, bytes: original.bytes.byteLength, source: 'original' };
  }
  // Native has no layout/paint engine: the page's HTML+CSS snapshot is printed by the installed
  // Chrome/Edge (as screenshots are), JavaScript off
  const snapshot = await page.captureDomSnapshot();
  const { renderSnapshotPdf } = await import('./native-pdf.js');
  const bytes = await renderSnapshotPdf(snapshot.html, {
    format: opts.format,
    landscape: opts.landscape,
    printBackground: opts.printBackground,
    scale: opts.scale,
    viewport: page.emulation?.viewport ?? { width: 1280, height: 720 },
    allowRequest: (u) => page.fetcher.isAllowedSubresource(u),
  });
  if (!bytes) {
    throw new Error('Print to PDF is not available on the native engine without Google Chrome or Microsoft Edge installed (Orbis has no paint engine of its own; ORBIS_SCREENSHOTS=0 also disables it). Use the chrome engine (--engine chrome) for PDFs of HTML pages.');
  }
  const written = writeNew(out, bytes);
  return { path: written, bytes: bytes.byteLength, source: 'print' };
}
