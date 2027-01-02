// File uploads: page.setInputFiles, multipart form submission, page-JS FormData/DataTransfer,
// and Playwright setInputFiles over CDP (paths and in-memory buffers).
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { MemoraBrowser } from '../src/index.js';
import { CDPServer } from '../src/cdp/server.js';

type Upload = { contentType: string; fields: Record<string, string>; files: Array<{ field: string; name: string; type: string; bytes: Buffer }> };
const uploads: Upload[] = [];

const FORM_PAGE = (enctype: string, multiple = '') => `<!DOCTYPE html><html><head><title>Upload</title></head><body>
  <form id="f" method="post" action="/upload" enctype="${enctype}">
    <input type="text" name="title" value="hello">
    <input type="file" id="file" name="doc" ${multiple}>
    <button id="go" type="submit">Send</button>
  </form>
  <input type="text" id="notfile">
  <p id="out"></p>
  <script>
    document.getElementById('file').addEventListener('change', (e) => {
      const f = e.target.files[0];
      document.getElementById('out').textContent = 'changed:' + (f ? f.name + ':' + f.size : 'none');
    });
  </script>
</body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/upload') {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const contentType = String(req.headers['content-type'] || '');
    const up: Upload = { contentType, fields: {}, files: [] };
    if (contentType.startsWith('multipart/form-data')) {
      const fd = await new Request('http://x/', { method: 'POST', body: raw, headers: { 'content-type': contentType } }).formData();
      for (const [k, v] of fd.entries()) {
        if (typeof v === 'string') up.fields[k] = v;
        else up.files.push({ field: k, name: v.name, type: v.type, bytes: Buffer.from(await v.arrayBuffer()) });
      }
    } else {
      for (const [k, v] of new URLSearchParams(raw.toString())) up.fields[k] = v;
    }
    uploads.push(up);
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><head><title>Done</title></head><body><p id="r">files=${up.files.length}</p></body></html>`);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  if (url.pathname === '/multi') res.end(FORM_PAGE('multipart/form-data', 'multiple'));
  else if (url.pathname === '/urlenc') res.end(FORM_PAGE('application/x-www-form-urlencoded'));
  else res.end(FORM_PAGE('multipart/form-data'));
});

