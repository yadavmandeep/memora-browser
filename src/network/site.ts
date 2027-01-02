import { createRequire } from 'node:module';
import type * as Tldts from 'tldts';

// Sites and origins (HTML Standard): "https://a.example.com" and "https://b.example.com" are two origins of one site.
// Uses the public suffix list, so that two customers of github.io or co.uk are two sites.

// The list takes a few MB: loaded when two hosts are first compared
let loaded: typeof Tldts | undefined;
const tldts = (): typeof Tldts => (loaded ??= createRequire(import.meta.url)('tldts'));

const hosts = new Map<string, string>();

function siteOfHost(host: string): string {
  let site = hosts.get(host);
  if (site === undefined) {
    // IP addresses, localhost and public suffixes are sites of their own
    site = tldts().getDomain(host, { allowPrivateDomains: true }) ?? host;
    if (hosts.size > 2000) hosts.clear();
    hosts.set(host, site);
  }
  return site;
}

export const isHttp = (url: string): boolean => /^https?:/i.test(url);

// Same scheme and same registrable domain; ports do not count
export function sameSite(a: string, b: string): boolean {
  try {
    const [x, y] = [a, b].map(u => new URL(u.replace(/^ws/i, 'http')));
    return x.protocol === y.protocol && (x.hostname === y.hostname || siteOfHost(x.hostname) === siteOfHost(y.hostname));
  } catch {
    return false;
  }
}

// "com", "co.uk", "github.io": no site may set cookies for all of them
export function isPublicSuffix(host: string): boolean {
  return host.includes('.') ? tldts().getPublicSuffix(host, { allowPrivateDomains: true }) === host : host !== 'localhost';
}

// Who makes a request: the page (or worker) and the pages around it when it is a frame
export interface Initiator {
  url: string;
  ancestors?: string[];
  referrerPolicy?: string;
  // What an earlier hop of a redirected request sent as Referer: a later one never says more
  referrer?: string | null;
  // Tells the page's console why a request was blocked
  onBlocked?: (message: string) => void;
}

// "null" for pages without an origin of their own (about:blank, setContent() without a URL, file:)
export function originOfInitiator(from: Initiator): string {
  return isHttp(from.url) ? new URL(from.url).origin : 'null';
}

// Whether a request to `url` leaves the site: of the page, or of a page around it
export function isCrossSite(url: string, from: Initiator): boolean {
  return !sameSite(from.url, url) || !!from.ancestors?.some(a => !sameSite(a, url));
}

export function fetchSite(url: string, from: Initiator): 'same-origin' | 'same-site' | 'cross-site' {
  if (new URL(url).origin === originOfInitiator(from)) return 'same-origin';
  return sameSite(from.url, url) ? 'same-site' : 'cross-site';
}

// Browsers send Sec-Fetch-* to these only
export function isTrustworthy(url: string): boolean {
  const { protocol, hostname } = new URL(url);
  return protocol === 'https:' || /^(localhost|.*\.localhost|127(\.\d+){3}|\[::1\])$/.test(hostname);
}

// Referer header (Referrer Policy); null: none
export function referrerFor(url: string, from: Pick<Initiator, 'url' | 'referrerPolicy' | 'referrer'>): string | null {
  if (from.referrer === null || !isHttp(from.url)) return null;
  const page = new URL(from.referrer ?? from.url);
  const target = new URL(url);
  const origin = `${page.origin}/`;
  page.hash = page.username = page.password = '';
  const full = page.href;
  const same = page.origin === target.origin;
  const downgrade = page.protocol === 'https:' && target.protocol === 'http:';
  switch (from.referrerPolicy) {
    case 'no-referrer': return null;
    case 'unsafe-url': return full;
    case 'origin': return origin;
    case 'same-origin': return same ? full : null;
    case 'origin-when-cross-origin': return same ? full : origin;
    case 'strict-origin': return downgrade ? null : origin;
    case 'no-referrer-when-downgrade': return downgrade ? null : full;
    default: return downgrade ? null : same ? full : origin;
  }
}

const POLICIES = /^(no-referrer|unsafe-url|origin|same-origin|origin-when-cross-origin|strict-origin|no-referrer-when-downgrade|strict-origin-when-cross-origin)$/;
// The last policy known in a Referrer-Policy header or <meta name=referrer>
export function parseReferrerPolicy(value: string | null | undefined): string | undefined {
  return value?.toLowerCase().split(',').map(p => p.trim()).filter(p => POLICIES.test(p)).pop();
}
