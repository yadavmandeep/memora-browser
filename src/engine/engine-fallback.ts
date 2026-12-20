// Automatic engine choice (--engine auto): pages load in the native engine first; when the result is an
// unrendered app shell, a JS challenge, or a 403/429 behind a challenge, the server repeats the
// navigation in Chrome and remembers per registrable domain which engine worked
// (.orbis/engine-cache.json), so the next visit goes straight to it.
// The shell check is structural only (text volume, empty mount nodes, script weight, <noscript>
// content): pages are in any language, so no word lists.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { outputRoot } from './output-paths.js';
import type { ChallengeSignal } from '../challenge/detector.js';

export type EngineName = 'native' | 'chrome';

export interface PageSignals {
  textLength: number;      // visible text characters in <body> (scripts, styles, templates excluded)
  elementCount: number;    // elements in <body>
  scriptCount: number;     // <script> elements in the document
  scriptBytes: number;     // inline script characters
  emptyMounts: number;     // body-level containers with no content at all (where a client app would render)
  noscriptText: number;    // characters of <noscript> content
}

const NON_VISIBLE = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title']);
// Recursion guard for pathological documents (not a content limit)
const MAX_DEPTH = 1024;

export function collectPageSignals(doc: any): PageSignals {
  const s: PageSignals = { textLength: 0, elementCount: 0, scriptCount: 0, scriptBytes: 0, emptyMounts: 0, noscriptText: 0 };
  const root = doc?.documentElement ?? doc;
  const body = doc?.body ?? null;
  const textOf = (n: any): string => String(n?.textContent ?? '');
  const walk = (n: any, inBody: boolean, depth: number) => {
    if (!n || depth > MAX_DEPTH) return;
    for (const c of n.childNodes || []) {
      if (c.nodeType === 3) {
        if (inBody) s.textLength += textOf(c).replace(/\s+/g, ' ').trim().length;
        continue;
      }
      if (c.nodeType !== 1) continue;
      const tag = String(c.localName || c.tagName || '').toLowerCase();
      const nowInBody = inBody || c === body || tag === 'body';
      if (nowInBody && tag !== 'body') s.elementCount++;
      if (tag === 'script') {
        s.scriptCount++;
        s.scriptBytes += textOf(c).length;
        continue;
      }
      if (tag === 'noscript') {
        s.noscriptText += textOf(c).replace(/\s+/g, ' ').trim().length;
        continue;
      }
      if (NON_VISIBLE.has(tag)) continue;
      walk(c, nowInBody, depth + 1);
    }
  };
  walk(root, false, 0);
  // Direct children of <body> that are plain containers with nothing inside: <div id="root"></div>
  for (const c of body?.childNodes || []) {
    if (c.nodeType !== 1) continue;
    const tag = String(c.localName || c.tagName || '').toLowerCase();
    if (NON_VISIBLE.has(tag) || tag === 'iframe' || tag === 'img' || tag === 'svg' || tag === 'canvas' || tag === 'video') continue;
    const hasElements = (c.childNodes || []).some((x: any) => x.nodeType === 1);
    if (!hasElements && !textOf(c).trim()) s.emptyMounts++;
  }
  return s;
}

// A page whose content is rendered by scripts the native engine did not (fully) run: almost no text,
// plus a structural sign of a client-rendered app
export function looksLikeAppShell(s: PageSignals): string | null {
  if (s.textLength >= 200) return null;
  const reasons: string[] = [];
  if (s.emptyMounts > 0) reasons.push(`${s.emptyMounts} empty mount node(s)`);
  if (s.noscriptText > 0) reasons.push('content only in <noscript>');
  if (s.scriptCount > 0 && s.scriptCount >= s.elementCount - s.scriptCount) reasons.push(`script-heavy body (${s.scriptCount} scripts, ${s.elementCount} elements)`);
  if (s.scriptBytes > 0 && s.scriptBytes > s.textLength * 20) reasons.push(`${s.scriptBytes} chars of inline script vs ${s.textLength} of text`);
  return reasons.length ? `little visible text (${s.textLength} chars), ${reasons.join(', ')}` : null;
}

// Why a native load should be retried in Chrome (null: the native result is fine)
export function fallbackReason(status: number, challenge: ChallengeSignal | null, signals: PageSignals | null): string | null {
  if (challenge?.blocking) return `${challenge.kind} challenge (${challenge.vendor})`;
  if ((status === 403 || status === 429) && challenge) return `HTTP ${status} with a ${challenge.kind} signal (${challenge.vendor})`;
  if (signals && status >= 200 && status < 400) {
    const shell = looksLikeAppShell(signals);
    if (shell) return `app shell: ${shell}`;
  }
  return null;
}

// Registrable domain ("eTLD+1") without a suffix list: the last two labels, or three when the last two
// look like a country-code second level ("example.co.uk"). IPs and single-label hosts keep host:port.
export function registrableDomain(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (/^[\d.]+$/.test(host) || host.includes(':') || !host.includes('.')) return u.port ? `${host}:${u.port}` : host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  const take = tld.length === 2 && sld.length <= 3 ? 3 : 2;
  return labels.slice(-take).join('.');
}

export interface EngineCacheEntry {
  engine: EngineName;
  reason: string;
  updatedAt: string;
  visits: number;
}

export class EngineCache {
  private entries: Record<string, EngineCacheEntry> = {};
  private loaded = false;

  constructor(private readonly file: string = path.join(outputRoot(), 'engine-cache.json')) {}

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data && typeof data === 'object' && data.domains && typeof data.domains === 'object') this.entries = data.domains;
    } catch { /* no cache yet, or unreadable: start empty */ }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ version: 1, domains: this.entries }, null, 2));
    } catch { /* a read-only output folder must not break browsing */ }
  }

  public get(domain: string | null): EngineCacheEntry | null {
    if (!domain) return null;
    this.load();
    return this.entries[domain] ?? null;
  }

  public set(domain: string | null, engine: EngineName, reason: string): void {
    if (!domain) return;
    this.load();
    const prev = this.entries[domain];
    this.entries[domain] = { engine, reason, updatedAt: new Date().toISOString(), visits: (prev?.engine === engine ? prev.visits : 0) + 1 };
    this.save();
  }

  public all(): Record<string, EngineCacheEntry> {
    this.load();
    return { ...this.entries };
  }

  public get path(): string {
    return this.file;
  }
}
