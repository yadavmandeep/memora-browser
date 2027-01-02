import { isPublicSuffix } from './site.js';

/**
 * ⬡ Orbis CookieJar — per-context cookie store.
 * Cookies are scoped like a browser does it (RFC 6265 subset): a cookie set by one site is only sent back
 * to that site (host-only, or the Domain it named), under its Path, over https when Secure, until it expires.
 */

export interface StoredCookie {
  name: string;
  value: string;
  // Host the cookie belongs to. Empty = legacy unscoped cookie (only from old session files / old APIs).
  domain: string;
  // true: only this exact host. false: domain and its subdomains (a Domain= attribute was given)
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  // Unix ms; undefined = session cookie
  expires?: number;
  // Undefined: the site did not say, which browsers treat as 'lax'
  sameSite?: SameSite;
  // Unix ms
  created?: number;
}

export type SameSite = 'strict' | 'lax' | 'none';

export function parseSameSite(value: unknown): SameSite | undefined {
  const v = String(value ?? '').toLowerCase();
  return v === 'strict' || v === 'lax' || v === 'none' ? v : undefined;
}

// Where a request comes from, for SameSite. Without it a request counts as the user's own
export interface CookieContext {
  crossSite: boolean;
  // The page in the tab changes, not a frame or something a page loads
  navigation?: boolean;
  method?: string;
}

// Chrome lets a new cookie without SameSite pass a cross-site POST navigation, for logins that come back with a form post
const LAX_POST_MS = 120_000;

function sentTo(c: StoredCookie, ctx: CookieContext | undefined): boolean {
  // Unscoped cookies were set by the user of the library, for every site
  if (!ctx?.crossSite || !c.domain || c.sameSite === 'none') return true;
  if (c.sameSite === 'strict' || !ctx.navigation) return false;
  return /^(GET|HEAD|OPTIONS|TRACE)$/.test(ctx.method ?? 'GET') || (!c.sameSite && Date.now() - (c.created ?? 0) < LAX_POST_MS);
}

export interface CookieScope {
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expires?: number;
}

function hostOf(url: string | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function isIpLiteral(host: string): boolean {
  return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':');
}

function domainMatches(host: string, domain: string, hostOnly: boolean): boolean {
  if (!domain) return true; // legacy unscoped
  if (hostOnly || isIpLiteral(host)) return host === domain;
  return host === domain || host.endsWith('.' + domain);
}

// https, or localhost-like hosts (treated as secure contexts by browsers)
function isSecureOrigin(url: string | undefined): boolean {
  try {
    const u = new URL(url || '');
    const h = u.hostname.replace(/^\[|\]$/g, '');
    return u.protocol === 'https:' || u.protocol === 'wss:' || h === 'localhost' || h === '127.0.0.1' || h === '::1';
  } catch {
    return false;
  }
}

function defaultPath(url: string): string {
  try {
    const p = new URL(url).pathname;
    if (!p.startsWith('/') || p === '/') return '/';
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  } catch {
    return '/';
  }
}

