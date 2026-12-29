// Flight Recorder failure snapshots (HTML+CSS, script-free) and the Chrome retry hook.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { createChromeRetryHook } from '../src/engine/chrome-retry.js';
import { findSystemChrome } from '../src/engine/chrome-engine.js';
import { buildDomSnapshot, generateReplayHtml } from '../src/recorder/index.js';
import { chromium } from 'playwright-core';
import { MemoraBrowser } from '../src/index.js';
import { CDPServer } from '../src/cdp/server.js';

let cssRequests = 0;
const PAGE = `<!DOCTYPE html><html><head><title>Checkout</title>
  <link rel="stylesheet" href="/css/site.css">
  <meta http-equiv="refresh" content="5;url=/elsewhere">
  <script>window.ran = true;</script>
</head><body>
  <ul class="nav"><li><a href="javascript:alert(1)">bad</a></li></ul>
  <button id="pay" onclick="this.dataset.clicked='1'">Pay</button>
  <noscript>enable js</noscript>
  <script>document.body.dataset.x = '1';</script>
</body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/css/site.css') {
    cssRequests++;
    res.writeHead(200, { 'content-type': 'text/css' });
    res.end('.nav > li { color: red; } body { background: url(../img/bg.png); }');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(PAGE);
});

async function main() {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-traces-'));

  // 1. No recording, no hook: a failing act throws as before and costs nothing extra
  {
    const engine = new NativeEngineAdapter();
    await engine.goto(`${base}/`);
    const loaded = cssRequests;
    await assert.rejects(engine.act('#missing', 'click'), /not found/);
    assert.equal(cssRequests, loaded, 'no stylesheet fetch on the failure path when recording is off');
    await engine.close();
    console.log('  ✓ recording off: no snapshot work');
  }

  // 2. Recording on: failure step carries a script-free HTML+CSS snapshot, saved immediately
  {
    const engine = new NativeEngineAdapter();
    const session = engine.enableRecording('checkout-test', { traceDir });
    await engine.goto(`${base}/`);
    await engine.act('#pay', 'click');
    await assert.rejects(engine.act('#missing', 'click'), /not found/);

    const jsonPath = path.join(traceDir, `${session.id}.json`);
    assert.ok(fs.existsSync(jsonPath), 'trace saved at failure time, before the session ends');
    const trace = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(trace.steps.length, 3, 'navigation + click + failed click');
    assert.equal(trace.steps[0].action, undefined, 'navigation step');
    assert.match(trace.steps[0].actionMapText, /Pay/, 'navigation step carries the action map');
    assert.equal(trace.steps[1].action.success, true);
    assert.ok(trace.steps[1].actionMapText, 'action step carries the action map');
    const step = trace.steps[2];
    assert.ok(step.actionMapText, 'failed step carries the action map');
    assert.equal(step.action.success, false);
    assert.match(step.action.error, /not found/);
    const snap = step.domSnapshot;
    assert.ok(snap, 'failure step has a DOM snapshot');
    assert.equal(snap.inlinedStylesheets, 1);
    assert.ok(snap.html.includes('.nav > li { color: red; }'), 'CSS inlined verbatim (no entity escaping)');
    assert.ok(snap.html.includes(`url(${base}/img/bg.png)`), 'CSS url() made absolute against the sheet');
    assert.ok(snap.html.includes(`<base href="${base}/"`), 'base href set');
    assert.ok(!/<script/i.test(snap.html), 'no <script> in snapshot');
    assert.ok(!/<noscript/i.test(snap.html), 'no <noscript>');
    assert.ok(!/onclick/i.test(snap.html), 'no inline handlers');
    assert.ok(!/javascript:/i.test(snap.html), 'no javascript: URLs');
    assert.ok(!/http-equiv="refresh"/i.test(snap.html), 'no meta refresh');
    assert.ok(!/<link[^>]+stylesheet/i.test(snap.html), 'inlined <link> removed');
    assert.ok(snap.html.includes('id="pay"'), 'page markup kept');

    const replay = fs.readFileSync(path.join(traceDir, `${session.id}.html`), 'utf8');
    assert.ok(replay.includes('id="failure-frame" sandbox=""'), 'replay renders the snapshot in a sandboxed iframe');
    assert.ok(!replay.includes('<script>window.ran'), 'page scripts are not live in the replay file');

    const ended = engine.stopRecording();
    assert.equal(ended?.steps.length, 3);
    await engine.close();
    console.log('  ✓ failure snapshot: HTML+CSS inlined, scripts/handlers stripped, saved at failure time');
  }

  // 3. Failure hook: success -> error says it works in Chrome; recorded as retry
  {
    const engine = new NativeEngineAdapter();
    const session = engine.enableRecording(undefined, { traceDir });
    let seen: any = null;
    engine.setFailureHook(async (ctx) => { seen = ctx; return { success: true, url: ctx.url, title: 'ok' }; });
    await engine.goto(`${base}/`);
    await engine.getSemanticSnapshot();
    await assert.rejects(engine.act('#gone', 'click'), /Chrome retry: the same action succeeded in Chrome/);
    assert.equal(seen.selector, '#gone');
    assert.equal(seen.url, `${base}/`);
    assert.ok(Array.isArray(seen.cookies));
    const trace = engine.stopRecording()!;
    const last = trace.steps.at(-1)!;
    assert.equal(last.retry?.engine, 'chrome');
    assert.equal(last.retry?.success, true);

    // Hook that throws: recorded as a failed retry, original error surfaces
    engine.enableRecording(undefined, { traceDir });
    engine.setFailureHook(async () => { throw new Error('chrome crashed'); });
    await assert.rejects(engine.act('#gone', 'click'), (e: any) => /not found/.test(e.message) && !/Chrome retry/.test(e.message));
    const t2 = engine.stopRecording()!;
    assert.equal(t2.steps.at(-1)!.retry?.success, false);
    assert.equal(t2.steps.at(-1)!.retry?.error, 'chrome crashed');
    await engine.close();
    void session;
    console.log('  ✓ failure hook: retry outcome recorded; success reported as engine gap');
  }

  // 4. Snapshot size cap
  {
    const big = `<html><head></head><body>${'<p>x</p>'.repeat(5000)}</body></html>`;
    const snap = buildDomSnapshot({ html: big, url: 'https://example.com/', maxBytes: 1000 });
    assert.equal(snap.truncated, true);
    assert.ok(snap.bytes < 1100);
    console.log('  ✓ snapshot truncated at the size cap');
  }

  // 5. Replay escapes page-controlled text (title/error/value)
  {
    const html = generateReplayHtml({
      id: 'x', startedAt: new Date().toISOString(), initialUrl: 'about:blank',
      steps: [{ index: 0, timestamp: 0, elapsedMs: 0, url: 'u', title: '<img src=x onerror=alert(1)>',
        action: { type: 'click', target: '<b>t</b>', success: false, error: '</script><script>alert(1)</script>' } }],
    });
    assert.ok(!html.includes('</script><script>alert(1)'), 'embedded JSON cannot close the script tag');
    console.log('  ✓ replay payload safely embedded');
  }

  // 6. Real Chrome retry (only when Chrome/Edge is installed): element missing in both -> retry fails
  if (findSystemChrome()) {
    const hook = createChromeRetryHook({}, { timeoutMs: 15000 });
    const out = await hook({ target: '#nope', selector: '#nope', type: 'click', error: 'x', url: `${base}/`, cookies: [] });
    assert.equal(out?.success, false);
    const ok = await hook({ target: '#pay', selector: '#pay', type: 'click', error: 'x', url: `${base}/`, cookies: [] });
    assert.equal(ok?.success, true, ok?.error);
    console.log('  ✓ real Chrome retry: missing element fails, existing element passes');
  } else {
    console.log('  - real Chrome retry skipped (no Chrome/Edge found)');
  }

  // 7. Playwright over CDP: page.screenshot() is a real rendered PNG (Chrome/Edge installed),
  //    and Orbis.captureDomSnapshot returns the snapshot
  if (findSystemChrome()) {
    const PORT = 9249;
    const cdpBrowser = new MemoraBrowser({ port: PORT, stealth: true });
    const cdp = new CDPServer(cdpBrowser);
    await cdp.start();
    const pw = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    try {
      const ctx = pw.contexts()[0] ?? await pw.newContext();
      const page = await ctx.newPage();
      await page.goto(`${base}/`);
      const png = await page.screenshot();
      assert.equal(png.subarray(1, 4).toString('latin1'), 'PNG');
      const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
      assert.deepEqual([width, height], [1280, 720], 'viewport-sized screenshot, not the 1x1 placeholder');
      const session = await ctx.newCDPSession(page);
      const { snapshot } = await session.send('Orbis.captureDomSnapshot' as any) as any;
      assert.ok(snapshot.html.includes('id="pay"') && !/<script/i.test(snapshot.html));
      console.log(`  ✓ Playwright page.screenshot(): real ${width}x${height} PNG; Orbis.captureDomSnapshot over CDP`);
    } finally {
      await pw.close().catch(() => {});
      await cdp.stop();
      await cdpBrowser.close();
    }
  } else {
    console.log('  - CDP screenshot render skipped (no Chrome/Edge found)');
  }

  // 8. Playwright trace snapshots: its in-page snapshot streamer (from playwright-core) runs on Memora's DOM
  {
    const bundle = fs.readFileSync(path.join(process.cwd(), 'node_modules/playwright-core/lib/coreBundle.js'), 'utf8');
    const start = bundle.indexOf('function frameSnapshotStreamer');
    assert.ok(start > 0, 'playwright-core snapshot streamer found');
    const streamer = bundle.slice(start, bundle.indexOf(String.fromCharCode(10) + '}' + String.fromCharCode(10), start) + 2);
    const b = new MemoraBrowser({ stealth: true });
    const p = b.newPage();
    p.setContent('<!DOCTYPE html><html><head><title>T</title><style>p > b{color:red}</style></head><body><p id="x" class="c">hi <b>there</b></p><input value="v"><script>1</script></body></html>', 'http://example.com/a/');
    p.sandbox.evaluateRaw(`(${streamer})("__pw_streamer", true)`);
    const snap = p.sandbox.evaluateRaw(`JSON.stringify(window["__pw_streamer"].captureSnapshot("s1"))`);
    const data = JSON.parse(snap);
    const html = JSON.stringify(data.html);
    assert.equal(data.doctype, 'html');
    assert.equal(data.url, 'http://example.com/a/');
    assert.ok(html.includes('["BASE",{"href":"http://example.com/a/"}]'), 'base href = document.baseURI');
    assert.ok(html.includes('"id":"x","class":"c"'), 'attributes via NamedNodeMap');
    assert.ok(html.includes('"__playwright_value_":"v"'), 'input value captured');
    assert.ok(html.includes('p > b{color:red}'), 'style text captured verbatim');
    assert.ok(!html.includes('SCRIPT'), 'scripts skipped');
    // NamedNodeMap behaviour page code relies on
    const nnm = p.sandbox.evaluateRaw(`(() => { const a = document.getElementById('x').attributes;
      return JSON.stringify([a.length, a[0].name, a.item(1).value, a.getNamedItem('id').value, [...a].map(x => x.name), a.id && a.id.value, JSON.stringify(a[0])]); })()`);
    assert.deepEqual(JSON.parse(nnm), [2, 'id', 'c', 'x', ['id', 'class'], 'x', '{}']);
    assert.equal(p.sandbox.evaluateRaw(`document.createElement('div').ownerDocument === document`), true, 'detached element keeps ownerDocument');
    await b.close();
    console.log('  ✓ Playwright trace snapshot streamer runs on Memora DOM (NamedNodeMap, baseURI, doctype, ownerDocument)');
  }

  server.close();
  fs.rmSync(traceDir, { recursive: true, force: true });
  console.log('\nFailure snapshot tests passed');
}

main().then(() => process.exit(0), (err) => {
  console.error(err);
  server.close();
  process.exit(1);
});