async function main() {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-upload-'));
  const txt = path.join(tmp, 'note.txt');
  fs.writeFileSync(txt, 'hello upload');
  // Binary file covering every byte value: catches any utf8/latin1 corruption on the way
  const bin = path.join(tmp, 'blob.png');
  const binBytes = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
  fs.writeFileSync(bin, binBytes);

  const browser = new MemoraBrowser({ stealth: true });
  try {
    // 1. Library API: setInputFiles + multipart submit (binary-safe)
    {
      const page = browser.newPage();
      await page.goto(`${base}/`);
      const input = page.querySelector('#file')!;
      assert.equal(input.value, '');
      await page.setInputFiles('#file', bin);
      assert.equal(input.files!.length, 1);
      assert.equal(input.files![0].name, 'blob.png');
      assert.equal(input.value, 'C:\\fakepath\\blob.png');
      assert.equal(page.querySelector('#out')!.textContent, 'changed:blob.png:512', 'change event fired with files');
      await page.activate('#go');
      const up = uploads.at(-1)!;
      assert.ok(up.contentType.startsWith('multipart/form-data; boundary='), up.contentType);
      assert.equal(up.fields.title, 'hello');
      assert.equal(up.files.length, 1);
      assert.equal(up.files[0].name, 'blob.png');
      assert.equal(up.files[0].type, 'image/png');
      assert.ok(up.files[0].bytes.equals(binBytes), 'binary bytes survive intact');
      assert.equal(page.title(), 'Done');
      console.log('  ✓ setInputFiles + multipart submit (binary-safe)');
    }

    // 2. Empty file input still sends an empty part; non-multiple rejects 2 files; non-file rejects
    {
      const page = browser.newPage();
      await page.goto(`${base}/`);
      await assert.rejects(page.setInputFiles('#file', [txt, bin]), /single file/);
      await assert.rejects(page.setInputFiles('#notfile', txt), /type "file"/);
      await page.activate('#go');
      const up = uploads.at(-1)!;
      assert.equal(up.files.length, 1);
      assert.equal(up.files[0].name, '');
      assert.equal(up.files[0].bytes.length, 0);
      console.log('  ✓ empty selection sends empty part; multiple/non-file rejected');
    }

    // 3. multiple + clearing via value = ''
    {
      const page = browser.newPage();
      await page.goto(`${base}/multi`);
      await page.setInputFiles('#file', [txt, { name: 'mem.csv', mimeType: 'text/csv', buffer: Buffer.from('a,b\n1,2') }]);
      await page.activate('#go');
      const up = uploads.at(-1)!;
      assert.deepEqual(up.files.map(f => f.name), ['note.txt', 'mem.csv']);
      assert.equal(up.files[1].type, 'text/csv');
      assert.equal(up.files[0].bytes.toString(), 'hello upload');
      console.log('  ✓ multiple files (path + buffer payload)');
    }

    // 4. urlencoded form sends the file name only
    {
      const page = browser.newPage();
      await page.goto(`${base}/urlenc`);
      await page.setInputFiles('#file', txt);
      await page.activate('#go');
      const up = uploads.at(-1)!;
      assert.ok(up.contentType.startsWith('application/x-www-form-urlencoded'));
      assert.equal(up.fields.doc, 'note.txt');
      console.log('  ✓ urlencoded form sends file name');
    }

    // 5. Page JS: DataTransfer -> input.files, new FormData(form), fetch(body: FormData)
    {
      const page = browser.newPage();
      await page.goto(`${base}/`);
      const result = JSON.parse(await page.sandbox.evaluateRaw(`(async () => {
        const dt = new DataTransfer();
        dt.items.add(new File(['from js'], 'js.txt', { type: 'text/plain' }));
        const input = document.getElementById('file');
        input.files = dt.files;
        const fd = new FormData(document.getElementById('f'));
        const r = await fetch('/upload', { method: 'POST', body: fd });
        return JSON.stringify({ len: input.files.length, name: input.files.item(0).name, status: r.status, keys: [...fd.keys()] });
      })()`));
      assert.equal(result.len, 1);
      assert.equal(result.name, 'js.txt');
      assert.equal(result.status, 200);
      assert.deepEqual(result.keys, ['title', 'doc']);
      const up = uploads.at(-1)!;
      assert.equal(up.files[0].name, 'js.txt');
      assert.equal(up.files[0].bytes.toString(), 'from js');
      console.log('  ✓ page JS: DataTransfer, new FormData(form), fetch upload');
    }
  } finally {
    await browser.close();
  }

  // 6. Playwright over CDP: path and buffer payloads
  {
    const PORT = 9248;
    const cdpBrowser = new MemoraBrowser({ port: PORT, stealth: true });
    const cdp = new CDPServer(cdpBrowser);
    await cdp.start();
    const pw = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    try {
      const ctx = pw.contexts()[0] ?? await pw.newContext();
      const page = ctx.pages()[0] ?? await ctx.newPage();
      await page.goto(`${base}/`);
      // Raw CDP DOM.setFileInputFiles (what Puppeteer's elementHandle.uploadFile sends)
      const session = await ctx.newCDPSession(page);
      const { root } = await session.send('DOM.getDocument');
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#file' });
      await session.send('DOM.setFileInputFiles', { nodeId, files: [bin] });
      assert.equal(await page.locator('#out').textContent(), 'changed:blob.png:512');
      await Promise.all([page.waitForURL('**/upload'), page.click('#go')]);
      const up = uploads.at(-1)!;
      assert.ok(up.files[0].bytes.equals(binBytes), 'CDP upload bytes intact');
      console.log('  ✓ CDP DOM.setFileInputFiles (Puppeteer path) + Playwright submit');

      // Non-file node is rejected
      await page.goto(`${base}/`);
      const { root: root2 } = await session.send('DOM.getDocument');
      const { nodeId: textId } = await session.send('DOM.querySelector', { nodeId: root2.nodeId, selector: '#notfile' });
      await assert.rejects(session.send('DOM.setFileInputFiles', { nodeId: textId, files: [bin] }), /type "file"/);
      console.log('  ✓ CDP rejects non-file input');

      // Playwright's own setInputFiles (its injected script checks element.tagName === "INPUT")
      await page.goto(`${base}/`);
      await page.locator('#file').setInputFiles(bin);
      assert.equal(await page.locator('#out').textContent(), 'changed:blob.png:512');
      await Promise.all([page.waitForURL('**/upload'), page.click('#go')]);
      assert.ok(uploads.at(-1)!.files[0].bytes.equals(binBytes), 'Playwright path upload bytes intact');
      console.log('  ✓ Playwright locator.setInputFiles(path)');

      await page.goto(`${base}/multi`);
      await page.locator('#file').setInputFiles([
        { name: 'pw.txt', mimeType: 'text/plain', buffer: Buffer.from('from playwright') },
        { name: 'pw2.bin', mimeType: 'application/octet-stream', buffer: binBytes },
      ]);
      await Promise.all([page.waitForURL('**/upload'), page.click('#go')]);
      const pwUp = uploads.at(-1)!;
      assert.deepEqual(pwUp.files.map(f => f.name), ['pw.txt', 'pw2.bin']);
      assert.equal(pwUp.files[0].bytes.toString(), 'from playwright');
      assert.ok(pwUp.files[1].bytes.equals(binBytes), 'Playwright buffer upload bytes intact');
      console.log('  ✓ Playwright locator.setInputFiles(buffers, multiple)');

      // tagName as browsers report it
      await page.goto(`${base}/`);
      assert.deepEqual(await page.evaluate(`(() => {
        const f = document.querySelector('#file');
        const ns = 'http://www.w3.org/2000/svg'; const svg = document.createElementNS(ns, 'svg'); const path = document.createElementNS(ns, 'path'); svg.appendChild(path);
        return [f.tagName, document.createElement('div').tagName, f.localName, f.nodeName, svg.tagName, path.tagName, document.createElement('svg').tagName];
      })()`), ['INPUT', 'DIV', 'input', 'INPUT', 'svg', 'path', 'SVG']);
      console.log('  ✓ tagName uppercase, localName lowercase');
    } finally {
      await pw.close().catch(() => {});
      await cdp.stop?.();
      await cdpBrowser.close();
    }
  }

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nFile upload tests passed');
}

main().then(() => process.exit(0), (err) => {
  console.error(err);
  server.close();
  process.exit(1);
});
