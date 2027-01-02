// Pages of one process must not see each other's changes to built-in prototypes, and must see their own.
// Run: npx tsx tests/test-page-isolation.ts
import assert from 'node:assert/strict';
import { MemoraBrowser } from '../src/index.js';

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

const HTML = `<body><div id="d" class="a b" style="color: red" data-x="1"><a href="/x">l</a>text<!--c--></div>
  <form id="f"><input name="i" value="v"><select><option selected>o</option></select></form><template id="t"><i></i></template></body>`;
const browser = new MemoraBrowser({ stealth: true });
const open = (html = HTML) => { const page = browser.newPage(); page.setContent(html); return page; };
const run = (page: any, code: string) => {
  const r = page.evaluate(code);
  assert.ok(r.success, `${r.error} in: ${code.slice(0, 200)}`);
  return r.result.value;
};
const json = (page: any, code: string) => JSON.parse(run(page, `JSON.stringify(${code})`));

// Expressions giving an object whose prototype a page could patch
const TARGETS: Record<string, string> = {
  Node: 'Node.prototype', Element: 'Element.prototype', HTMLElement: 'HTMLElement.prototype', HTMLDivElement: 'HTMLDivElement.prototype',
  Document: 'Document.prototype', Text: 'Text.prototype', Comment: 'Comment.prototype', DocumentFragment: 'DocumentFragment.prototype',
  div: `Object.getPrototypeOf(document.getElementById('d'))`,
  document: 'Object.getPrototypeOf(document)',
  text: `Object.getPrototypeOf(document.getElementById('d').childNodes[1])`,
  comment: `Object.getPrototypeOf(document.getElementById('d').childNodes[2])`,
  created: `document.createElement('div').constructor.prototype`,
  fragment: 'Object.getPrototypeOf(document.createDocumentFragment())',
  shadow: `Object.getPrototypeOf(document.createElement('div').attachShadow({ mode: 'open' }))`,
  template: `Object.getPrototypeOf(document.getElementById('t').content)`,
  parsed: `Object.getPrototypeOf(new DOMParser().parseFromString('<p></p>', 'text/html').querySelector('p'))`,
  classList: `document.getElementById('d').classList.constructor.prototype`,
  attr: `Object.getPrototypeOf(document.getElementById('d').attributes[0])`,
  walker: 'Object.getPrototypeOf(document.createTreeWalker(document))',
  queryResult: `Object.getPrototypeOf(document.querySelectorAll('div'))`,
  children: 'Object.getPrototypeOf(document.body.children)',
  childNodes: 'Object.getPrototypeOf(document.body.childNodes)',
  URL: 'URL.prototype', URLSearchParams: 'URLSearchParams.prototype', searchParams: `Object.getPrototypeOf(new URL('http://a/?b').searchParams)`,
  Headers: 'Headers.prototype', Request: 'Request.prototype', Response: 'Response.prototype',
  responseHeaders: `Object.getPrototypeOf(new Response('').headers)`, responseClone: `Object.getPrototypeOf(new Response('').clone())`,
  responseJson: 'Object.getPrototypeOf(Response.json({}))', body: `Object.getPrototypeOf(new Response('x').body)`,
  FormData: 'FormData.prototype', DataTransfer: 'DataTransfer.prototype', Blob: 'Blob.prototype', File: 'File.prototype',
  AbortController: 'AbortController.prototype', AbortSignal: 'AbortSignal.prototype', signal: 'Object.getPrototypeOf(new AbortController().signal)',
  TextEncoder: 'TextEncoder.prototype', TextDecoder: 'TextDecoder.prototype', DOMException: 'DOMException.prototype', ReadableStream: 'ReadableStream.prototype',
  localStorage: 'Object.getPrototypeOf(localStorage)', performance: 'Object.getPrototypeOf(performance)',
  location: 'Object.getPrototypeOf(location)', navigator: 'Object.getPrototypeOf(navigator)', console: 'Object.getPrototypeOf(console)',
};
const STATICS = ['URL', 'Response', 'Blob', 'AbortSignal', 'Node', 'Element', 'performance', 'crypto', 'location', 'navigator', 'console'];

// A page with scripts gets its prototypes while it is parsed, one without when its first code runs
for (const [kind, html] of [['without scripts', HTML], ['with scripts', HTML.replace('</body>', '<script>window.ran = 1</script></body>')]]) await test(`prototype and static patches stay in the page that made them (pages ${kind})`, () => {
  const before = open(html);
  run(before, '1');
  const patcher = open(html);
  for (const [name, expr] of Object.entries(TARGETS)) run(patcher, `(${expr})['patched_${name}'] = 1; 0`);
  for (const name of STATICS) run(patcher, `${name}.patched_static = 1; 0`);
  const after = open(html);
  const probe = `(() => {
    const leaks = [], t = { ${Object.entries(TARGETS).map(([n, e]) => `${n}: () => ${e}`).join(', ')} };
    for (const n of Object.keys(t)) for (let o = t[n](); o; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) if (k.startsWith('patched_')) leaks.push(n + ' <- ' + k);
    for (const [n, o] of Object.entries({ ${STATICS.join(', ')} })) if ('patched_static' in o) leaks.push(n + ' static');
    return leaks;
  })()`;
  assert.ok(json(patcher, probe).length >= Object.keys(TARGETS).length, 'the patching page sees its own patches');
  assert.deepEqual(json(before, probe), [], 'page opened before');
  assert.deepEqual(json(after, probe), [], 'page opened after');
  // The Node.js application around the engine
  for (const o of [Object, Array, Function, Promise, URL, URLSearchParams, Response, Request, Headers, Blob, File, AbortSignal, AbortController, TextEncoder, ReadableStream, DOMException]) {
    assert.deepEqual(Object.getOwnPropertyNames((o as any).prototype).filter(k => k.startsWith('patched_')), [], `${o.name}.prototype of the host`);
    assert.equal('patched_static' in o, false, `${o.name} of the host`);
  }
  assert.equal('patched_static' in performance, false);
});

