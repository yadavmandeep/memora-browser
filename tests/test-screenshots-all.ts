// Real screenshots through every client: library API, Selenium (WebDriver), MCP (native engine),
// and raw CDP Page.captureScreenshot (what Puppeteer's page.screenshot() sends).
// Needs Chrome/Edge installed (Memora renders the page with it); skipped otherwise.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Builder, Browser, By, WebDriver } from 'selenium-webdriver';
import { Options as ChromeOptions } from 'selenium-webdriver/chrome.js';
import { chromium } from 'playwright-core';
import { MemoraBrowser } from '../src/index.js';
import { WebDriverServer } from '../src/webdriver/server.js';
import { MCPServer } from '../src/mcp/server.js';
import { CDPServer } from '../src/cdp/server.js';
import { findSystemChrome } from '../src/engine/chrome-engine.js';
import { closeScreenshotRenderer } from '../src/engine/screenshot-renderer.js';

const PAGE = `<!DOCTYPE html><html><head><title>Shot</title><style>
  body { margin: 0; font-family: sans-serif; background: #fff; }
  #banner { width: 300px; height: 120px; background: rgb(220, 38, 38); color: #fff; }
</style></head><body><div id="banner">Order failed</div><p>details</p></body></html>`;

const site = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE); });

function pngSize(buf: Buffer): [number, number] {
  assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG', 'is a PNG');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

async function main() {
  if (!findSystemChrome()) {
    console.log('  - skipped: no Chrome/Edge installed (screenshots fall back to a 1x1 placeholder)');
    return;
  }
  const port = await new Promise<number>(r => site.listen(0, '127.0.0.1', () => r((site.address() as AddressInfo).port)));
  const base = `http://127.0.0.1:${port}/`;

  // 1. Library API
  {
    const b = new MemoraBrowser({ stealth: true });
    const page = b.newPage();
    await page.goto(base);
    assert.deepEqual(pngSize(await page.screenshot()), [1280, 720]);
    assert.deepEqual(pngSize(await page.screenshot({ element: '#banner' })), [300, 120], 'element screenshot = element box');
    assert.equal(page.querySelector('#banner')!.hasAttribute('data-orbis-screenshot-target'), false, 'marker attribute removed');
    const jpg = await page.screenshot({ format: 'jpeg', quality: 50 });
    assert.equal(jpg[0], 0xff); assert.equal(jpg[1], 0xd8);
    await b.close();
    console.log('  ✓ library: page.screenshot() page / element / jpeg');
  }

  // 2. Selenium (W3C WebDriver)
  {
    const wd = new WebDriverServer({ port: 0, host: '127.0.0.1' });
    await wd.start();
    const wdUrl = `http://127.0.0.1:${((wd as any).server.address() as AddressInfo).port}`;
    const driver: WebDriver = await new Builder().forBrowser(Browser.CHROME).setChromeOptions(new ChromeOptions()).usingServer(wdUrl).build();
    try {
      await driver.get(base);
      assert.deepEqual(pngSize(Buffer.from(await driver.takeScreenshot(), 'base64')), [1280, 720]);
      const banner = await driver.findElement(By.id('banner'));
      assert.deepEqual(pngSize(Buffer.from(await banner.takeScreenshot(), 'base64')), [300, 120]);
      console.log('  ✓ Selenium: driver.takeScreenshot() and element.takeScreenshot()');
    } finally {
      await driver.quit().catch(() => {});
      await wd.stop?.();
    }
  }

  // 3. MCP, native engine
  {
    const mcp = new MCPServer({}, 'native');
    const call = async (name: string, args: any) => {
      const res = await (mcp as any).handleMessage({ jsonrpc: '2.0', id: Math.random(), method: 'tools/call', params: { name, arguments: args } });
      return { text: res.result.content[0].text as string, isError: !!res.result.isError };
    };
    await call('memora_browse', { url: base });
    const shot = await call('memora_screenshot', {});
    assert.equal(shot.isError, false, shot.text);
    assert.match(shot.text, /^data:image\/png;base64,/);
    // MCP native engine uses DEFAULT_VIEWPORT (1280x800) from src/engine/agent-api.ts
    assert.deepEqual(pngSize(Buffer.from(shot.text.split(',')[1], 'base64')), [1280, 800]);
    await mcp.close();
    console.log('  ✓ MCP (native engine): memora_screenshot');
  }

  // 4. Raw CDP Page.captureScreenshot (Puppeteer's page.screenshot() path)
  {
    const PORT = 9251;
    const b = new MemoraBrowser({ port: PORT, stealth: true });
    const cdp = new CDPServer(b);
    await cdp.start();
    const pw = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    try {
      const ctx = pw.contexts()[0] ?? await pw.newContext();
      const page = await ctx.newPage();
      await page.goto(base);
      const session = await ctx.newCDPSession(page);
      const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
      assert.deepEqual(pngSize(Buffer.from(data, 'base64')), [1280, 720]);
      console.log('  ✓ CDP Page.captureScreenshot (Puppeteer path)');
    } finally {
      await pw.close().catch(() => {});
      await cdp.stop();
      await b.close();
    }
  }

  site.close();
  await closeScreenshotRenderer();
  console.log('\nScreenshot tests passed (library, Selenium, MCP, CDP)');
}

main().then(() => process.exit(0), (err) => {
  console.error(err);
  process.exit(1);
});
