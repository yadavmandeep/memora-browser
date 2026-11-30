// document.cookie bound to the context's CookieJar (browser rules) and WebSocket for page JS
// (relative URLs, handshake cookies/Origin, listener errors contained, closed on navigation, firewall).
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { MemoraBrowser } from '../src/index.js';
import { CookieJar } from '../src/network/cookie-jar.js';

const seenCookies: string[] = [];
const handshakes: Array<{ cookie?: string; origin?: string; ua?: string; protocol?: string }> = [];
let serverCloses = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/echo-cookie') {
    seenCookies.push(String(req.headers.cookie || ''));
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(String(req.headers.cookie || ''));
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/html',
    'set-cookie': ['sid=abc; HttpOnly; Path=/', 'theme=dark; Path=/'],
  });
  res.end('<!DOCTYPE html><html><head><title>App</title></head><body><p id="o"></p></body></html>');
});

const wss = new WebSocketServer({ server, path: '/ws', handleProtocols: (p) => (p.has('chat') ? 'chat' : false) });
wss.on('connection', (sock, req) => {
  handshakes.push({ cookie: req.headers.cookie, origin: req.headers.origin, ua: req.headers['user-agent'], protocol: sock.protocol });
  sock.on('message', (data, isBinary) => sock.send(isBinary ? data : `echo:${data.toString()}`, { binary: isBinary }));
  sock.on('close', () => { serverCloses++; });
});

