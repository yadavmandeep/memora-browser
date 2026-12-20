import { createHash } from 'node:crypto';

// Cross-site data-flow guard.
//
// Every piece of page text the agent is shown is remembered under the site it came from. Before an
// action sends text out of the agent (typing, form fills, eval code, storage/cookie writes, a URL's
// query, a search query), the outgoing values are compared with what was read on *other* sites. A
// match means text read on site A is about to reach site B: the firewall then asks the person (or
// refuses, per policy). This is the "read the inbox, paste it into the attacker's form" pattern behind
// the 2026 agent-browser data-theft reports.
//
// Matching is by characters, not words: any script or language works the same, and no word lists are
// used. A flow is reported when a run of at least `minLength` characters (after Unicode NFKC folding,
// lower-casing and whitespace collapsing) appears both in the outgoing value and in another site's text,
// and does not also appear on the destination site itself (text both sites show is not a leak from A).

export const MULTI_SITE = '*';

export interface DataFlowOptions {
  // Shortest run of characters that counts as a match (default 10)
  minLength?: number;
  // Page text kept for matching, in characters across all sites; oldest text is dropped first (default 2,000,000)
  maxChars?: number;
}

export interface FlowSink {
  // Destination page / URL. Its site is the destination of the flow.
  url?: string;
  // Or a fixed destination label (e.g. "web search") when there is no single URL
  site?: string;
  values: string[];
  // A navigation: following a URL that already appears verbatim in page text is not a flow (link following)
  navigation?: boolean;
}

export interface FlowMatch {
  sourceSite: string;   // where the text was read (MULTI_SITE: output that mixed several sites)
  sourceUrl: string;    // last page of that site the text was seen on, or a description for MULTI_SITE
  sinkSite: string;
  matched: string;      // the matching run of characters (normalised)
  valueHash: string;    // sha256 of the whole normalised outgoing value
}

interface Chunk { site: string; url: string; text: string }

// Second-level labels under a two-letter country TLD that are registries, not owners (example.co.uk)
const CC_SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'ne', 'or', 'go', 'gob', 'nic', 'mil', 'ltd', 'plc', 'sch', 'nhs', 'gen', 'biz', 'info', 'res', 'nom']);
// Shared hosting suffixes where each subdomain belongs to a different owner
const SHARED_SUFFIXES = [
  'github.io', 'gitlab.io', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'herokuapp.com', 'blogspot.com',
  'appspot.com', 'web.app', 'firebaseapp.com', 'azurewebsites.net', 'cloudfront.net', 's3.amazonaws.com', 'onrender.com',
  'glitch.me', 'repl.co', 'fly.dev', 'surge.sh', 'wordpress.com', 'substack.com', 'notion.site', 'myshopify.com',
];

// The "site" of a URL: its registrable domain (login.example.com and www.example.com are one site).
// An approximation without the full Public Suffix List; IP addresses and single-label hosts are their own site.
export function siteOf(url: string | undefined): string | null {
  if (!url) return null;
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return u.protocol === 'file:' ? 'file:' : null;
    host = u.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
  if (!host) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return host;
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  for (const suffix of SHARED_SUFFIXES) {
    if (host.endsWith(`.${suffix}`)) return labels.slice(-(suffix.split('.').length + 1)).join('.');
  }
  const tld = labels[labels.length - 1];
  const keep = tld.length === 2 && CC_SECOND_LEVEL.has(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-keep).join('.');
}

// Unicode-aware folding so the same text matches however it was typed: NFKC (full-width, ligatures),
// format characters removed (zero-width joiners, bidi marks), case folded, whitespace collapsed
export function normalizeFlowText(s: string): string {
  return s.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

// Outgoing values carried by a URL: query keys and values, the fragment, and the path
export function urlFlowValues(raw: string): string[] {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return [raw];
  }
  const dec = (s: string) => {
    try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
  };
  const out: string[] = [];
  for (const [k, v] of u.searchParams) out.push(k, v);
  if (u.hash.length > 1) out.push(dec(u.hash.slice(1)));
  // Each path segment on its own: joining them would make up phrases no page showed
  for (const seg of u.pathname.split('/')) if (seg) out.push(dec(seg));
  return out;
}

