// Print-to-PDF for the native engine: the page's script-free HTML+CSS snapshot is printed by the
// installed Chrome/Edge (headless, JavaScript off), like the screenshot renderer does for images.
// Chrome is started for the print and closed right after: PDFs are rare, a resident Chrome is not.
import { screenshotsDisabled } from './screenshot-renderer.js';

export interface PdfRenderOptions {
  format?: string;
  landscape?: boolean;
  printBackground?: boolean;
  scale?: number;
  viewport: { width: number; height: number };
  // Firewall domain rules apply to every request the snapshot makes
  allowRequest?: (url: string) => boolean;
  timeoutMs?: number;
}

// null: no Chrome/Edge installed, or rendering disabled (ORBIS_SCREENSHOTS=0)
export async function renderSnapshotPdf(html: string, opts: PdfRenderOptions): Promise<Buffer | null> {
  if (screenshotsDisabled()) return null;
  const { findSystemChrome } = await import('./chrome-engine.js');
  const executablePath = findSystemChrome();
  if (!executablePath) return null;
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-gpu', '--no-first-run', '--mute-audio'] });
  try {
    const context = await browser.newContext({ viewport: opts.viewport, javaScriptEnabled: false });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (/^data:/i.test(url)) return route.continue();
      if (!/^https?:/i.test(url) || (opts.allowRequest && !opts.allowRequest(url))) return route.abort('blockedbyclient');
      return route.continue();
    });
    const page = await context.newPage();
    const timeout = opts.timeoutMs ?? 30_000;
    await page.setContent(html, { waitUntil: 'load', timeout }).catch(() => {});
    return await page.pdf({
      format: opts.format || 'A4',
      landscape: !!opts.landscape,
      printBackground: !!opts.printBackground,
      scale: opts.scale,
    });
  } finally {
    await browser.close().catch(() => {});
  }
}
