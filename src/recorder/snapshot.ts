import { parseHTML } from '../dom/parser.js';
import { MemoraElement } from '../dom/node.js';
import type { FlightDomSnapshot } from './types.js';

export const DEFAULT_SNAPSHOT_MAX_BYTES = 2 * 1024 * 1024;

export interface SnapshotStylesheet {
  // Absolute URL of the <link rel=stylesheet> this CSS replaces (null: CSS not tied to a link)
  href: string | null;
  css: string;
}

// Rewrites relative url(...) in a stylesheet against the sheet's own URL (it moves into the page)
export function absolutizeCssUrls(css: string, sheetUrl: string): string {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (whole, q, ref) => {
    if (/^(data:|https?:|blob:|#)/i.test(ref)) return whole;
    try {
      return `url(${q}${new URL(ref, sheetUrl).toString()}${q})`;
    } catch {
      return whole;
    }
  });
}

function walk(el: MemoraElement, fn: (e: MemoraElement) => void): void {
  fn(el);
  for (const c of [...el.childNodes]) if (c instanceof MemoraElement) walk(c, fn);
}

// Builds a replay-safe, self-contained copy of a page: no script can run when it is opened
export function buildDomSnapshot(opts: {
  html: string;
  url: string;
  stylesheets?: SnapshotStylesheet[];
  maxBytes?: number;
}): FlightDomSnapshot {
  const doc = parseHTML(opts.html);
  const sheets = new Map<string, string>();
  const unlinked: string[] = [];
  for (const s of opts.stylesheets || []) {
    if (s.href) sheets.set(s.href, s.css);
    else unlinked.push(s.css);
  }

  let inlined = 0;
  const root = doc.querySelector('html');
  const toRemove: MemoraElement[] = [];
  if (root) {
    walk(root, (el) => {
      const tag = el.localName;
      if (tag === 'script' || tag === 'noscript' || (tag === 'meta' && /refresh/i.test(el.getAttribute('http-equiv') || ''))) {
        toRemove.push(el);
        return;
      }
      for (const name of el.getAttributeNames()) {
        const value = el.getAttribute(name) || '';
        if (/^on/i.test(name)) el.removeAttribute(name);
        else if (/^(href|src|action|formaction|xlink:href)$/i.test(name) && /^\s*javascript:/i.test(value)) el.removeAttribute(name);
      }
      if (tag === 'link' && /(^|\s)stylesheet(\s|$)/i.test(el.getAttribute('rel') || '')) {
        let abs = '';
        try { abs = new URL(el.getAttribute('href') || '', opts.url).toString(); } catch {}
        const css = sheets.get(abs);
        if (css !== undefined) {
          const style = doc.createElement('style');
          style.setAttribute('data-orbis-inlined', abs);
          style.textContent = absolutizeCssUrls(css, abs);
          el.parentNode?.insertBefore(style, el);
          toRemove.push(el);
          inlined++;
        }
      }
    });
  }
  for (const el of toRemove) el.parentNode?.removeChild(el);

  const head = doc.querySelector('head');
  if (head) {
    const base = doc.createElement('base');
    base.setAttribute('href', /^https?:/i.test(opts.url) ? opts.url : 'about:blank');
    head.insertBefore(base, head.childNodes[0] ?? null);
    for (const css of unlinked) {
      const style = doc.createElement('style');
      style.setAttribute('data-orbis-inlined', 'cssom');
      style.textContent = css;
      head.appendChild(style);
      inlined++;
    }
  }

  let html = `<!DOCTYPE html>${doc.innerHTML}`;
  const max = opts.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;
  const fullBytes = Buffer.byteLength(html, 'utf8');
  let truncated = false;
  if (fullBytes > max) {
    html = Buffer.from(html, 'utf8').subarray(0, max).toString('utf8') + '\n<!-- orbis: snapshot truncated -->';
    truncated = true;
  }
  return {
    html,
    url: opts.url,
    capturedAt: new Date().toISOString(),
    bytes: Buffer.byteLength(html, 'utf8'),
    truncated,
    inlinedStylesheets: inlined,
  };
}

// Absolute URLs of a page's <link rel=stylesheet> elements, in document order
export function linkedStylesheetUrls(html: string, pageUrl: string, limit = 8): string[] {
  const doc = parseHTML(html);
  const out: string[] = [];
  for (const el of doc.querySelectorAll('link')) {
    if (!/(^|\s)stylesheet(\s|$)/i.test(el.getAttribute('rel') || '')) continue;
    try {
      const abs = new URL(el.getAttribute('href') || '', pageUrl).toString();
      if (/^https?:/i.test(abs) && !out.includes(abs)) out.push(abs);
    } catch {}
    if (out.length >= limit) break;
  }
  return out;
}
