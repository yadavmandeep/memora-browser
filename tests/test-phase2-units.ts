/**
 * Phase 2 building blocks without a browser: stable refs, delta views, the network log (filters, mocks,
 * redaction, HAR), action-cache fingerprints / parameters, and the engine-fallback heuristics.
 *   npx tsx tests/test-phase2-units.ts
 */
import assert from 'node:assert/strict';
import { parseHTML } from '../src/dom/parser.js';
import { extractSemanticSnapshot } from '../src/distiller/semantic-tree.js';
import { RefRegistry } from '../src/distiller/refs.js';
import { SnapshotView, parseViewOptions, viewFooter } from '../src/mcp/snapshot-view.js';
import { NetworkMonitor, redactHeaders, toHar, formatEntries } from '../src/network/network-log.js';
import { urlMatcher } from '../src/engine/chrome-helpers.js';
import { fingerprintOf, bestMatch, matchScore, paramNameFor, bindParams, resolveParams, cacheName, isSecretField } from '../src/mcp/action-cache.js';
import { collectPageSignals, looksLikeAppShell, fallbackReason, registrableDomain } from '../src/engine/engine-fallback.js';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e: any) {
    failed++;
    console.error(`  ✗ ${name}\n    ${String(e?.stack || e).split('\n').slice(0, 5).join('\n    ')}`);
  }
}

console.log('\nPhase 2 units');

const PAGE = `<html><head><title>T</title></head><body>
  <button id="a">Alpha</button><button>Beta</button><a href="/x">Link</a>
  <form><input name="q" placeholder="Search"><input type="password" name="pw"></form>
</body></html>`;

await test('RefRegistry keeps ids for the same nodes and for re-parsed equivalent elements', () => {
  const refs = new RefRegistry();
  const doc = parseHTML(PAGE);
  refs.begin('doc1');
  const s1 = extractSemanticSnapshot(doc, 'http://t/', {}, refs);
  const beta = s1.actions.find((a) => a.text === 'Beta')!.actionId;
  // New element in front: positions shift, ids do not
  const b = doc.createElement('button');
  b.textContent = 'Zeta';
  doc.body!.insertBefore(b, doc.body!.firstChild);
  refs.begin('doc1');
  const s2 = extractSemanticSnapshot(doc, 'http://t/', {}, refs);
  assert.equal(s2.actions.find((a) => a.text === 'Beta')!.actionId, beta);
  assert.ok(!s1.actions.some((a) => a.actionId === s2.actions.find((x) => x.text === 'Zeta')!.actionId));
  // Same document re-parsed (Chrome takes HTML each time): matched by fingerprint
  refs.begin('doc1');
  const s3 = extractSemanticSnapshot(parseHTML(PAGE), 'http://t/', {}, refs);
  assert.equal(s3.actions.find((a) => a.text === 'Beta')!.actionId, beta);
  // A new document restarts the ids
  assert.equal(refs.begin('doc2'), true);
  const s4 = extractSemanticSnapshot(parseHTML(PAGE), 'http://t/', {}, refs);
  assert.equal(s4.actions[0].actionId, '@1');
  assert.notEqual(s4.documentKey ?? refs.documentKey, s1.documentKey ?? 'x');
});

await test('SnapshotView: full first, then delta (added / changed / removed / content), full again on a new document', () => {
  const refs = new RefRegistry();
  const doc = parseHTML(PAGE.replace('<form>', '<p id="msg">Hello</p><form>'));
  const snap = () => { refs.begin('d'); const s = extractSemanticSnapshot(doc, 'http://t/', {}, refs); s.documentKey = refs.documentKey; return s; };
  const view = new SnapshotView();
  const v = parseViewOptions({}, 'delta');
  const first = view.render(snap(), v, {}, 'FULL');
  assert.equal(first.delta, false);
  assert.equal(first.text, 'FULL');
  const same = view.render(snap(), v, {}, 'FULL');
  assert.match(same.text, /no changes/);
  doc.getElementById('msg')!.textContent = 'Bye';
  const link = doc.querySelector('a')!;
  link.parentNode!.removeChild(link);
  const nb = doc.createElement('button');
  nb.textContent = 'New';
  doc.body!.appendChild(nb);
  doc.getElementById('a')!.setAttribute('disabled', '');
  const d = view.render(snap(), v, {}, 'FULL'.repeat(100));
  assert.equal(d.delta, true);
  assert.match(d.text, /actions \+1 -1 ~1/);
  assert.match(d.text, /^\+ \[@\d+\] \[button\] "New"/m);
  assert.match(d.text, /^~ \[@\d+\] \[button\] "Alpha" \[DISABLED\]/m);
  assert.match(d.text, /^- \[@\d+\] \[link\] "Link"/m);
  assert.match(d.text, /^\+ Bye$/m);
  assert.match(d.text, /^- Hello$/m);
  assert.match(viewFooter(d), /saved ~\d+ \(\d+%\)/);
  // Other options than the baseline: full
  const other = view.render(snap(), parseViewOptions({ mode: 'delta', compact: true }, 'full'), {}, 'FULL');
  assert.equal(other.delta, false);
  // A new document key: full
  const s = snap();
  s.documentKey = 'other';
  assert.equal(view.render(s, v, {}, 'FULL').delta, false);
  assert.throws(() => parseViewOptions({ mode: 'x' }, 'full'), /"mode"/);
  assert.throws(() => parseViewOptions({ maxDepth: -1 }, 'full'), /maxDepth/);
});