const LETTER_OR_DIGIT = /[\p{L}\p{M}\p{N}]/gu;
// Any character that is not a cased letter (a digit, space, punctuation, or a letter of a script without case)
const NOT_CASED_LETTER = /[^\p{Lu}\p{Ll}\p{Lt}]/u;

// Rolling hashes of every k-character window of a string (two independent 32-bit hashes per window).
// `fn` returning true stops the walk.
function forEachWindow(s: string, k: number, fn: (i: number, h1: number, h2: number) => boolean | void): void {
  const B1 = 0x01000193;
  const B2 = 0x5bd1e995;
  let p1 = 1;
  let p2 = 1;
  for (let j = 0; j < k - 1; j++) { p1 = Math.imul(p1, B1); p2 = Math.imul(p2, B2); }
  let h1 = 0;
  let h2 = 0;
  for (let j = 0; j < s.length; j++) {
    if (j >= k) {
      const o = s.charCodeAt(j - k);
      h1 = (h1 - Math.imul(o, p1)) | 0;
      h2 = (h2 - Math.imul(o, p2)) | 0;
    }
    const c = s.charCodeAt(j);
    h1 = (Math.imul(h1, B1) + c) | 0;
    h2 = (Math.imul(h2, B2) + c) | 0;
    if (j >= k - 1 && fn(j - k + 1, fmix32(h1), fmix32(h2 ^ 0x9e3779b9))) return;
  }
}