await test('a page sees its own patches on existing, created, parsed and cloned nodes', () => {
  const page = open();
  assert.deepEqual(json(page, `(() => {
    Node.prototype.n = 1; Element.prototype.e = 1; HTMLElement.prototype.h = 1; HTMLDivElement.prototype.v = 1; Document.prototype.o = 1; Text.prototype.t = 1;
    const d = document.getElementById('d'), made = document.createElement('div');
    made.innerHTML = '<div>x</div>';
    const see = (x) => ['n', 'e', 'h', 'v', 'o', 't'].filter((k) => x[k]).join('');
    return [d, made, made.firstChild, d.cloneNode(true), made.firstChild.firstChild, document.createTextNode(''), document, document.getElementById('t').content, document.querySelector('a')].map(see);
  })()`), ['nehv', 'nehv', 'nehv', 'nehv', 'nt', 'nt', 'no', 'n', 'neh']);
});

await test('classes, constructors and instanceof', () => {
  const page = open();
  assert.deepEqual(json(page, `(() => {
    const d = document.getElementById('d'), s = d.attachShadow({ mode: 'open' }); let ex; try { document.body.removeAttribute('x'); d.attachShadow({ mode: 'open' }); } catch (e) { ex = e; }
    class X extends HTMLElement { hi() { return this.localName; } } customElements.define('x-y', X);
    const x = document.createElement('x-y'); document.body.append(x);
    return [
      d.constructor === HTMLDivElement, d.constructor.name, document.querySelector('input').constructor.name, document.createElement('nope').constructor === HTMLUnknownElement,
      Object.getPrototypeOf(HTMLElement.prototype) === Element.prototype, Object.getPrototypeOf(Element.prototype) === Node.prototype,
      d instanceof HTMLDivElement, d instanceof HTMLElement, d instanceof Node, d instanceof HTMLInputElement, document instanceof Document, document instanceof Element,
      s instanceof ShadowRoot, s instanceof DocumentFragment, d.firstChild instanceof Element, d.childNodes[1] instanceof Text,
      ex instanceof DOMException, ex.name, x instanceof X, x.hi(), x.outerHTML, d.classList instanceof DOMTokenList,
      document.querySelectorAll('a') instanceof NodeList, Array.isArray(document.querySelectorAll('a').map((a) => a.id)),
      new URL('http://a/') instanceof URL, new URL('http://a/').constructor === URL, new File([], 'f') instanceof Blob, new AbortController().signal instanceof AbortSignal,
      new Response('').headers instanceof Headers, new Response('').clone() instanceof Response, URL.name, URL.length, localStorage instanceof Storage,
    ];
  })()`), [true, 'HTMLDivElement', 'HTMLInputElement', true, true, true, true, true, true, false, true, false, true, true, true, true,
    true, 'NotSupportedError', true, 'x-y', '<x-y></x-y>', true, true, true, true, true, true, true, true, true, 'URL', 1, true]);
});

await test('engine members do not run through page patches (no recursion, no double calls)', () => {
  const page = open();
  assert.deepEqual(json(page, `(() => {
    const calls = {}, P = Element.prototype, N = Node.prototype;
    for (const [o, names] of [[P, ['getAttribute', 'setAttribute', 'hasAttribute', 'removeAttribute']], [N, ['appendChild', 'insertBefore', 'removeChild']]]) for (const n of names) {
      const orig = o[n];
      // A hook that itself uses reflected properties and innerHTML, as analytics and consent scripts do
      o[n] = function (...a) { calls[n] = (calls[n] || 0) + 1; this.id; this.className; if (this.nodeType === 1) { this.title = 't'; document.createElement('b').innerHTML = '<i>1</i>'; } return orig.apply(this, a); };
    }
    const d = document.getElementById('d'); d.id = 'q'; d.className; d.classList.add('c'); d.innerHTML = '<u></u><s></s>'; d.textContent = 'z'; d.append('y', document.createElement('b')); d.hidden = true;
    const none = { ...calls };
    d.setAttribute('k', 'v'); d.appendChild(document.createElement('i')); d.insertBefore(document.createElement('em'), d.firstChild);
    return [none, calls, d.outerHTML];
  })()`), [{}, { setAttribute: 1, appendChild: 1, insertBefore: 1 }, '<div id="q" class="a b c" style="color: red" data-x="1" hidden="" title="t" k="v"><em></em>zy<b></b><i></i></div>']);
});

