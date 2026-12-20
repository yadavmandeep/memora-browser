/**
 * QA tools: PNG codec, pixel diff, accessibility rules, and memora_a11y / memora_vitals / memora_visual
 * through the MCP server on the native engine and (when Chrome is installed) the Chrome engine.
 *   npm run test:qa
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-qa-'));
process.env.ORBIS_OUTPUT_DIR = outDir;

const { decodePNG, encodePNG } = await import('../src/qa/png.js');
const { diffImages } = await import('../src/qa/visual.js');
const { auditHtml } = await import('../src/qa/a11y.js');
const { rate } = await import('../src/qa/vitals.js');
const { buildQAModule } = await import('../src/qa/module.js');
const { MCPServer } = await import('../src/mcp/server.js');
const { findSystemChrome } = await import('../src/engine/chrome-engine.js');

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

const solid = (w: number, h: number, rgba: number[]) => {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set(rgba, i * 4);
  return { width: w, height: h, data };
};

console.log('\nPNG and pixel diff');

await test('RGBA encode → decode round trip', () => {
  const img = solid(7, 5, [10, 20, 30, 255]);
  img.data.set([200, 100, 50, 128], (2 * 7 + 3) * 4);
  const back = decodePNG(encodePNG(img));
  assert.equal(back.width, 7);
  assert.equal(back.height, 5);
  assert.ok(back.data.equals(img.data));
});

await test('decoder: RGB with every filter type, palette 4-bit with tRNS, grayscale', () => {
  const chunk = (type: string, body: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type), body]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(tb) : 0);
    return Buffer.concat([len, tb, crc]);
  };
  const png = (w: number, h: number, depth: number, color: number, raw: Buffer, extra: Buffer[] = []) => {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = depth; ihdr[9] = color;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...extra, chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  };
  // 2x5 RGB, all pixels (9, 8, 7); each row uses a different filter, bytes pre-filtered by hand
  const rows = [
    [0, 9, 8, 7, 9, 8, 7],          // none
    [1, 9, 8, 7, 0, 0, 0],          // sub
    [2, 0, 0, 0, 0, 0, 0],          // up
    [3, 5, 4, 4, 0, 0, 0],          // average: (0+9)>>1=4 → 9-4=5, (0+8)>>1=4, (0+7)>>1=3 → 4 ; second pixel (9+9)>>1=9 → 0
    [4, 0, 0, 0, 0, 0, 0],          // paeth: predicts from above
  ];
  const rgb = decodePNG(png(2, 5, 8, 2, Buffer.from(rows.flat())));
  for (let i = 0; i < 10; i++) assert.deepEqual([...rgb.data.subarray(i * 4, i * 4 + 4)], [9, 8, 7, 255], `pixel ${i}`);
  const pal = decodePNG(png(3, 1, 4, 3, Buffer.from([0, 0x01, 0x20]), [chunk('PLTE', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9])), chunk('tRNS', Buffer.from([0]))]));
  assert.deepEqual([...pal.data], [1, 2, 3, 0, 4, 5, 6, 255, 7, 8, 9, 255]);
  const grey = decodePNG(png(1, 1, 8, 0, Buffer.from([0, 77])));
  assert.deepEqual([...grey.data], [77, 77, 77, 255]);
  assert.throws(() => decodePNG(Buffer.from('nope')), /not a PNG/);
});

await test('diff: identical → 0 changed; small change → count and box; tiny shade change under threshold ignored; size change', () => {
  const a = solid(20, 10, [255, 255, 255, 255]);
  const b = solid(20, 10, [255, 255, 255, 255]);
  assert.equal(diffImages(a, b).changed, 0);
  for (const [x, y] of [[3, 2], [5, 4]]) b.data.set([0, 0, 0, 255], (y * 20 + x) * 4);
  b.data.set([250, 250, 250, 255], (9 * 20 + 19) * 4);
  const r = diffImages(a, b);
  assert.equal(r.changed, 2);
  assert.equal(r.percent, 1);
  assert.deepEqual(r.box, { x: 3, y: 2, width: 3, height: 3 });
  assert.deepEqual([...r.diff!.data.subarray((2 * 20 + 3) * 4, (2 * 20 + 3) * 4 + 4)], [255, 0, 0, 255]);
  const bigger = diffImages(a, solid(20, 11, [255, 255, 255, 255]));
  assert.equal(bigger.sameSize, false);
});

console.log('\nAccessibility rules');

const BAD = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, user-scalable=no"></head><body>
<img src="a.png">
<img src="deco.png" alt="">
<input type="text" placeholder="Search">
<input id="e" type="email"><label for="e"></label>
<button><svg width="10" height="10"></svg></button>
<a href="/x"></a>
<div role="buton">x</div>
<h1>Shop</h1><h3>Deals</h3>
<div aria-hidden="true"><a href="/hidden">hidden link</a></div>
<span tabindex="3">odd</span>
<iframe src="/frame"></iframe>
<input aria-labelledby="nope" type="text">
<p id="dup">a</p><p id="dup">b</p>
</body></html>`;

const GOOD = `<!DOCTYPE html><html lang="hi"><head><title>दुकान</title></head><body>
<h1>दुकान</h1><h2>ऑफ़र</h2>
<img src="logo.png" alt="लोगो">
<label for="q">खोजें</label><input id="q" type="search">
<label>ईमेल <input type="email"></label>
<button aria-label="बंद करें"><svg></svg></button>
<a href="/cart">कार्ट</a>
<input type="submit">
<div aria-hidden="true"><span>सजावट</span></div>
<iframe title="नक्शा" src="/map"></iframe>
</body></html>`;

await test('a broken page triggers each rule with its WCAG criterion and impact', () => {
  const { findings } = auditHtml(BAD);
  const rules = new Set(findings.map((f) => f.rule));
  for (const r of ['html-lang', 'document-title', 'image-alt', 'label', 'button-name', 'link-name', 'aria-valid-role', 'heading-order', 'aria-hidden-focus', 'tabindex-positive', 'frame-title', 'aria-valid-reference', 'duplicate-id', 'meta-viewport']) {
    assert.ok(rules.has(r), `missing ${r}: ${[...rules].join(', ')}`);
  }
  assert.equal(findings.filter((f) => f.rule === 'image-alt').length, 1, 'alt="" is a valid decorative image');
  assert.equal(findings.find((f) => f.rule === 'image-alt')!.wcag, '1.1.1');
  assert.match(findings.find((f) => f.rule === 'label' && /placeholder/.test(f.message))!.element, /placeholder="Search"/);
  assert.equal(findings.filter((f) => f.rule === 'label').length, 3, 'placeholder-only, empty <label for>, and a missing aria-labelledby target');
  assert.equal(findings[0].impact, 'critical', 'sorted by impact');
});

await test('a correct page in Hindi passes: names come from markup, not words', () => {
  const { findings } = auditHtml(GOOD);
  assert.deepEqual(findings.map((f) => `${f.rule}: ${f.message}`), []);
});

await test('Web Vitals ratings follow the published thresholds', () => {
  assert.equal(rate('LCP', 2500), 'good');
  assert.equal(rate('LCP', 3000), 'needs improvement');
  assert.equal(rate('LCP', 4001), 'poor');
  assert.equal(rate('CLS', 0.05), 'good');
  assert.equal(rate('INP', null), 'n/a');
});

// ── Through the MCP server ──────────────────────────────────────────────────
let variant = 'A';
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url === '/bad') res.end(BAD);
  else if (req.url === '/contrast') res.end('<!DOCTYPE html><html lang="en"><head><title>C</title></head><body style="background:#fff"><h1>Fine</h1><p style="color:#bbb">Pale grey text</p><p style="color:#222">Dark text</p></body></html>');
  else res.end(`<!DOCTYPE html><html lang="en"><head><title>V</title><style>body{margin:0;background:#fff}#box{width:200px;height:100px;background:${variant === 'A' ? '#3060c0' : '#c03030'}}</style></head><body><h1>Visual</h1><div id="box"></div></body></html>`);
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

const call = async (mcp: any, name: string, args: any) => {
  const r = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: r.result.content[0].text as string, isError: !!r.result.isError };
};

try {
  console.log('\nMCP, native engine');
  const native = new MCPServer({}, 'native', { toolModules: [buildQAModule()] });

  await test('tools are listed and memora_a11y audits the loaded page', async () => {
    const list = await native['handleMessage']({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const names = list.result.tools.map((t: any) => t.name);
    for (const n of ['memora_a11y', 'memora_vitals', 'memora_visual']) assert.ok(names.includes(n), n);
    await call(native, 'memora_browse', { url: `${base}/bad` });
    const r = await call(native, 'memora_a11y', {});
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /\[critical\] image-alt \(WCAG 1\.1\.1\)/);
    assert.match(r.text, /Contrast: not measured \(needs the Chrome engine/);
    assert.match(r.text, /Automated checks find only part/);
  });

  await test('memora_vitals on native explains that Chrome is needed', async () => {
    assert.match((await call(native, 'memora_vitals', {})).text, /need the Chrome engine/);
  });

  await test('memora_visual validates names and needs a baseline before compare', async () => {
    assert.match((await call(native, 'memora_visual', { action: 'compare', name: '../x' })).text, /"name" is required/);
    assert.match((await call(native, 'memora_visual', { action: 'compare', name: 'none' })).text, /No baseline named "none"/);
    assert.match((await call(native, 'memora_visual', { action: 'list' })).text, /No baselines/);
  });

  await test('with the firewall on, a11y output is fenced as page content and baseline needs approval', async () => {
    const fw = new MCPServer({}, 'native', { firewall: { preset: 'standard' }, toolModules: [buildQAModule()] });
    await call(fw, 'memora_browse', { url: `${base}/bad` });
    assert.match((await call(fw, 'memora_a11y', {})).text, /^\[Orbis firewall\] The text between <untrusted_content_/);
    const b = await call(fw, 'memora_visual', { action: 'baseline', name: 'x' });
    assert.equal(b.isError, true);
    assert.match(b.text, /no confirmation channel/);
    await fw.close();
  });
  await native.close();

  if (!findSystemChrome()) {
    console.log('\n(Chrome not found: Chrome-engine tests skipped)');
  } else {
    console.log('\nMCP, Chrome engine');
    const chrome = new MCPServer({}, 'chrome', { toolModules: [buildQAModule()] });
    try {
      await test('contrast is measured: pale text fails, dark text passes', async () => {
        await call(chrome, 'memora_browse', { url: `${base}/contrast` });
        const r = await call(chrome, 'memora_a11y', {});
        assert.match(r.text, /color-contrast \(WCAG 1\.4\.3\): ratio [\d.]+:1, needs 4\.5:1: "Pale grey text"/);
        assert.doesNotMatch(r.text, /"Dark text"/);
        assert.match(r.text, /Contrast: \d+ text element\(s\) measured/);
      });

      await test('Web Vitals: FCP, LCP, CLS and TTFB are measured and rated', async () => {
        const r = await call(chrome, 'memora_vitals', { settleMs: 300 });
        assert.equal(r.isError, false, r.text);
        assert.match(r.text, /LCP\s+\d+ ms\s+good/);
        assert.match(r.text, /CLS\s+0\s+good/);
        assert.match(r.text, /FCP\s+\d+ ms/);
        assert.match(r.text, /TTFB\s+\d+ ms/);
        assert.match(r.text, /INP\s+n\/a\s+n\/a\s+\(no interactions yet/);
        assert.match(r.text, /not field data/);
      });

      await test('visual: baseline, unchanged compare passes, changed page fails with the changed area', async () => {
        variant = 'A';
        await call(chrome, 'memora_browse', { url: `${base}/visual` });
        assert.match((await call(chrome, 'memora_visual', { action: 'baseline', name: 'home' })).text, /Saved baseline "home" \(\d+x\d+\)/);
        const same = await call(chrome, 'memora_visual', { action: 'compare', name: 'home' });
        assert.match(same.text, /^PASS "home": 0 of \d+ pixels changed/);
        variant = 'B';
        await call(chrome, 'memora_reload', {});
        const changed = await call(chrome, 'memora_visual', { action: 'compare', name: 'home' });
        assert.match(changed.text, /^FAIL "home": \d+ of \d+ pixels changed/);
        const box = changed.text.match(/Changed area: x (\d+), y (\d+), (\d+)x(\d+) px/);
        assert.ok(box, changed.text);
        assert.equal(Number(box[3]), 200);
        assert.equal(Number(box[4]), 100);
        const diff = decodePNG(fs.readFileSync(path.join(outDir, 'visual', 'home.diff.png')));
        const o = ((Number(box[2]) + 5) * diff.width + Number(box[1]) + 5) * 4;
        assert.deepEqual([...diff.data.subarray(o, o + 4)], [255, 0, 0, 255]);
        assert.match((await call(chrome, 'memora_visual', { action: 'compare', name: 'home', maxDiffPercent: 50 })).text, /^PASS/);
        assert.match((await call(chrome, 'memora_visual', { action: 'list' })).text, /^Baselines in .*\n  home$/);
        assert.match((await call(chrome, 'memora_visual', { action: 'delete', name: 'home' })).text, /Deleted baseline "home"/);
      });
    } finally {
      await chrome.close();
    }
  }
} finally {
  site.close();
  fs.rmSync(outDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed\n`);
process.exit(0);