function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export class DataFlowGuard {
  public readonly minLength: number;
  private readonly maxChars: number;
  private chunks: Chunk[] = [];
  private total = 0;
  // Per-site concatenation of its chunks, rebuilt when old chunks are dropped
  private bySite = new Map<string, { text: string; url: string }>();
  private approved = new Set<string>();
  // Bloom filter of every k-character window of the tracked text. Most windows of an outgoing value are
  // in no site's text, and two bit lookups rule them out instead of scanning up to maxChars characters
  // per window (seconds per value for two-byte scripts). No false negatives: a hit is confirmed by an
  // exact search of each site's text.
  private bloom: Uint32Array | null = null;
  private bloomMask = 0;

  constructor(options: DataFlowOptions = {}) {
    this.minLength = Math.max(4, Math.floor(options.minLength ?? 10));
    this.maxChars = Math.max(10_000, Math.floor(options.maxChars ?? 2_000_000));
  }

  public get siteCount(): number {
    return this.bySite.size;
  }

  public get trackedChars(): number {
    return this.total;
  }

  // Remember text the agent was shown. `source` is the page URL; `multiSite` marks output that mixes
  // several sites (search results, tab lists, the shared blackboard), which matches any destination.
  public observe(source: string, text: string, opts: { multiSite?: boolean; label?: string } = {}): void {
    const site = opts.multiSite ? MULTI_SITE : siteOf(source);
    if (!site) return;
    let n = normalizeFlowText(text);
    if (n.length < this.minLength) return;
    if (n.length > this.maxChars) n = n.slice(n.length - this.maxChars);
    const url = opts.multiSite ? (opts.label || 'several sites') : source;
    const existing = this.bySite.get(site);
    if (existing?.text.includes(n)) {
      existing.url = url;
      return;
    }
    this.chunks.push({ site, url, text: n });
    this.total += n.length;
    this.addToBloom(n);
    if (existing) {
      existing.text += '\u0000' + n;
      existing.url = url;
    } else {
      this.bySite.set(site, { text: n, url });
    }
    if (this.total > this.maxChars) {
      while (this.total > this.maxChars && this.chunks.length > 1) this.total -= this.chunks.shift()!.text.length;
      this.rebuild();
    }
  }

  private addToBloom(text: string): void {
    if (!this.bloom) {
      // About 16 bits per tracked character (4 MB for the default 2M characters): ~1% false hits
      let bits = 1 << 20;
      while (bits < this.maxChars * 16 && bits < 1 << 28) bits *= 2;
      this.bloom = new Uint32Array(bits / 32);
      this.bloomMask = bits - 1;
    }
    const b = this.bloom;
    const m = this.bloomMask;
    forEachWindow(text, this.minLength, (_i, h1, h2) => {
      b[(h1 & m) >>> 5] |= 1 << (h1 & 31);
      b[(h2 & m) >>> 5] |= 1 << (h2 & 31);
    });
  }

  private bloomHas(h1: number, h2: number): boolean {
    const b = this.bloom;
    if (!b) return false;
    const m = this.bloomMask;
    return (b[(h1 & m) >>> 5] & (1 << (h1 & 31))) !== 0 && (b[(h2 & m) >>> 5] & (1 << (h2 & 31))) !== 0;
  }

  private rebuild(): void {
    this.bySite = new Map();
    this.bloom?.fill(0);
    for (const c of this.chunks) this.addToBloom(c.text);
    for (const c of this.chunks) {
      const e = this.bySite.get(c.site);
      if (e) {
        e.text += '\u0000' + c.text;
        e.url = c.url;
      } else {
        this.bySite.set(c.site, { text: c.text, url: c.url });
      }
    }
  }

  // A window counts only if at least half of it is letters, combining marks or digits (any script): runs of punctuation,
  // separators or repeated symbols are not evidence of copied content
  // A window that is nothing but cased letters (part of one word in Latin, Cyrillic, Greek...) is not evidence either:
  // a long word such as a topic in a URL path shows up on many sites. Copied text, numbers, codes and addresses
  // carry spaces, digits or punctuation; scripts without case (Devanagari, Han, Arabic...) still count as they are.
  private meaningful(w: string): boolean {
    return NOT_CASED_LETTER.test(w) && (w.match(LETTER_OR_DIGIT)?.length ?? 0) >= Math.ceil(this.minLength / 2);
  }

  // First outgoing value that carries text read on another site, or null
  public check(sink: FlowSink): FlowMatch | null {
    const sinkSite = sink.site ?? siteOf(sink.url);
    if (!sinkSite || !this.bySite.size) return null;
    const own = this.bySite.get(sinkSite)?.text ?? '';
    const k = this.minLength;

    if (sink.navigation && sink.url) {
      // Following a link the agent was shown is browsing, not exfiltration
      const full = normalizeFlowText(sink.url.split('#')[0]);
      for (const [, e] of this.bySite) if (e.text.includes(full)) return null;
    }

    for (const raw of sink.values) {
      if (typeof raw !== 'string') continue;
      const n = normalizeFlowText(raw);
      if (n.length < k) continue;
      // Very long values are sampled every k/2 characters: a copied run of 1.5k characters or more is still found
      const stride = n.length <= 65_536 ? 1 : Math.max(1, Math.floor(k / 2));
      let found: FlowMatch | null = null;
      forEachWindow(n, k, (i, h1, h2) => {
        if (i % stride || !this.bloomHas(h1, h2)) return false;
        const w = n.slice(i, i + k);
        if (!this.meaningful(w) || own.includes(w)) return false;
        for (const [site, e] of this.bySite) {
          if (site === sinkSite || !e.text.includes(w)) continue;
          // Extend the match to show the person how much was copied (capped)
          let len = k;
          while (i + len < n.length && len < 200) {
            const next = n.slice(i, i + len + 1);
            if (!e.text.includes(next)) break;
            len++;
          }
          found = {
            sourceSite: site,
            sourceUrl: e.url,
            sinkSite,
            matched: n.slice(i, i + len),
            valueHash: createHash('sha256').update(n).digest('hex'),
          };
          return true;
        }
        return false;
      });
      if (found) return found;
    }
    return null;
  }

  private key(m: FlowMatch): string {
    return `${m.sourceSite}\u0000${m.sinkSite}\u0000${m.valueHash}`;
  }

  // An approval covers the same value going from the same source site to the same destination site,
  // for the rest of the session. Any other value asks again.
  public approve(m: FlowMatch): void {
    this.approved.add(this.key(m));
  }

  public isApproved(m: FlowMatch): boolean {
    return this.approved.has(this.key(m));
  }

  public clear(): void {
    this.chunks = [];
    this.total = 0;
    this.bySite = new Map();
    this.bloom?.fill(0);
    this.approved.clear();
  }
}