function pathMatches(reqPath: string, cookiePath: string): boolean {
  if (reqPath === cookiePath) return true;
  if (!reqPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || reqPath[cookiePath.length] === '/';
}

const key = (c: Pick<StoredCookie, 'name' | 'domain' | 'path'>) => `${c.domain}\u0000${c.path}\u0000${c.name}`;

export class CookieJar {
  private cookies: Map<string, StoredCookie> = new Map();

  private live(now = Date.now()): StoredCookie[] {
    const out: StoredCookie[] = [];
    for (const [k, c] of this.cookies) {
      if (c.expires !== undefined && c.expires <= now) this.cookies.delete(k);
      else out.push(c);
    }
    return out;
  }

  // Cookies that would be sent to `url` (all cookies when no URL is given)
  public forUrl(url?: string, ctx?: CookieContext): StoredCookie[] {
    const all = this.live();
    if (!url) return all;
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return [];
    }
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const secureOk = u.protocol === 'https:' || u.protocol === 'wss:' || host === 'localhost' || host === '127.0.0.1' || host === '::1';
    return all
      .filter((c) => domainMatches(host, c.domain, c.hostOnly) && pathMatches(u.pathname || '/', c.path) && (!c.secure || secureOk) && sentTo(c, ctx))
      // Longer paths first, as browsers order them
      .sort((a, b) => b.path.length - a.path.length);
  }

  public get(name: string, url?: string): string | undefined {
    return this.forUrl(url).find((c) => c.name === name)?.value;
  }

  // Sets a cookie for the site of `url` (host-only). Without a URL or domain the cookie is unscoped (legacy).
  public set(name: string, value: string, urlOrScope?: string | CookieScope): void {
    const scope: CookieScope = typeof urlOrScope === 'string' ? { domain: hostOf(urlOrScope) } : urlOrScope || {};
    const rawDomain = (scope.domain || '').toLowerCase().replace(/^\./, '');
    const c: StoredCookie = {
      name,
      value: String(value),
      domain: rawDomain,
      hostOnly: typeof urlOrScope === 'string' || !(scope.domain || '').startsWith('.'),
      path: scope.path || '/',
      secure: !!scope.secure,
      httpOnly: !!scope.httpOnly,
      expires: scope.expires,
      created: Date.now(),
    };
    // Replacing a cookie: drop any same-name cookie for the same scope (and legacy unscoped duplicates)
    for (const [k, old] of this.cookies) {
      if (old.name === name && (old.domain === c.domain || old.domain === '') && old.path === c.path) this.cookies.delete(k);
    }
    this.cookies.set(key(c), c);
  }

  // Inserts a fully specified cookie (CDP Network.setCookie / Storage.setCookies), replacing same name+domain+path
  public add(cookie: StoredCookie): void {
    const c: StoredCookie = {
      name: cookie.name,
      value: String(cookie.value ?? ''),
      domain: String(cookie.domain || '').toLowerCase().replace(/^\./, ''),
      hostOnly: cookie.hostOnly !== false,
      path: cookie.path || '/',
      secure: !!cookie.secure,
      httpOnly: !!cookie.httpOnly,
      expires: typeof cookie.expires === 'number' ? cookie.expires : undefined,
      sameSite: parseSameSite(cookie.sameSite),
      created: cookie.created ?? Date.now(),
    };
    for (const [k, old] of this.cookies) {
      if (old.name === c.name && old.domain === c.domain && old.path === c.path) this.cookies.delete(k);
    }
    this.cookies.set(key(c), c);
  }

  // Removes cookies matching name and, when given, domain (leading '.' ignored) and path
  public remove(name: string, domain?: string, path?: string): void {
    const d = domain ? domain.toLowerCase().replace(/^\./, '') : undefined;
    for (const [k, c] of this.cookies) {
      if (c.name === name && (d === undefined || c.domain === d) && (path === undefined || c.path === path)) this.cookies.delete(k);
    }
  }

  public delete(name: string, url?: string): void {
    const host = hostOf(url);
    for (const [k, c] of this.cookies) {
      if (c.name === name && (!host || domainMatches(host, c.domain, c.hostOnly))) this.cookies.delete(k);
    }
  }

  public clear(): void {
    this.cookies.clear();
  }

  public get size(): number {
    return this.live().length;
  }

  public has(name: string, url?: string): boolean {
    return this.get(name, url) !== undefined;
  }

  // name → value. With a URL: only cookies that site would receive.
  public dump(url?: string): Record<string, string> {
    const out: Record<string, string> = {};
    // Reverse so that the most specific cookie wins on duplicate names
    for (const c of this.forUrl(url).reverse()) out[c.name] = c.value;
    return out;
  }

  public list(): StoredCookie[] {
    return this.live().map((c) => ({ ...c }));
  }

  // Replaces the jar. A name → value map is scoped to `url`'s host when given (old session files).
  public restore(cookies: Record<string, string> | Map<string, string> | StoredCookie[], url?: string): void {
    this.cookies.clear();
    if (Array.isArray(cookies)) {
      for (const c of cookies) {
        if (!c || typeof c.name !== 'string') continue;
        const sc: StoredCookie = {
          name: c.name,
          value: String(c.value ?? ''),
          domain: String(c.domain || '').toLowerCase().replace(/^\./, ''),
          hostOnly: c.hostOnly !== false,
          path: c.path || '/',
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          expires: typeof c.expires === 'number' ? c.expires : undefined,
          sameSite: parseSameSite(c.sameSite),
          created: c.created,
        };
        this.cookies.set(key(sc), sc);
      }
      return;
    }
    const entries = cookies instanceof Map ? [...cookies.entries()] : Object.entries(cookies || {});
    for (const [k, v] of entries) this.set(k, String(v), url ? url : undefined);
  }

  // Cookie header for a request to `url` (every cookie when no URL is given, as before 0.2.0)
  public getCookieHeader(url?: string, ctx?: CookieContext): string {
    return this.forUrl(url, ctx).map((c) => `${c.name}=${c.value}`).join('; ');
  }

  // document.cookie (read): cookies `url` would receive, minus HttpOnly ones (scripts never see those)
  public scriptCookieString(url: string, ctx?: CookieContext): string {
    return this.forUrl(url, ctx).filter((c) => !c.httpOnly).map((c) => `${c.name}=${c.value}`).join('; ');
  }

  // document.cookie = "..." : one Set-Cookie-style line, with the limits browsers put on scripts
  public setFromScript(line: string, url: string, ctx?: CookieContext): void {
    this.storeSetCookies({ 'set-cookie': [String(line)] }, url, { fromScript: true, ctx });
  }

  // Stores Set-Cookie headers of a response from `url`. fromScript (document.cookie): HttpOnly can't be
  // set, an existing HttpOnly cookie can't be replaced or deleted, Secure only from a secure origin.
  public storeSetCookies(headers: { getSetCookie?(): string[] } | any, url?: string, opts: { fromScript?: boolean; ctx?: CookieContext } = {}): void {
    const lines: string[] = typeof headers?.getSetCookie === 'function'
      ? headers.getSetCookie()
      : Array.isArray(headers?.['set-cookie'])
      ? headers['set-cookie']
      : headers?.['set-cookie']
      ? [headers['set-cookie']]
      : [];

    const host = hostOf(url);
    const now = Date.now();
    for (const line of lines) {
      if (!line) continue;
      const [pair, ...attrParts] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      let domain = '';
      let path = '';
      let secure = false;
      let httpOnly = false;
      let expires: number | undefined;
      let maxAge: number | undefined;
      let sameSite: SameSite | undefined;
      for (const part of attrParts) {
        const i = part.indexOf('=');
        const k = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
        const v = i < 0 ? '' : part.slice(i + 1).trim();
        if (k === 'domain') domain = v.toLowerCase().replace(/^\./, '');
        else if (k === 'path') path = v;
        else if (k === 'secure') secure = true;
        else if (k === 'httponly') httpOnly = true;
        else if (k === 'samesite') sameSite = parseSameSite(v);
        else if (k === 'max-age' && /^-?\d+$/.test(v)) maxAge = Number(v);
        else if (k === 'expires') {
          const t = Date.parse(v);
          if (!Number.isNaN(t)) expires = t;
        }
      }
      if (maxAge !== undefined) expires = now + maxAge * 1000;
      // What browsers refuse: SameSite=None without Secure, and SameSite cookies of what another site embeds
      if (sameSite === 'none' && !secure) continue;
      if (opts.ctx?.crossSite && !opts.ctx.navigation && sameSite !== 'none') continue;

      let hostOnly = true;
      if (host) {
        if (domain) {
          // A site may only set cookies for itself or a parent domain, never for another site
          if (!domainMatches(host, domain, false) || isIpLiteral(host) && host !== domain) continue;
          // Domain=com or Domain=github.io would reach the sites of others
          const everyones = isPublicSuffix(domain);
          if (everyones && domain !== host) continue;
          hostOnly = everyones;
        } else {
          domain = host;
        }
      }
      if (!path || !path.startsWith('/')) path = url ? defaultPath(url) : '/';

      const c: StoredCookie = { name, value, domain, hostOnly, path, secure, httpOnly, expires, sameSite, created: now };
      if (opts.fromScript) {
        if (httpOnly) continue;
        if (secure && !isSecureOrigin(url)) continue;
        if (this.cookies.get(key(c))?.httpOnly) continue;
      }
      if (expires !== undefined && expires <= now) {
        this.cookies.delete(key(c));
        continue;
      }
      this.cookies.set(key(c), c);
    }
  }

  public clone(): CookieJar {
    const jar = new CookieJar();
    jar.restore(this.list());
    return jar;
  }
}
