import { ChromeEngine, findSystemChrome } from './chrome-engine.js';
import type { NetworkOptions } from '../types/index.js';
import type { StoredCookie } from '../network/cookie-jar.js';

// What a failed native action hands to the failure hook
export interface ActFailureContext {
  // As given by the caller (@ID or selector) and the CSS selector it resolved to
  target: string;
  selector: string;
  type: 'click' | 'type';
  text?: string;
  error: string;
  url: string;
  cookies: StoredCookie[];
}

export interface ActFailureOutcome {
  success: boolean;
  error?: string;
  url?: string;
  title?: string;
}

export type ActFailureHook = (ctx: ActFailureContext) => Promise<ActFailureOutcome | null>;

// Retries a failed native action once in a fresh headless Chrome (same URL, cookies and selector).
// Diagnostic only: the native page is not changed. Chrome is started per retry and closed after,
// so an idle agent never holds a Chrome process.
export function createChromeRetryHook(network: NetworkOptions = {}, options: { timeoutMs?: number } = {}): ActFailureHook {
  const timeoutMs = options.timeoutMs ?? 20000;
  return async (ctx) => {
    if (!/^https?:/i.test(ctx.url)) return null; // setContent() pages: nothing Chrome could load
    if (!findSystemChrome()) return null;
    const chrome = new ChromeEngine(network, { headless: true });
    try {
      await chrome.addCookies(ctx.cookies);
      await chrome.goto(ctx.url, timeoutMs);
      const res = await chrome.act(ctx.selector, ctx.type, ctx.text);
      return { success: true, url: res.url, title: res.title };
    } catch (err: any) {
      return { success: false, error: String(err?.message || err) };
    } finally {
      await chrome.close().catch(() => {});
    }
  };
}
