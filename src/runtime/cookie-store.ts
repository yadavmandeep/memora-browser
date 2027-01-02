import { REALM, type MemoraDocument } from '../dom/node.js';
import type { StoredCookie } from '../network/cookie-jar.js';
import { PageEventTarget, handlers, hostOf } from './page-host.js';

// window.cookieStore (Cookie Store API) on the cookies document.cookie shows. Like there, HttpOnly cookies are hidden

const failed = (method: string, why: string) => new TypeError(`Failed to execute '${method}' on 'CookieStore': ${why}`);

interface Listed { domain: string | null; expires: number | null; name: string; partitioned: boolean; path: string; sameSite: string; secure: boolean; value: string }
const listed = (c: StoredCookie): Listed => ({
  domain: c.hostOnly ? null : c.domain, expires: c.expires ?? null, name: c.name, partitioned: false, path: c.path, sameSite: c.sameSite ?? 'lax', secure: c.secure, value: c.value,
});
const idOf = (c: Listed) => `${c.name}\n${c.domain}\n${c.path}`;

export class PageCookieStore extends PageEventTarget {
  readonly #doc: MemoraDocument;

  constructor(doc: MemoraDocument) {
    super();
    this.#doc = doc;
    // "change" also reports what document.cookie changes
    const access = doc.cookieAccessor;
    if (access) doc.cookieAccessor = { ...access, set: value => this.#changing(() => access.set(value)) };
  }

  #list(): Listed[] { return (this.#doc.cookieAccessor?.list?.() ?? []).map(listed); }

  #changing(change: () => void): void {
    const before = new Map(this.#list().map(c => [idOf(c), c]));
    change();
    const after = new Map(this.#list().map(c => [idOf(c), c]));
    const changed = [...after.values()].filter(c => JSON.stringify(before.get(idOf(c))) !== JSON.stringify(c));
    const deleted = [...before.values()].filter(c => !after.has(idOf(c))).map(({ value: _v, expires: _e, sameSite: _s, ...c }) => c);
    if (!changed.length && !deleted.length) return;
    const realm = (this as any)[REALM];
    hostOf(this).task(() => {
      const { CookieChangeEvent } = (this.#doc as any).defaultView;
      this.dispatchEvent(new CookieChangeEvent('change', realm.adoptDeep({ changed, deleted })));
    });
  }

  // A page-side promise, rejected with what `work` throws
  #answer<T>(work: () => T): Promise<T> {
    const realm = (this as any)[REALM];
    try { return Promise.resolve(realm.adoptDeep(work())); } catch (err) { return Promise.reject(err); }
  }

  #find(method: string, query: any, optional = false): Listed[] {
    if (query === undefined) {
      if (!optional) throw failed(method, 'CookieStoreGetOptions must not be empty');
      return this.#list();
    }
    const { name, url } = query !== null && typeof query === 'object' ? query : { name: String(query), url: undefined };
    if (name === undefined && url === undefined && !optional) throw failed(method, 'CookieStoreGetOptions must not be empty');
    if (url !== undefined && new URL(String(url), hostOf(this).url()).href.split('#')[0] !== hostOf(this).url().split('#')[0]) throw failed(method, 'URL must match the document URL');
    return this.#list().filter(c => name === undefined || c.name === String(name));
  }

  get(query?: any): Promise<Listed | null> { return this.#answer(() => this.#find('get', query)[0] ?? null); }
  getAll(query?: any): Promise<Listed[]> { return this.#answer(() => this.#find('getAll', query, true)); }

  set(options: any, value?: any): Promise<undefined> {
    if (options === undefined) return this.#answer(() => { throw failed('set', '1 argument required, but only 0 present.'); });
    return this.#answer(() => this.#write('set', options !== null && typeof options === 'object' ? options : { name: options, value }));
  }

  delete(options: any): Promise<undefined> {
    return this.#answer(() => this.#write('delete', { ...(options !== null && typeof options === 'object' ? options : { name: options }), value: '', expires: 1 }));
  }

  #write(method: string, o: any): undefined {
    for (const member of ['name', 'value']) if (o[member] === undefined) throw failed(method, `Failed to read the '${member}' property from 'CookieInit': Required member is undefined.`);
    const [name, value] = [String(o.name).trim(), String(o.value).trim()];
    if (/[;\x00-\x08\x0a-\x1f\x7f]/.test(name + value)) throw failed(method, 'Cookie was malformed and could not be stored, due to problem(s) while parsing.');
    if (name.includes('=')) throw failed(method, "Cookie name cannot contain '='");
    if (!name && value.includes('=')) throw failed(method, "Cookie value cannot contain '=' if the name is empty");
    if (!name && !value && method === 'set') throw failed(method, 'Cookie name and value both cannot be empty');
    const path = String(o.path ?? '/');
    if (!path.startsWith('/')) throw failed(method, 'Cookie path must start with "/"');
    const host = new URL(hostOf(this).url()).hostname;
    const domain = o.domain === null || o.domain === undefined ? null : String(o.domain).toLowerCase();
    if (domain?.startsWith('.')) throw failed(method, 'Cookie domain cannot start with "."');
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) throw failed(method, 'Cookie domain must domain-match current host');
    const sameSite = String(o.sameSite ?? 'strict');
    if (!['strict', 'lax', 'none'].includes(sameSite)) throw failed(method, `Failed to read the 'sameSite' property from 'CookieInit': The provided value '${sameSite}' is not a valid enum value of type CookieSameSite.`);
    const expires = o.expires === null || o.expires === undefined ? null : Number(o.expires);
    this.#doc.cookieAccessor?.set([
      `${name}=${value}`, `Path=${path}`, 'Secure', `SameSite=${sameSite}`,
      ...(domain ? [`Domain=${domain}`] : []), ...(expires === null ? [] : [`Expires=${new Date(expires).toUTCString()}`]),
    ].join('; '));
    return undefined;
  }
}
handlers(PageCookieStore, 'change');
