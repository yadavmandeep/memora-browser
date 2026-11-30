// Real screenshots for CDP clients (Playwright `screenshot: 'only-on-failure'`, page.screenshot()).
// Memora does not paint pixels: the page's script-free HTML+CSS snapshot is rendered by the
// installed Chrome/Edge, headless, with JavaScript off. Chrome is started on the first screenshot
// (usually only when a test fails) and closed again after a short idle period, so runs that take
// no screenshots never start it. Without Chrome/Edge the caller falls back to a placeholder.
import type { Browser } from 'playwright-core';

export interface RenderOptions {
  width: number;
  height: number;
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number };
  // Screenshot of one element (located in the rendered snapshot by this CSS selector) instead of the page
  elementSelector?: string;
  format?: 'png' | 'jpeg' | 'webp';
  quality?: number;
  // Every request the rendered snapshot makes (images, fonts, uninlined CSS) is checked here first:
  // the page's firewall domain rules apply to the renderer too
  allowRequest?: (url: string) => boolean;
  timeoutMs?: number;
}

const IDLE_CLOSE_MS = 30_000;
let browserPromise: Promise<Browser> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let active = 0;

export function screenshotsDisabled(): boolean {
  return process.env.ORBIS_SCREENSHOTS === '0';
}

async function getBrowser(): Promise<Browser | null> {
  if (browserPromise) return browserPromise;
  const { findSystemChrome } = await import('./chrome-engine.js');
  const executablePath = findSystemChrome();
  if (!executablePath) return null;
  const { chromium } = await import('playwright-core');
  browserPromise = chromium.launch({ executablePath, headless: true, args: ['--disable-gpu', '--no-first-run', '--mute-audio'] });
  browserPromise.then(
    (b) => b.on('disconnected', () => { browserPromise = null; }),
    () => { browserPromise = null; },
  );
  return browserPromise;
}

function scheduleIdleClose(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (active > 0) return scheduleIdleClose();
    const p = browserPromise;
    browserPromise = null;
    p?.then((b) => b.close()).catch(() => {});
  }, IDLE_CLOSE_MS);
  idleTimer.unref();
}

// Renders snapshot HTML to an image. null: no Chrome/Edge installed, or screenshots disabled.
export async function renderSnapshotImage(html: string, opts: RenderOptions): Promise<Buffer | null> {
  if (screenshotsDisabled()) return null;
  const browser = await getBrowser();
  if (!browser) return null;
  active++;
  const context = await browser.newContext({
    viewport: { width: Math.max(1, Math.round(opts.width)), height: Math.max(1, Math.round(opts.height)) },
    javaScriptEnabled: false,
    deviceScaleFactor: 1,
  });
  try {
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (/^data:/i.test(url)) return route.continue();
      if (!/^https?:/i.test(url) || (opts.allowRequest && !opts.allowRequest(url))) return route.abort('blockedbyclient');
      return route.continue();
    });
    const page = await context.newPage();
    const timeout = opts.timeoutMs ?? 10_000;
    // 'load' waits for stylesheets, images and fonts; a slow asset must not lose the screenshot
    await page.setContent(html, { waitUntil: 'load', timeout }).catch(() => {});
    const type = opts.format === 'jpeg' ? 'jpeg' : 'png';
    const quality = type === 'jpeg' && opts.quality !== undefined ? Math.max(0, Math.min(100, Math.round(opts.quality))) : undefined;
    if (opts.elementSelector) {
      return await page.locator(opts.elementSelector).first().screenshot({ type, quality, animations: 'disabled', timeout });
    }
    return await page.screenshot({
      type,
      fullPage: !!opts.fullPage && !opts.clip,
      clip: opts.clip,
      quality,
      animations: 'disabled',
      timeout,
    });
  } finally {
    await context.close().catch(() => {});
    active--;
    scheduleIdleClose();
  }
}

// Closes the renderer's Chrome now (process shutdown, tests)
export async function closeScreenshotRenderer(): Promise<void> {
  if (idleTimer) clearTimeout(idleTimer);
  const p = browserPromise;
  browserPromise = null;
  await p?.then((b) => b.close()).catch(() => {});
}
