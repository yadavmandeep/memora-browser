/**
 * The rules between sites: CORS, SameSite cookies, Referer and Sec-Fetch-Site. The same pages run in the native engine
 * and in Chrome, and both have to give the same answers
 *   npm run test:cors      (compares with Chrome or Edge when one is installed; ORBIS_SKIP_CHROME=1 leaves it out)
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ChromeEngine } from '../src/engine/chrome-engine.js';
import { NativeEngineAdapter } from '../src/engine/native-adapter.js';
import { CookieJar } from '../src/network/cookie-jar.js';
import { SessionImporter } from '../src/vault/importer.js';
import { isPublicSuffix, referrerFor, sameSite } from '../src/network/site.js';

let passed = 0;
async function test(name: string, fn: () => unknown) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

// ---- Two servers. "localhost" and "127.0.0.1" are two sites; two ports of one host are two origins of one site
const seen: { method: string; path: string; headers: http.IncomingHttpHeaders }[] = [];
const PAGES: Record<string, string> = {};
const handler: http.RequestListener = (req, res) => {
  const url = new URL(req.url!, 'http://x');
  const q = url.searchParams;
  if (req.url !== '/favicon.ico') seen.push({ method: req.method!, path: req.url!, headers: req.headers });
  if (url.pathname in PAGES) {
    res.setHeader('content-type', 'text/html');
    if (q.get('policy')) res.setHeader('referrer-policy', q.get('policy')!);
    res.end(PAGES[url.pathname]);
    return;
  }
  const allow = q.get('allow');
  if (allow) res.setHeader('access-control-allow-origin', allow === 'me' ? req.headers.origin ?? 'none' : allow);
  if (q.has('creds')) res.setHeader('access-control-allow-credentials', 'true');
  if (q.get('expose')) res.setHeader('access-control-expose-headers', q.get('expose')!);
  for (const c of q.getAll('set')) res.appendHeader('set-cookie', c);
  if (req.method === 'OPTIONS') {
    if (q.get('methods')) res.setHeader('access-control-allow-methods', q.get('methods')!);
    if (q.get('headers')) res.setHeader('access-control-allow-headers', q.get('headers')!);
    if (q.get('age')) res.setHeader('access-control-max-age', q.get('age')!);
    res.writeHead(Number(q.get('preflight') ?? 204)).end();
    return;
  }
  if (q.get('to')) { res.writeHead(Number(q.get('code') ?? 302), { location: q.get('to')! }).end(); return; }
  const h = req.headers;
  res.setHeader('x-one', '1');
  res.setHeader('x-two', '2');
  if (url.pathname === '/lib.js') { res.setHeader('content-type', 'text/javascript'); res.end(q.get('code') ?? 'window.lib = 1; export default 1;'.replace(q.has('classic') ? ' export default 1;' : '', '')); return; }
  if (url.pathname === '/events') { res.setHeader('content-type', 'text/event-stream'); res.end('data: hello\n\n'); return; }
  const html = url.pathname === '/show';
  res.setHeader('content-type', html ? 'text/html' : 'application/json');
  const said = JSON.stringify({
    method: req.method, cookie: (h.cookie ?? '').split('; ').sort().join('; '), origin: h.origin ?? null, referer: h.referer ?? null,
    site: h['sec-fetch-site'] ?? null, auth: h.authorization ?? null,
  });
  res.end(html ? `<pre>${said}</pre>` : said);
};
const listen = async () => {
  const s = http.createServer(handler);
  await new Promise<void>(r => s.listen(0, r));
  return { s, port: (s.address() as AddressInfo).port };
};
const [one, two] = [await listen(), await listen()];
const HOME = `http://localhost:${one.port}`;
const NEAR = `http://localhost:${two.port}`;
const FAR = `http://127.0.0.1:${two.port}`;
// Ports differ from run to run
const tidy = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(HOME, 'HOME').replaceAll(NEAR, 'NEAR').replaceAll(FAR, 'FAR'));

PAGES['/page'] = '<title>Page</title><p id="out"></p>';
PAGES['/frame'] = `<title>Frame</title><script>
  document.cookie = 'fromframe=1';
  fetch('/echo').then(r => r.json()).then(r => parent.postMessage({ sent: r.cookie, readable: document.cookie }, '*'));</script>`;
PAGES['/embeds'] = `<title>Embeds</title><script>addEventListener('message', e => { window.fromFrame = e.data; });</script><iframe src="${FAR}/frame"></iframe>`;
PAGES['/links'] = `<title>Links</title><a id="get" href="${FAR}/show">go</a><a id="quiet" rel="noreferrer" href="${FAR}/show">go</a>
  <a id="round" href="${NEAR}/show">go</a>
  <form method="post" action="${FAR}/show"><button id="post">post</button></form>`;
PAGES['/worker'] = '<title>Worker</title>';

// What a request looks like to the page: the answer or the error
const PROBE = `async (url, init) => { try {
  const r = await fetch(url, init);
  let body = null; try { body = await r.json(); } catch {}
  return { type: r.type, status: r.status, ok: r.ok, url: r.url, redirected: r.redirected, one: r.headers.get('x-one'), two: r.headers.get('x-two'), body };
} catch (e) { return { error: e.name }; } }`;

const q = (params: Record<string, string | string[]>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const one of [v].flat()) p.append(k, one);
  return `?${p}`;
};
const REQUESTS: Record<string, [string, unknown?]> = {
  'same origin': [`${HOME}/echo`],
  'same origin POST': [`${HOME}/echo`, { method: 'POST', body: 'x' }],
  'other origin without permission': [`${NEAR}/echo`],
  'other site without permission': [`${FAR}/echo`],
  'allowed for all': [`${FAR}/echo${q({ allow: '*' })}`],
  'allowed for the page': [`${FAR}/echo${q({ allow: 'me' })}`],
  'allowed for another page': [`${FAR}/echo${q({ allow: 'https://example.com' })}`],
  'an exposed header': [`${FAR}/echo${q({ allow: '*', expose: 'X-One' })}`],
  'all headers exposed': [`${FAR}/echo${q({ allow: '*', expose: '*' })}`],
  'cookies, answer to all': [`${NEAR}/echo${q({ allow: '*', creds: '' })}`, { credentials: 'include' }],
  'cookies without the credentials header': [`${NEAR}/echo${q({ allow: 'me' })}`, { credentials: 'include' }],
  'cookies, same site': [`${NEAR}/echo${q({ allow: 'me', creds: '' })}`, { credentials: 'include' }],
  'cookies, other site': [`${FAR}/echo${q({ allow: 'me', creds: '' })}`, { credentials: 'include' }],
  'cookies left out': [`${HOME}/echo`, { credentials: 'omit' }],
  'no-cors': [`${FAR}/echo`, { mode: 'no-cors' }],
  'no-cors, same origin': [`${HOME}/echo`, { mode: 'no-cors' }],
  'no-cors PUT': [`${FAR}/echo`, { mode: 'no-cors', method: 'PUT' }],
  'mode same-origin': [`${NEAR}/echo${q({ allow: '*' })}`, { mode: 'same-origin' }],
  'JSON without a preflight answer': [`${FAR}/echo${q({ allow: '*' })}`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }],
  'JSON': [`${FAR}/echo${q({ allow: '*', headers: 'content-type' })}`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } }],
  'form content needs no preflight': [`${FAR}/echo${q({ allow: '*' })}`, { method: 'POST', body: 'a=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }],
  'PUT not allowed': [`${FAR}/echo${q({ allow: '*', methods: 'PATCH' })}`, { method: 'PUT' }],
  'PUT': [`${FAR}/echo${q({ allow: '*', methods: 'PUT' })}`, { method: 'PUT' }],
  'PUT, any method': [`${FAR}/echo${q({ allow: '*', methods: '*' })}`, { method: 'PUT' }],
  'PUT with cookies, "any" does not count': [`${NEAR}/echo${q({ allow: 'me', creds: '', methods: '*' })}`, { method: 'PUT', credentials: 'include' }],
  'preflight answered with an error': [`${FAR}/echo${q({ allow: '*', methods: 'PUT', preflight: '404' })}`, { method: 'PUT' }],
  'own header': [`${FAR}/echo${q({ allow: '*', headers: 'x-own' })}`, { headers: { 'X-Own': '1' } }],
  'any header': [`${FAR}/echo${q({ allow: '*', headers: '*' })}`, { headers: { 'X-Other': '1' } }],
  'Authorization has to be named': [`${FAR}/echo${q({ allow: '*', headers: 'x-own' })}`, { headers: { Authorization: 'Bearer t' } }],
  'Authorization': [`${FAR}/echo${q({ allow: '*', headers: 'authorization' })}`, { headers: { Authorization: 'Bearer t' } }],
  'headers a page cannot set': [`${HOME}/echo`, { method: 'POST', headers: { Origin: 'https://bank.example', Referer: 'https://bank.example/', Cookie: 'x=1' } }],
  'redirect to an origin without permission': [`${HOME}/echo${q({ to: `${FAR}/echo` })}`],
  'redirect to an origin that allows it': [`${HOME}/echo${q({ to: `${FAR}/echo${q({ allow: '*' })}` })}`],
  'redirect that itself is not allowed': [`${FAR}/echo${q({ to: `${FAR}/echo${q({ allow: '*' })}` })}`],
  'redirect from one origin to another': [`${NEAR}/echo${q({ allow: '*', to: `${FAR}/echo${q({ allow: '*' })}` })}`],
  'redirect back home': [`${FAR}/echo${q({ allow: '*', to: `${HOME}/echo${q({ allow: 'null' })}` })}`],
  'Authorization stays behind': [`${HOME}/echo${q({ to: `${FAR}/echo${q({ allow: '*' })}` })}`, { headers: { Authorization: 'Bearer t' } }],
  'POST turns into GET': [`${HOME}/echo${q({ to: `${HOME}/echo` })}`, { method: 'POST', body: 'x' }],
  'POST stays POST': [`${HOME}/echo${q({ to: `${HOME}/echo`, code: '307' })}`, { method: 'POST', body: 'x' }],
  'redirect: error': [`${HOME}/echo${q({ to: `${HOME}/echo` })}`, { redirect: 'error' }],
  'redirect: manual': [`${HOME}/echo${q({ to: `${HOME}/echo` })}`, { redirect: 'manual' }],
  'no referrer': [`${HOME}/echo`, { referrerPolicy: 'no-referrer' }],
  'origin only': [`${HOME}/echo`, { referrerPolicy: 'origin' }],
  'whole address': [`${FAR}/echo${q({ allow: '*' })}`, { referrerPolicy: 'unsafe-url' }],
};

type Engine = any;
const settle = (ms: number) => new Promise(r => setTimeout(r, ms));
async function valueOf(engine: Engine, expression: string): Promise<any> {
  await engine.evaluate(`window.__r = undefined; Promise.resolve(${expression}).then(v => { window.__r = JSON.stringify({ v }); }, e => { window.__r = JSON.stringify({ v: 'ERROR ' + e }); }); 0`);
  for (let i = 0; i < 200; i++) {
    let r = await engine.evaluate('window.__r');
    if (r && typeof r === 'object' && 'result' in r) r = r.result;
    if (typeof r === 'string' && /^["{]/.test(r)) { const parsed = JSON.parse(r); return tidy((typeof parsed === 'string' ? JSON.parse(parsed) : parsed).v); }
    await settle(25);
  }
  throw new Error(`no answer: ${expression.slice(0, 100)}`);
}

const SETS = q({ set: ['strict=1; SameSite=Strict', 'lax=1; SameSite=Lax', 'none=1; SameSite=None; Secure', 'noneplain=1; SameSite=None', 'unset=1'] });

// Everything both engines are asked, as one object to compare
async function answers(engine: Engine): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  await engine.goto(`${FAR}/echo${SETS}`);
  await engine.goto(`${HOME}/echo${SETS}`);
  await engine.goto(`${HOME}/page?secret=1#part`);
  for (const [name, [url, init]] of Object.entries(REQUESTS)) out[name] = await valueOf(engine, `(${PROBE})(${JSON.stringify(url)}, ${JSON.stringify(init)})`);

  const xhr = (url: string, creds = false) => valueOf(engine, `new Promise(done => { const x = new XMLHttpRequest(); x.open('GET', ${JSON.stringify(url)}); x.withCredentials = ${creds};
    x.onloadend = () => done({ status: x.status, one: x.status ? x.getResponseHeader('x-one') : null, cookie: x.status ? JSON.parse(x.responseText).cookie : null }); x.send(); })`);
  out['XHR without permission'] = await xhr(`${FAR}/echo`);
  out['XHR'] = await xhr(`${FAR}/echo${q({ allow: '*' })}`);
  out['XHR withCredentials'] = await xhr(`${NEAR}/echo${q({ allow: 'me', creds: '' })}`, true);

  const events = (url: string) => valueOf(engine, `new Promise(done => { const s = new EventSource(${JSON.stringify(url)});
    s.onmessage = e => { s.close(); done(e.data); }; s.onerror = () => { const n = s.readyState; s.close(); done('closed ' + n); }; })`);
  out['EventSource'] = await events(`${FAR}/events${q({ allow: '*' })}`);
  out['EventSource without permission'] = await events(`${FAR}/events`);

  const script = (attrs: string) => valueOf(engine, `new Promise(done => { const s = document.createElement('script'); Object.assign(s, ${attrs});
    s.onload = () => done('ran'); s.onerror = () => done('failed'); document.body.append(s); })`);
  out['script of another site'] = await script(`{ src: '${FAR}/lib.js?classic' }`);
  out['script crossorigin without permission'] = await script(`{ src: '${FAR}/lib.js?classic&n=2', crossOrigin: 'anonymous' }`);
  out['script crossorigin'] = await script(`{ src: '${FAR}/lib.js?classic&allow=*', crossOrigin: 'anonymous' }`);
  out['module without permission'] = await script(`{ src: '${FAR}/lib.js?m=1', type: 'module' }`);
  out['module'] = await script(`{ src: '${FAR}/lib.js?m=2&allow=*', type: 'module' }`);

  await engine.evaluate(`navigator.sendBeacon('${FAR}/beacon', 'x'); 0`);
  await settle(300);
  const beacon = seen.findLast(r => r.path === '/beacon')!;
  out['beacon'] = tidy({ method: beacon.method, origin: beacon.headers.origin, cookie: beacon.headers.cookie, referer: beacon.headers.referer });

  // Navigations
  const shown = async () => tidy(JSON.parse(String(await valueOf(engine, 'document.querySelector("pre").textContent'))));
  const follow = async (id: string) => {
    await engine.goto(`${HOME}/links?secret=1`);
    await engine.act(`#${id}`, 'click');
    for (let i = 0; i < 40 && !/show/.test(String((await valueOf(engine, 'location.pathname')))); i++) await settle(50);
    return shown();
  };
  out['link'] = await follow('get');
  out['link noreferrer'] = await follow('quiet');
  out['link within the site'] = await follow('round');
  out['form POST with new cookies'] = await follow('post');
  await engine.goto(`${HOME}/page`);
  await engine.evaluate(`location.href = '${FAR}/show'; 0`);
  for (let i = 0; i < 40 && await valueOf(engine, 'location.pathname') !== '/show'; i++) await settle(50);
  out['script navigation'] = await shown();
  await engine.goto(`${FAR}/show`);
  out['typed address'] = await shown();

  // A page of another site in a frame
  await engine.goto(`${HOME}/embeds`);
  out['frame of another site'] = await valueOf(engine, `new Promise(done => { const t = setInterval(() => { if (window.fromFrame) { clearInterval(t); done(window.fromFrame); } }, 20); })`);
  await engine.goto(`${HOME}/page?policy=no-referrer`);
  out['Referrer-Policy header'] = (await valueOf(engine, `(${PROBE})('/echo')`)).body.referer;
  return out;
}

console.log('Sites');
await test('same site: registrable domain and scheme, not port', () => {
  assert.ok(sameSite('https://a.example.com', 'https://b.example.com:8443/x'));
  assert.ok(sameSite('https://example.com', 'wss://example.com'));
  assert.ok(!sameSite('http://example.com', 'https://example.com'));
  assert.ok(!sameSite('https://one.github.io', 'https://two.github.io'));
  assert.ok(!sameSite('https://one.co.uk', 'https://two.co.uk'));
  assert.ok(!sameSite('about:blank', 'https://example.com'));
  assert.ok(isPublicSuffix('com') && isPublicSuffix('github.io') && !isPublicSuffix('example.com') && !isPublicSuffix('localhost'));
});
await test('no full Referer to a less secure page', () => {
  assert.equal(referrerFor('http://example.com/', { url: 'https://example.com/a?b' }), null);
  assert.equal(referrerFor('https://example.com/', { url: 'https://u:p@example.com/a?b#c' }), 'https://example.com/a?b');
  assert.equal(referrerFor('https://other.com/', { url: 'https://example.com/a?b' }), 'https://example.com/');
});

console.log('Cookies');
await test('no cookie for a whole public suffix', () => {
  const jar = new CookieJar();
  jar.storeSetCookies({ 'set-cookie': ['a=1; Domain=com', 'b=1; Domain=example.com', 'c=1; Domain=github.io'] }, 'https://www.example.com/');
  assert.deepEqual(jar.list().map(c => c.name), ['b']);
  jar.storeSetCookies({ 'set-cookie': ['d=1; Domain=github.io'] }, 'https://github.io/');
  assert.equal(jar.getCookieHeader('https://one.github.io/'), '');
});
await test('a cookie without SameSite passes a cross-site POST for two minutes', () => {
  const jar = new CookieJar();
  const at = 'https://example.com/';
  jar.storeSetCookies({ 'set-cookie': ['fresh=1', 'lax=1; SameSite=Lax'] }, at);
  jar.add({ ...jar.list()[0], name: 'old', created: Date.now() - 130_000 });
  const ctx = { crossSite: true, navigation: true };
  assert.equal(jar.getCookieHeader(at, { ...ctx, method: 'POST' }), 'fresh=1');
  assert.equal(jar.getCookieHeader(at, { ...ctx, method: 'GET' }).split('; ').sort().join(), 'fresh=1,lax=1,old=1');
  assert.equal(jar.getCookieHeader(at, { crossSite: true }), '');
});
await test('SameSite is kept in saved sessions', () => {
  const jar = new CookieJar();
  jar.storeSetCookies({ 'set-cookie': ['a=1; SameSite=Strict'] }, 'https://example.com/');
  const copy = new CookieJar();
  copy.restore(JSON.parse(JSON.stringify(jar.list())));
  assert.equal(copy.list()[0].sameSite, 'strict');
});

await test('cookies imported from a browser keep their expiry, HttpOnly and SameSite', () => {
  const soon = Math.floor(Date.now() / 1000) + 3600;
  const kept = (s: any) => { const jar = new CookieJar(); jar.restore(s.cookieList); return jar.list().map(c => [c.name, c.expires, c.httpOnly, c.sameSite]); };
  assert.deepEqual(kept(SessionImporter.importFromJson(JSON.stringify([
    { name: 'a', value: '1', domain: '.example.com', expirationDate: soon, secure: true, sameSite: 'no_restriction' }, { name: 'b', value: '1', domain: 'example.com', expires: -1, sameSite: 'Strict' },
  ]), 'https://example.com/')), [['a', soon * 1000, false, 'none'], ['b', undefined, false, 'strict']]);
  assert.deepEqual(kept(SessionImporter.importFromNetscape(`# Netscape HTTP Cookie File\n#HttpOnly_.example.com\tTRUE\t/\tTRUE\t${soon}\ta\t1`, 'https://example.com/')), [['a', soon * 1000, true, undefined]]);
});

console.log('Native engine');
const native = new NativeEngineAdapter();
const got = await answers(native);
await test('a page cannot read another origin that does not allow it', () => {
  for (const name of ['other origin without permission', 'other site without permission', 'allowed for another page', 'cookies, answer to all', 'cookies without the credentials header',
    'JSON without a preflight answer', 'PUT not allowed', 'preflight answered with an error', 'Authorization has to be named', 'redirect to an origin without permission', 'redirect that itself is not allowed']) {
    assert.deepEqual(got[name], { error: 'TypeError' }, name);
  }
  assert.equal(got['XHR without permission'].status, 0);
});
await test('and reads one that does', () => {
  for (const name of ['allowed for all', 'allowed for the page', 'JSON', 'PUT', 'Authorization']) assert.equal(got[name].type, 'cors', name);
  assert.equal(got['Authorization'].body.auth, 'Bearer t');
  assert.deepEqual([got['an exposed header'].one, got['an exposed header'].two], ['1', null]);
});
await test('cookies go to other sites only with SameSite=None', () => {
  assert.equal(got['cookies, other site'].body.cookie, 'none=1');
  assert.equal(got['cookies, same site'].body.cookie, 'lax=1; none=1; strict=1; unset=1');
  assert.equal(got['link'].cookie, 'lax=1; none=1; unset=1');
  assert.equal(got['typed address'].cookie, 'lax=1; none=1; strict=1; unset=1');
  assert.equal(got['frame of another site'].sent, 'none=1');
});
await test('what is not allowed is not even sent', async () => {
  const from = seen.length;
  await native.goto(`${HOME}/page`);
  await valueOf(native, `(${PROBE})('${FAR}/echo?once', { method: 'DELETE' })`);
  assert.deepEqual(seen.slice(from).filter(r => r.path === '/echo?once').map(r => r.method), ['OPTIONS']);
});
await test('a preflight answer is remembered for as long as the server says', async () => {
  const url = `${FAR}/echo${q({ allow: '*', methods: 'PUT', age: '60' })}`;
  const from = seen.length;
  for (let i = 0; i < 3; i++) await valueOf(native, `(${PROBE})('${url}', { method: 'PUT' })`);
  assert.deepEqual(seen.slice(from).map(r => r.method), ['OPTIONS', 'PUT', 'PUT', 'PUT']);
});
await test('the console says why a request was blocked', async () => {
  const page = (native as any).page;
  const text = JSON.stringify(page.sandbox.consoleLogs ?? page.sandbox.logs ?? page.sandbox.getConsoleLogs?.());
  assert.match(text, /blocked by CORS policy/);
});
await test('mocked answers reach the page whatever their headers', async () => {
  await native.goto(`${HOME}/page`);
  (native as any).page.fetcher.monitor.addMock({ urlPattern: '/mocked', body: '{"mock":true}', contentType: 'application/json' });
  const r = await valueOf(native, `(${PROBE})('${FAR}/mocked', { method: 'PUT' })`);
  assert.deepEqual(r.body, { mock: true });
});
await test('workers follow the same rules', async () => {
  await native.goto(`${HOME}/worker`);
  const inWorker = (url: string) => valueOf(native, `new Promise(done => { const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(`fetch('${url}').then(r => r.json()).then(r => postMessage(r.origin), e => postMessage(e.name))`)}])));
    w.onmessage = e => done(e.data); })`);
  assert.equal(await inWorker(`${FAR}/echo`), 'TypeError');
  assert.equal(await inWorker(`${FAR}/echo${q({ allow: '*' })}`), 'HOME');
});
await native.close();

await test('network.cors false: no rules between sites', async () => {
  const open = new NativeEngineAdapter({ cors: false });
  try {
    await open.goto(`${FAR}/echo${SETS}`);
    await open.goto(`${HOME}/page`);
    const r = await valueOf(open, `(${PROBE})('${FAR}/echo', { method: 'PUT' })`);
    assert.equal(r.status, 200);
    assert.equal(r.body.cookie, 'lax=1; none=1; strict=1; unset=1');
  } finally { await open.close(); }
});

if (!process.env.ORBIS_SKIP_CHROME) {
  console.log('Compared with Chrome');
  const chrome = new ChromeEngine({});
  const expected = await answers(chrome);
  await chrome.close();
  const different: string[] = [];
  for (const name of Object.keys(expected)) {
    try { assert.deepEqual(got[name], expected[name]); passed++; } catch {
      different.push(`${name}\n    native ${JSON.stringify(got[name])}\n    chrome ${JSON.stringify(expected[name])}`);
    }
  }
  console.log(`  ${Object.keys(expected).length - different.length} of ${Object.keys(expected).length} answers are the same`);
  assert.deepEqual(different, [], different.join('\n'));
}
one.s.close(); two.s.close();
one.s.closeAllConnections(); two.s.closeAllConnections();
console.log(`\n${passed} checks passed`);
process.exit(0);