async function main() {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  const browser = new MemoraBrowser({ stealth: true });
  const run = (page: any, code: string) => page.sandbox.evaluateRaw(code);

  try {
    // ---------- document.cookie ----------
    const page = browser.newPage();
    await page.goto(`${base}/`);
    assert.equal(run(page, 'document.cookie'), 'theme=dark', 'HttpOnly cookie hidden from scripts');

    run(page, `document.cookie = "a=1; path=/"; document.cookie = "b=2"`);
    assert.deepEqual(run(page, 'document.cookie').split('; ').sort(), ['a=1', 'b=2', 'theme=dark']);
    assert.equal(await run(page, `fetch('/echo-cookie').then(r => r.text())`).then((t: string) => t.split('; ').sort().join('; ')),
      'a=1; b=2; sid=abc; theme=dark', 'script cookies sent on requests, HttpOnly too');
    console.log('  ✓ document.cookie read/write, HttpOnly hidden but still sent');

    run(page, `document.cookie = "sid=hacked"; document.cookie = "evil=1; HttpOnly"`);
    assert.equal(page.fetcher.cookieJar.get('sid', `${base}/`), 'abc', 'script cannot overwrite HttpOnly cookie');
    assert.equal(page.fetcher.cookieJar.get('evil', `${base}/`), undefined, 'script cannot set HttpOnly');
    run(page, `document.cookie = "sid=; Max-Age=0"`);
    assert.equal(page.fetcher.cookieJar.get('sid', `${base}/`), 'abc', 'script cannot delete HttpOnly cookie');
    console.log('  ✓ HttpOnly cookies protected from scripts');

    run(page, `document.cookie = "a=; Max-Age=0"; document.cookie = "p=1; path=/admin"`);
    assert.deepEqual(run(page, 'document.cookie').split('; ').sort(), ['b=2', 'theme=dark'], 'deleted + path-scoped cookie not visible');
    assert.equal(page.fetcher.cookieJar.get('p', `${base}/admin/x`), '1');
    console.log('  ✓ Max-Age=0 deletes; Path scoping respected');

    // Secure: only from a secure origin (127.0.0.1/localhost count as secure)
    const jar = new CookieJar();
    jar.setFromScript('s=1; Secure', 'http://example.com/');
    jar.setFromScript('t=1; Secure', 'https://example.com/');
    assert.equal(jar.get('s', 'https://example.com/'), undefined);
    assert.equal(jar.get('t', 'https://example.com/'), '1');
    console.log('  ✓ Secure cookies only from secure origins');

    const blank = browser.newPage();
    blank.setContent('<html><body><script>document.cookie = "z=1"; window.c = document.cookie;</script></body></html>');
    assert.equal(run(blank, 'window.c'), '', 'about:blank has no cookies');
    assert.ok(!blank.fetcher.cookieJar.list().some((c: any) => c.name === 'z'), 'write on about:blank ignored');
    console.log('  ✓ about:blank: empty, writes ignored');

    // ---------- WebSocket ----------
    const reply = await run(page, `new Promise((resolve, reject) => {
      const ws = new WebSocket('/ws', 'chat');
      if (ws.url !== 'ws://127.0.0.1:${port}/ws') reject(new Error('url ' + ws.url));
      if (ws.readyState !== WebSocket.CONNECTING) reject(new Error('state'));
      ws.onopen = () => ws.send('hi');
      ws.addEventListener('message', (e) => { resolve(JSON.stringify({ data: e.data, proto: ws.protocol, state: ws.readyState, target: e.target === ws, origin: e.origin })); ws.close(); });
      ws.onerror = () => reject(new Error('ws error'));
      setTimeout(() => reject(new Error('timeout')), 5000);
    })`);
    const r = JSON.parse(reply);
    assert.equal(r.data, 'echo:hi');
    assert.equal(r.proto, 'chat');
    assert.equal(r.state, 1);
    assert.equal(r.target, true);
    assert.equal(r.origin, `ws://127.0.0.1:${port}`);
    const hs = handshakes.at(-1)!;
    assert.equal(hs.origin, base, 'Origin header is the page origin');
    assert.match(hs.cookie || '', /sid=abc/, 'handshake carries cookies (HttpOnly included)');
    assert.match(hs.ua || '', /Mozilla/, 'browser User-Agent');
    console.log('  ✓ WebSocket: relative URL, subprotocol, echo, handshake cookies/Origin/UA');

    // Binary
    const bin = await run(page, `new Promise((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:${port}/ws');
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => ws.send(new Uint8Array([1, 2, 255]));
      ws.onmessage = (e) => { resolve(Array.from(new Uint8Array(e.data)).join(',')); ws.close(); };
      setTimeout(() => reject(new Error('timeout')), 5000);
    })`);
    assert.equal(bin, '1,2,255');
    console.log('  ✓ binary frames (arraybuffer)');

    // A throwing listener is a page error, not a host crash
    const errors: string[] = [];
    page.onConsole((type: string, args: any[]) => { if (type === 'error') errors.push(args.map(String).join(' ')); });
    const after = await run(page, `new Promise((resolve, reject) => {
      const ws = new WebSocket('/ws');
      let n = 0;
      ws.onopen = () => { ws.send('1'); ws.send('2'); };
      ws.onmessage = (e) => { n++; if (n === 1) throw new Error('listener boom'); resolve(e.data); ws.close(); };
      setTimeout(() => reject(new Error('timeout')), 5000);
    })`);
    assert.equal(after, 'echo:2', 'socket keeps working after a listener threw');
    assert.ok(errors.some(e => /listener boom/.test(e)), 'listener error reported to the page console');
    console.log('  ✓ listener exception contained and reported');

    // Invalid URLs / close codes throw like browsers
    assert.equal(run(page, `(() => { try { new WebSocket('ftp://x/'); } catch (e) { return e.name; } })()`), 'SyntaxError');
    assert.equal(run(page, `(() => { try { new WebSocket('/ws#frag'); } catch (e) { return e.name; } })()`), 'SyntaxError');
    assert.equal(run(page, `(() => { const ws = new WebSocket('/ws'); try { ws.send('x'); } catch (e) { ws.close(); return e.name; } })()`), 'InvalidStateError');
    console.log('  ✓ browser-compatible errors (bad scheme, fragment, send while CONNECTING)');

    // Navigation closes open sockets
    await run(page, `new Promise((resolve) => { window.keep = new WebSocket('/ws'); window.keep.onopen = resolve; })`);
    const closesBefore = serverCloses;
    await page.goto(`${base}/`);
    for (let i = 0; i < 50 && serverCloses === closesBefore; i++) await new Promise(r => setTimeout(r, 50));
    assert.ok(serverCloses > closesBefore, 'socket closed on navigation');
    console.log('  ✓ open sockets closed when the page navigates');
  } finally {
    await browser.close();
  }

  // Firewall domain rules apply to WebSocket
  {
    const fw = new MemoraBrowser({ stealth: true, network: { domainPolicy: { block: ['blocked.test'] } } as any });
    const page = fw.newPage();
    await page.goto(`${base}/`);
    const res = page.sandbox.evaluateRaw(`(() => { try { new WebSocket('ws://blocked.test/'); return 'opened'; } catch (e) { return 'blocked: ' + e.message; } })()`);
    assert.match(res, /^blocked/);
    await fw.close();
    console.log('  ✓ firewall domain rules block WebSocket targets');
  }

  wss.close();
  server.close();
  console.log('\ndocument.cookie + WebSocket tests passed');
}

main().then(() => process.exit(0), (err) => {
  console.error(err);
  process.exit(1);
});