await test('page classes extending Web API classes', () => {
  assert.deepEqual(json(open(), `(() => {
    class E extends DOMException { constructor(m) { super(m, 'Custom'); } mine() { return 1; } }
    class U extends URL { mine() { return this.pathname; } }
    class P extends URLSearchParams { mine() { return this.get('a'); } }
    class C extends AbortController { mine() { return this.signal.aborted; } }
    const c = new C(), e = new E('m'); c.abort(e);
    const r = c.signal.reason, u = new U('http://a/b?c=1');
    return [r === e, r.mine(), r instanceof E, r instanceof DOMException, r.name, u.mine(), u instanceof U, u instanceof URL, u.searchParams.get('c'), new P('a=2').mine(), c.mine(), new URL(u).href];
  })()`), [true, 1, true, true, 'Custom', '/b', true, true, '1', '2', true, 'http://a/b?c=1']);
});

await test('each page has its own performance timeline', () => {
  performance.mark('host');
  const a = open(), b = open();
  assert.deepEqual(json(a, `(() => {
    const m = performance.mark('m1', { startTime: 5, detail: { d: 1 } }); performance.mark('m2', { startTime: 9 });
    const s = performance.measure('s', 'm1', 'm2'), o = performance.measure('o', { start: 1, duration: 3 });
    let missing; try { performance.measure('x', 'nope'); } catch (e) { missing = e.name; }
    return [m.name, m.entryType, m.detail.d, s.startTime, s.duration, o.duration, missing, performance.getEntriesByType('mark').map((e) => e.name), performance.getEntriesByName('s').length, performance.getEntries().map((e) => e.name)];
  })()`), ['m1', 'mark', 1, 5, 4, 3, 'SyntaxError', ['m1', 'm2'], 1, ['o', 'm1', 's', 'm2']]);
  assert.deepEqual(json(b, `performance.getEntries().map((e) => e.name)`), [], 'marks of another page and of the host');
  run(b, `performance.mark('m1'); performance.clearMarks('m1'); 0`);
  assert.equal(run(b, `performance.getEntries().length`), 0);
  assert.equal(json(a, `performance.getEntriesByName('m1').length`), 1);
  performance.clearMarks('host');
});

await test('storage, network objects and JSON keep working', async () => {
  const page = open();
  run(page, `localStorage.setItem('k', 1); sessionStorage.setItem('s', 'x'); 0`);
  assert.deepEqual(json(page, `[localStorage.getItem('k'), localStorage.length, localStorage.key(0), sessionStorage.getItem('s')]`), ['1', 1, 'k', 'x']);
  run(page, `var out; (async () => {
    const u = new URL('/p?a=1', 'http://h.test/'); u.searchParams.set('b', '2');
    const r = new Response('{"a":[1]}', { headers: { x: 'y' } }), j = await r.clone().json();
    const req = new Request('http://h.test/', { method: 'POST', body: 'b', headers: new Headers({ h: '1' }) });
    const f = new FormData(document.getElementById('f')); f.append('file', new File(['abc'], 'n.txt'));
    const c = new AbortController(); c.abort();
    const s = await new Response(new Blob(['hi']).stream().pipeThrough(new TextDecoderStream())).text().catch((e) => String(e));
    out = [u.href, r.headers.get('x'), j, req.headers.get('h'), await req.text(), [...f.keys()], await f.get('file').text(), c.signal.aborted, c.signal.reason.name, s.length > 0,
      new TextDecoder().decode(new TextEncoder().encode('é')), performance.now() > 0, new Blob(['ab']).slice(0, 1).size, typeof crypto.randomUUID()];
  })().catch((e) => { out = String(e.stack); }); 0`);
  await page.waitForIdle();
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(json(page, 'out'), ['http://h.test/p?a=1&b=2', 'y', { a: [1] }, '1', 'b', ['i', 'file'], 'abc', true, 'AbortError', true, 'é', true, 1, 'string']);
});

await test('classes are built on first use, whatever is read first; childNodes is one live list', () => {
  const page = open();
  assert.deepEqual(json(page, `(() => {
    const d = document.createElement('div'), C = d.constructor;
    window.HTMLSpanElement = 1;
    const kids = d.childNodes, before = kids.length;
    d.append('a', document.createElement('b')); const added = kids.length; d.firstChild.remove();
    return [C.name, C === HTMLDivElement, HTMLDivElement.prototype === Object.getPrototypeOf(d), document.createElement('span').constructor.name, HTMLSpanElement,
      typeof HTMLVideoElement, 'HTMLTableElement' in window, kids === d.childNodes, before, added, kids.length, kids instanceof NodeList, kids.constructor === NodeList, kids.item(0).localName,
      document.createTextNode('t').constructor === Text, document.constructor === Document];
  })()`), ['HTMLDivElement', true, true, 'HTMLSpanElement', 1, 'function', true, true, 0, 2, 1, true, true, 'b', true, true]);
});

await browser.close();
console.log(`\n${passed} passed`);