await test('NetworkMonitor: filters, latest mock wins, method filter, regex / glob / substring patterns', () => {
  const m = new NetworkMonitor();
  const e1 = m.start({ method: 'get', url: 'http://a/api/data', resourceType: 'fetch' });
  m.finish(e1, { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const e2 = m.start({ method: 'POST', url: 'http://a/login', resourceType: 'document' });
  m.fail(e2, 'net::ERR_FAILED');
  assert.equal(m.filtered('/api/data').length, 1, 'a path is a substring, not a regex');
  assert.equal(m.filtered('/login$/').length, 1);
  assert.equal(m.filtered('failed').length, 1);
  assert.equal(m.filtered('post').length, 1);
  assert.equal(m.filtered('fetch').length, 1);
  assert.equal(m.filtered('200').length, 1);
  assert.equal(e1.mimeType, 'application/json');
  assert.equal(e1.size, 2);
  m.addMock({ urlPattern: '**/api/*', body: 'one' });
  m.addMock({ urlPattern: '/data$/', body: 'two' });
  m.addMock({ urlPattern: 'login', method: 'POST', status: 401 });
  assert.equal(m.findMock('http://a/api/data', 'GET')!.body, 'two');
  assert.equal(m.findMock('http://a/api/other', 'GET')!.body, 'one');
  assert.equal(m.findMock('http://a/login', 'GET'), null);
  assert.equal(NetworkMonitor.responseOf(m.findMock('http://a/login', 'POST')!).status, 401);
  assert.equal(NetworkMonitor.responseOf(m.findMock('http://a/api/data', 'GET')!).headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(m.removeMocks('login'), 1);
  assert.equal(m.removeMocks(), 2);
  assert.ok(urlMatcher('/api/data')('http://x/api/data'));
  assert.ok(urlMatcher('/API/i')('http://x/api'));
  assert.ok(urlMatcher('http://x/*.png')('http://x/a/b.png'));
});

await test('redaction and HAR 1.2: credential headers hidden unless asked; request bodies only with bodies', async () => {
  const h = { Authorization: 'Bearer t', cookie: 'a=b', 'Set-Cookie': 's=1', 'Proxy-Authorization': 'x', Accept: '*/*' };
  assert.deepEqual(redactHeaders(h), { Authorization: '[REDACTED]', cookie: '[REDACTED]', 'Set-Cookie': '[REDACTED]', 'Proxy-Authorization': '[REDACTED]', Accept: '*/*' });
  assert.equal(redactHeaders(h, true).Authorization, 'Bearer t');
  const m = new NetworkMonitor();
  const e = m.start({ method: 'POST', url: 'http://a/login?x=1', resourceType: 'document', headers: { Authorization: 'Bearer t', 'content-type': 'application/x-www-form-urlencoded' }, body: 'user=a&pw=b' });
  m.finish(e, { status: 302, headers: { location: '/home', 'set-cookie': 'sid=1' }, body: new Uint8Array([1, 2, 3]) });
  const har: any = await toHar(m.entries);
  const entry = har.log.entries[0];
  assert.equal(har.log.version, '1.2');
  assert.equal(entry.request.headers.find((x: any) => x.name === 'Authorization').value, '[REDACTED]');
  assert.equal(entry.request.postData.text, '');
  assert.deepEqual(entry.request.queryString, [{ name: 'x', value: '1' }]);
  assert.equal(entry.response.redirectURL, '/home');
  assert.equal(entry.response.content.text, undefined);
  const full: any = await toHar(m.entries, { includeBodies: true, includeSecrets: true });
  assert.equal(full.log.entries[0].request.postData.text, 'user=a&pw=b');
  assert.equal(full.log.entries[0].response.content.encoding, 'base64');
  assert.match(formatEntries(m.entries), /POST http:\/\/a\/login\?x=1 -> 302 Found \| document/);
});

await test('action cache: fingerprints match moved elements, parameters, secrets, names', () => {
  const doc = parseHTML(PAGE);
  const s = extractSemanticSnapshot(doc, 'http://t/', {});
  const alpha = s.actions.find((a) => a.text === 'Alpha')!;
  const fp = fingerprintOf(alpha);
  const moved = extractSemanticSnapshot(parseHTML(PAGE.replace('<button id="a">Alpha</button>', '<nav><button>Other</button></nav><button id="a">Alpha</button>')), 'http://t/', {});
  const m = bestMatch(fp, moved.actions)!;
  assert.equal(m.el.text, 'Alpha');
  assert.ok(matchScore(fp, moved.actions.find((a) => a.text === 'Other')!) < m.score);
  const pw = s.actions.find((a) => a.type === 'password')!;
  assert.equal(isSecretField(fingerprintOf(pw)), true);
  const taken = new Set<string>();
  assert.equal(paramNameFor(fingerprintOf(pw), taken), 'pw');
  assert.equal(paramNameFor(fingerprintOf(s.actions.find((a) => a.name === 'q')!), taken), 'q');
  assert.equal(paramNameFor({ role: 'textbox', tag: 'input', text: 'Correo electrónico', selector: 'x' }, taken), 'correo_electrónico');
  assert.equal(paramNameFor({ role: 'textbox', tag: 'input', text: 'ईमेल', selector: 'x' }, taken).length > 0, true);
  assert.equal(paramNameFor(undefined, taken), 'text');
  assert.equal(paramNameFor(undefined, taken), 'text_2');
  assert.deepEqual(bindParams({ a: '{{q}} and {{pw}}', b: ['{{q}}'], c: 1 }, { q: 'x', pw: 'y' }), { a: 'x and y', b: ['x'], c: 1 });
  const rec: any = { name: 'r', params: { q: { secret: false, default: 'd', description: '' }, pw: { secret: true, description: '' } } };
  assert.throws(() => resolveParams(rec, {}), /needs "params" for: pw/);
  assert.throws(() => resolveParams(rec, { pw: 'p', nope: 1 }), /Unknown parameter/);
  assert.deepEqual(resolveParams(rec, { pw: 'p' }), { q: 'd', pw: 'p' });
  assert.throws(() => cacheName('../x'), /"name"/);
  assert.throws(() => cacheName('a/b'), /"name"/);
  assert.equal(cacheName('login-v2.final'), 'login-v2.final');
});

await test('engine fallback: structural app-shell signals, challenges, registrable domains', () => {
  const shell = collectPageSignals(parseHTML('<html><body><div id="root"></div><script src="/app.js"></script><script>boot()</script></body></html>'));
  assert.equal(shell.emptyMounts, 1);
  assert.equal(shell.scriptCount, 2);
  assert.match(looksLikeAppShell(shell)!, /empty mount node/);
  const noscript = collectPageSignals(parseHTML('<html><body><noscript>Please enable JavaScript to continue</noscript><main></main><script></script></body></html>'));
  assert.match(looksLikeAppShell(noscript)!, /noscript/);
  const article = collectPageSignals(parseHTML(`<html><body><div id="root"></div><article>${'Real server-rendered text. '.repeat(20)}</article></body></html>`));
  assert.equal(looksLikeAppShell(article), null, 'enough text: not a shell even with an empty div');
  const tiny = collectPageSignals(parseHTML('<html><body><p>OK</p></body></html>'));
  assert.equal(looksLikeAppShell(tiny), null, 'a short static page is not a shell');
  const ch: any = { kind: 'js-challenge', vendor: 'cloudflare', blocking: true };
  assert.match(fallbackReason(200, ch, null)!, /challenge/);
  assert.match(fallbackReason(403, { ...ch, blocking: false }, null)!, /HTTP 403/);
  assert.equal(fallbackReason(403, null, tiny), null);
  assert.match(fallbackReason(200, null, shell)!, /app shell/);
  assert.equal(fallbackReason(404, null, shell), null, 'error pages are not retried');
  assert.equal(registrableDomain('https://www.example.com/a'), 'example.com');
  assert.equal(registrableDomain('https://a.b.example.co.uk/'), 'example.co.uk');
  assert.equal(registrableDomain('http://127.0.0.1:8080/x'), '127.0.0.1:8080');
  assert.equal(registrableDomain('http://localhost:3000/'), 'localhost:3000');
  assert.equal(registrableDomain('http://[::1]:3000/'), '::1:3000');
  assert.equal(registrableDomain('file:///c:/x'), null);
});

console.log(`\n${passed} passed, ${failed} failed (units)`);
process.exit(failed ? 1 : 0);
