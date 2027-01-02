// What pages may ask of the DOM. Each snippet runs in a fresh copy of the page below; its answer is compared with the one
// Chrome gave (tests/fixtures/page-apis.json, written by `npx tsx tests/test-page-apis.ts --record`)

import { MORE_SNIPPETS } from './page-more-snippets.js';

export const PAGE = `<!doctype html><html lang="en-GB"><head><title>t</title><style>p{color:red} #cs{display:flex;margin:4px}</style></head><body>
<div id="d" class="a b" data-x-y="1"><p id="p" title="one">x</p><p id="p2" lang="hi">y <b>bold</b></p>
<ul id="list"><li id="l1">1</li><li id="l2" class="on">2</li><li id="l3">3</li><!--note--></ul><div id="cs">cs</div>
<iframe id="f" sandbox="allow-forms"></iframe><input id="i"><a id="a" href="/x" rel="noopener">l</a>
<svg id="s" viewBox="0 0 1 1"><rect id="r" /><a id="sa"></a></svg></div>
<dialog id="g">hi <button id="b" value="v">k</button><button id="b2" autofocus>two</button></dialog>
<dialog id="g2"><form id="gf" method="dialog"><input id="gi" name="n" value="1"><button id="ok" value="yes">ok</button><button id="no">no</button></form></dialog>
<dialog id="g3">empty</dialog>
<input type="checkbox" id="c"><input type="radio" name="r" id="r1" checked><input type="radio" name="r" id="r2"><label id="lb" for="c">l</label><label id="lb2">m<input type="checkbox" id="c2"></label>
<a id="fl" href="#frag">h</a><a id="nav" href="/next">n</a><a id="js" href="javascript:window.jsran=1">j</a><details id="dt"><summary id="su">s</summary>x</details><fieldset disabled><button id="fb">b</button></fieldset>
<form id="fo" name="named" action="/sub"><input name="q" value="1"><textarea id="ta">text</textarea><input type="checkbox" id="c3"><input type="radio" name="rg" value="a"><input type="radio" name="rg" value="b" checked><select id="sel"><option>1<option>2</select>
<button id="go">g</button><button type="button" id="pl">p</button><button type="reset" id="rs">r</button><input type="submit" id="dis" disabled></form></body></html>`;

const xp = (expression: string, context = 'document') => `
  const r = document.evaluate(${JSON.stringify(expression)}, ${context}, null, 0, null);
  if (r.resultType === 1) return String(r.numberValue);
  if (r.resultType === 2) return r.stringValue;
  if (r.resultType === 3) return r.booleanValue;
  const out = []; for (let n; (n = r.iterateNext());) out.push(n.nodeType === 2 ? '@' + n.name + '=' + n.value : n.id || n.nodeName); return out;`;
const caught = (code: string) => `try { ${code}; return 'no error'; } catch (e) { return e.name + ': ' + e.message; }`;

const XPATHS = [
  '//p', '//P', '/html/body/div/p[2]', '//li[last()]', '//li[position()>1]', '//li[2]/preceding-sibling::li', '//li[2]/following-sibling::node()',
  '//li[@class]', '//*[@id="d"]/@*', 'count(//li)', 'string(//p[2])', 'normalize-space("  a   b ")', 'boolean(//zzz)', '//svg', '//rect',
  '//*[local-name()="rect"]', '//*[name()="svg"]', 'name(//p)', 'local-name(//p)', 'namespace-uri(//p)', 'namespace-uri(//*[local-name()="rect"])',
  '//p | //li[1]', '//li[1] | //p', 'id("p l2")', 'id(//p/@id)', '//p[lang("en")]', '//p[lang("hi")]', 'substring("12345", 1.5, 2.6)', 'substring("12345", 0, 3)',
  'substring("12345", 0 div 0, 3)', 'substring("12345", -42, 1 div 0)', 'substring("12345", 2)', 'translate("bar","abc","AB")', 'substring-before("1999/04","/")', 'substring-after("1999/04","/")',
  'concat("a","b","c")', 'contains("abc","b")', 'starts-with("abc","a")', 'string-length("héé")', 'string-length("😀")', 'sum(//li)', 'floor(-1.5)', 'ceiling(-1.5)', 'round(-1.5)', 'round(2.5)', 'round(-0.2)',
  '7 mod 3', '-7 mod 3', '7 mod -3', '1.5 mod 0.5', '7 div 2', '1 div 0', '-1 div 0', '0 div 0', '- 3', '--3', '3-1', '1 + 2 * 3', '2 > 1 > 0', '1 = 1 = 1', '"a" = "a"', '"1" = 1', '//li = 2', '//li != 2', '//li > 2', 'true() = "x"',
  '//li[. = 2]', '//li[text()="3"]', '//comment()', '//p/text()', '//b/ancestor::*', '//b/ancestor::*[1]', '//b/ancestor-or-self::*[2]', '//l1', '//ul/child::li[1]', '//ul/descendant::text()', '//b/..', '//b/../..', '.', '//li[1]/self::li', '//li[1]/self::p', '//p/parent::div',
  '/', '//li[1]/following::p', '//li[1]/preceding::p', '//li[3]/preceding::*[1]', '(//li)[2]', '(//li)[last()]', '//ul/li[1] | //ul/li[1]', 'not(//zzz)', 'number("12.5")', 'number("abc")', 'number("")', 'number(" 7 ")', 'number("1e3")', 'number("+1")', 'number(true())', 'string(1 div 3)', 'string(1000000000000000000000)', 'string(0.0000001)', 'string(-0)', 'string(true())', '.5', '5.',
  '//*[@ID="p"]', '//a/@href', '//@lang', '//@*[name()="title"]', '//p[@title="one" and not(@lang)]', '//p[@title or @lang]', '//*[@id="s"]/@viewBox', '//li[position()=2 or position()=3]', '//li[2][1]', '//li[1.0]', '//li["a"]', '//li[""]', '//div//p', '//ul/*', 'html/body/dialog', '//dialog//button',
  '$x', '//processing-instruction()', '//li[position() mod 2 = 1]', 'string(//zzz)', 'count(//li/@class)', 'string()', 'string-length()', 'number()', 'string(1234567)', 'string(1.5)', 'string(0.125)', 'string(123456.789)', 'sum("a")', 'string(//ul)', 'string(//comment())', 'count(//ul/node())', 'substring("😀b", 2)',
];
const BAD = ['//[', 'foo()', 'count()', 'lower-case("A")', '//x:a', '', '//li[', '1 +', '//li]', '"abc', '//foo::li', 'count(1)', 'sum("a")', '1 | 2', '//p/1', 'concat("a")', 'true(1)', '!', '//li[1', '@', 'a b', 'p//', 'matches("a","a")', '1/p', 'name(1)', 'id(', '..p'];

// Puts markup into the page and returns the element around it
const BOX = `(html => { const e = document.createElement('div'); e.innerHTML = html; document.body.append(e); return e; })`;
export const SNIPPETS: Record<string, string> = {
  ...Object.fromEntries(XPATHS.map(e => [`xpath ${e}`, xp(e)])),
  ...Object.fromEntries(BAD.map(e => [`xpath error ${e}`, caught(`document.evaluate(${JSON.stringify(e)}, document, null, 0, null)`)])),
  'xpath relative': xp('li[2]', 'list'),
  'xpath from an attribute': xp('..', 'p.getAttributeNode("title")'),
  'xpath from text': xp('ancestor::p', 'p.firstChild'),
  'xpath outside the document': `const x = document.createElement('div'); x.innerHTML = '<i id=q></i>'; ${xp('/', 'x')}`,
  'xpath outside the document, name': `const x = document.createElement('div'); x.innerHTML = '<i id=q></i>'; ${xp('i', 'x')}`,
  'xpath types': `return [0,1,2,3,4,5,6,7,8,9,10,99].map(t => document.evaluate('//li', document, null, t, null).resultType)`,
  'xpath types of a number': `return [0,1,2,3,4,6,9,10].map(t => { try { return document.evaluate('1', document, null, t, null).resultType } catch (e) { return e.name + ': ' + e.message } })`,
  'xpath result, wrong type': `const L = []; for (const t of [1, 2, 3, 4, 7, 9]) { const r = document.evaluate('//li', document, null, t, null);
    for (const k of ['numberValue','stringValue','booleanValue','singleNodeValue','snapshotLength','invalidIteratorState']) try { const v = r[k]; L.push(t + k + ' ' + (v?.id ?? v)) } catch (e) { L.push(t + k + ' ' + e.name + ': ' + e.message) }
    for (const f of [() => r.iterateNext(), () => r.snapshotItem(1), () => r.snapshotItem(9)]) try { L.push(t + ' ' + f()?.id) } catch (e) { L.push(t + ' ' + e.name + ': ' + e.message) } } return L`,
  'xpath iterator after a change': `const r = document.evaluate('//li', document, null, 5, null); r.iterateNext(); l1.remove(); ${caught('return String(r.invalidIteratorState) + r.iterateNext()')}`,
  'xpath snapshot after a change': `const r = document.evaluate('//li', document, null, 7, null); l1.remove(); return [r.snapshotLength, r.snapshotItem(0).id]`,
  'xpath default arguments': `return [document.evaluate('//li', document).resultType, document.evaluate('1', document).resultType]`,
  'xpath without context': caught(`document.evaluate('//p')`),
  'xpath null context': caught(`document.evaluate('//p', null)`),
  'xpath namespace function': `const NS = { h: 'http://www.w3.org/1999/xhtml', s: 'http://www.w3.org/2000/svg' }; const f = (e, r) => document.evaluate('count(' + e + ')', document, r, 1, null).numberValue;
    return [f('//h:p', p => NS[p]), f('//s:rect', p => NS[p]), f('//s:*', p => NS[p]), f('//h:rect', { lookupNamespaceURI: p => NS[p] })]`,
  'xpath expression': `const e = document.createExpression('count(.//li)'); return [e.evaluate(document, 1).numberValue, e.evaluate(l1).numberValue, e.constructor.name, new XPathEvaluator().createExpression('1+1').evaluate(document).numberValue, new XPathEvaluator().evaluate('2', document).numberValue]`,
  'xpath classes': `const r = document.evaluate('//p', document); return [r instanceof XPathResult, Object.prototype.toString.call(r), XPathResult.FIRST_ORDERED_NODE_TYPE, r.ANY_TYPE, typeof XPathExpression, Object.keys(XPathResult).length, 'evaluate' in document]`,
  'xpath classes, new': `const L = []; for (const C of [XPathResult, XPathExpression]) { try { new C(); L.push('ok') } catch (e) { L.push(e.name + ': ' + e.message) } } return L`,
  'xpath resolver': `return [document.createNSResolver(d) === d, d.lookupNamespaceURI(null), d.lookupNamespaceURI('xml'), s.lookupNamespaceURI(null), d.lookupNamespaceURI('q')]`,

  'classList =': `d.classList = 'x y'; return [d.className, d.classList.length]`,
  'relList =': `a.relList = 'nofollow me'; return [a.rel, a.relList.contains('me')]`,
  'part =': `d.part = 'q w'; return [d.getAttribute('part'), d.part.length]`,
  'style =': `d.style = 'color: red; top: 1px'; return [d.style.color, d.style.top, d.getAttribute('style')]`,
  'sandbox': `f.sandbox.add('allow-scripts'); const one = f.getAttribute('sandbox'); f.sandbox = 'allow-popups'; return [one, f.sandbox.value, f.sandbox.contains('allow-popups'), 'sandbox' in d]`,
  'token list supports': `return [f.sandbox.supports('allow-scripts'), f.sandbox.supports('zzz'), a.relList.supports('noopener'), a.relList.supports('zzz')]`,
  'token list supports, class': caught(`d.classList.supports('x')`),
  'dataset': `delete d.dataset.xY; d.dataset.q = 1; d.dataset.longName = 'z'; return [Object.keys(d.dataset), { ...d.dataset }, 'q' in d.dataset, 'zz' in d.dataset, d.hasAttribute('data-long-name'), Object.entries(d.dataset).length, delete d.dataset.none]`,
  'dataset for in': `const L = []; for (const k in d.dataset) L.push(k); return L`,
  'svg classes': `return [s.namespaceURI, s instanceof SVGElement, s instanceof HTMLElement, r instanceof SVGElement, p instanceof SVGElement, p instanceof HTMLElement, p.namespaceURI, s.tagName, r.localName, sa.tagName]`,
  'createElementNS': `const x = document.createElementNS('http://www.w3.org/2000/svg', 'g'); const h = document.createElementNS('http://www.w3.org/1999/xhtml', 'div'); const n = document.createElementNS(null, 'foo'); const o = document.createElementNS('urn:x', 'foo');
    return [x.namespaceURI, x.tagName, x instanceof SVGElement, x instanceof HTMLElement, h.tagName, h instanceof HTMLElement, n.namespaceURI, n.tagName, n instanceof HTMLElement, o.namespaceURI, o instanceof Element, x.cloneNode().namespaceURI, o.cloneNode(true).namespaceURI]`,

  'computed style object': `const c = getComputedStyle(p); return [typeof c.length, c.length > 50, typeof c.item(0), c.item(0) === c[0], Object.prototype.toString.call(c), c instanceof CSSStyleDeclaration, [...c].length === c.length, c.cssText, c.parentRule]`,
  'computed style values': `const c = getComputedStyle(cs); return [c.display, c.marginTop, c['margin-top'], c.getPropertyValue('margin-top'), c.getPropertyPriority('display'), c.getPropertyValue('nope'), c.nope, 'color' in c, 'nope' in c]`,
  'computed style set': caught(`getComputedStyle(p).color = 'blue'`),
  'computed style setProperty': caught(`getComputedStyle(p).setProperty('color', 'blue')`),
  'computed style removeProperty': caught(`getComputedStyle(p).removeProperty('color')`),
  'computed style cssText': caught(`getComputedStyle(p).cssText = 'x'`),
  'computed style other names': `const c = getComputedStyle(p); c.foo = 'x'; return c.foo`,
  'computed style is live': `const c = getComputedStyle(p); const L = [c.display]; p.style.display = 'none'; L.push(c.display); p.style.display = ''; L.push(c.display); p.style.color = 'blue'; L.push(c.color); return L`,

  'dialog closed': `return [getComputedStyle(g).display, g.open, g.returnValue, 'showModal' in d, 'showModal' in g, g instanceof HTMLDialogElement, g.matches(':modal'), typeof HTMLDialogElement.prototype.close, 'closedBy' in g]`,
  'dialog showModal': `const L = []; for (const t of ['close', 'cancel', 'toggle', 'beforetoggle', 'focus', 'blur']) g.addEventListener(t, e => L.push(t + ' ' + (e.oldState ?? '') + ' ' + (e.newState ?? '') + ' ' + e.cancelable + e.bubbles + ' ' + e.constructor.name));
    i.focus(); g.showModal(); L.push('shown', document.activeElement.id, g.open, g.matches(':modal'), getComputedStyle(g).display); await wait(30); g.close('q'); L.push('closed', document.activeElement.id, g.returnValue, g.open, g.matches(':modal')); await wait(50); return L`,
  'dialog opened and closed at once': `const L = []; for (const t of ['close', 'toggle', 'beforetoggle']) g.addEventListener(t, e => L.push(t + ' ' + (e.oldState ?? '') + ' ' + (e.newState ?? ''))); g.show(); g.close(); L.push('sync'); await wait(50); return [L.slice(0, 3), L.slice(3).sort()]`,
  'dialog show': `i.focus(); g.show(); const L = [g.open, g.matches(':modal'), document.activeElement.id]; g.close(); L.push(document.activeElement.id, g.returnValue); return L`,
  'dialog without anything to focus': `i.focus(); g3.showModal(); const L = [document.activeElement.id]; g3.close(); L.push(document.activeElement.id); return L`,
  'dialog errors': `const L = []; const go = f => { try { f(); L.push('ok') } catch (e) { L.push(e.name + ': ' + e.message) } }; go(() => document.createElement('dialog').showModal()); go(() => document.createElement('dialog').show());
    g.show(); go(() => g.show()); go(() => g.showModal()); g.close(); g.showModal(); go(() => g.showModal()); go(() => g.show()); g.close(); go(() => g.close()); return L`,
  'dialog kept closed': `g.addEventListener('beforetoggle', e => e.preventDefault()); g.showModal(); return [g.open, document.activeElement.id]`,
  'dialog requestClose': `const L = []; g.addEventListener('cancel', e => { L.push('cancel ' + e.cancelable); if (L.length === 1) e.preventDefault() }); g.addEventListener('close', () => L.push('close ' + g.returnValue)); g.showModal(); g.requestClose('no'); L.push(g.open); g.requestClose('yes'); L.push(g.open, g.returnValue); await wait(50); return L`,
  'dialog returnValue': `g.returnValue = 'set'; g.show(); g.close(); const L = [g.returnValue]; g.show(); g.close(''); L.push(g.returnValue); return L`,
  'dialog open attribute': `g.setAttribute('open', ''); const L = [g.open, getComputedStyle(g).display, g.matches(':modal')]; g.open = false; L.push(g.hasAttribute('open'), getComputedStyle(g).display); return L`,
  'dialog closedBy': `const L = [g.closedBy]; g.showModal(); L.push(g.closedBy); g.closedBy = 'any'; L.push(g.closedBy, g.getAttribute('closedby')); g.closedBy = 'zz'; L.push(g.closedBy); return L`,
  'dialog onclose': `let n = 0; g.onclose = () => n++; g.show(); g.close(); await wait(50); return n`,
  'dialog form': `const L = []; g2.addEventListener('close', () => L.push('close ' + g2.returnValue)); gf.addEventListener('submit', e => L.push('submit ' + (e.submitter && e.submitter.id))); const at = location.href; g2.showModal(); ok.click(); L.push(g2.open, g2.returnValue); await wait(50); L.push(location.href === at); return L`,
  'dialog form, no value': `g2.returnValue = 'old'; g2.showModal(); no.click(); return [g2.open, g2.returnValue]`,
  'dialog form, requestSubmit': `g2.returnValue = 'old'; g2.showModal(); gf.requestSubmit(); return [g2.open, g2.returnValue]`,
  'dialog form, submit()': `g2.showModal(); gf.submit(); return [g2.open, g2.returnValue]`,
  'dialog form, prevented': `gf.onsubmit = e => e.preventDefault(); g2.showModal(); ok.click(); return g2.open`,
  'dialog form, formmethod': `gf.method = 'get'; ok.formMethod = 'dialog'; g2.showModal(); ok.click(); return [g2.open, g2.returnValue, gf.method]`,
  'dialog keeps the focus': `g.showModal(); i.focus(); const one = document.activeElement.id; b.focus(); return [one, document.activeElement.id]`,
  'dialogs in dialogs': `g.showModal(); g3.showModal(); const L = [document.activeElement.id]; b.focus(); L.push(document.activeElement.id); g3.close(); L.push(document.activeElement.id); g.close(); L.push(document.activeElement.id); return L`,
  'dialog removed': `const L = [], g = document.getElementById('g'); g.addEventListener('close', () => L.push('close')); g.showModal(); g.remove(); L.push(g.open, g.matches(':modal'), document.activeElement === document.body); i.focus(); L.push(document.activeElement.id); await wait(50); return L`,
  'ToggleEvent': `const e = new ToggleEvent('toggle', { oldState: 'a', newState: 'b' }); return [e.oldState, e.newState, new ToggleEvent('x').newState, e instanceof Event]`,

  'Audio': `const x = new Audio('/x.mp3'); return [x.outerHTML, x.paused, x.currentTime, String(x.duration), x.volume, x.muted, x.readyState, x.networkState, x.error, x.ended, x.src === location.origin + '/x.mp3', x.preload, x.playbackRate, x.buffered.length, x.HAVE_NOTHING, HTMLMediaElement.HAVE_ENOUGH_DATA, x instanceof HTMLMediaElement, x instanceof HTMLAudioElement, x.canPlayType('zz')]`,
  'Audio without a file': `const x = new Audio(); return [x.outerHTML, x.networkState, x.src, x.loop, x.autoplay, x.controls]`,
  'media members': `const v = document.createElement('video'); return [v instanceof HTMLMediaElement, 'play' in v, 'play' in d, 'play' in document.createElement('audio'), v.preload, typeof HTMLMediaElement.prototype.play, Object.getPrototypeOf(HTMLVideoElement.prototype) === HTMLMediaElement.prototype]`,
  'media settings': `const v = document.createElement('video'); const L = []; v.addEventListener('volumechange', () => L.push('volumechange')); v.volume = 0.5; v.muted = true; v.loop = true; v.playbackRate = 2; await wait(50); return [L.length, v.volume, v.muted, v.hasAttribute('muted'), v.outerHTML, v.playbackRate]`,
  'media volume out of range': caught(`new Audio().volume = 2`),
  'media volume not a number': caught(`new Audio().volume = 'a'`),
  'media play': `const x = new Audio(location.href); return x.play().then(() => 'ok', e => [e.name, e.message, e instanceof DOMException, x.paused])`,
  'media events': `const x = new Audio('/x'); const L = []; for (const t of ['play', 'pause', 'error', 'playing', 'ended']) x.addEventListener(t, () => L.push(t)); await x.play().catch(() => {}); L.push(x.error && x.error.code, x.networkState); x.pause(); L.push(x.paused); await wait(50); return L.map(String).sort()`,
  'media play without a file': `return Promise.race([new Audio().play().then(() => 'ok', e => e.name), wait(200).then(() => 'pending')])`,

  'focus, by element': `const L = []; for (const h of ["<p>","<p tabindex=0>","<p tabindex=x>","<p tabindex=-1>","<a>","<a href=x>","<button>","<button disabled>","<button disabled tabindex=0>","<input type=hidden>","<select>","<textarea>","<div contenteditable>","<div contenteditable=false>","<input style=display:none>","<div style=visibility:hidden><input></div>","<div style=display:none><input></div>","<video controls>","<video>","<summary>","<details><summary></details>","<fieldset disabled><input></fieldset>","<fieldset disabled><legend><input></legend></fieldset>","<label>","<iframe>","<object>","<option>","<p hidden tabindex=0>","<div inert><input></div>"]) {
    document.activeElement.blur(); const t = document.createElement('div'); t.innerHTML = h; document.body.append(t); const e = t.querySelector('input') || t.querySelector('details summary') || t.firstChild; e.focus(); L.push(h + ' ' + (document.activeElement === e)); t.remove(); } return L`,
  'focus events': `const L = []; for (const t of ['focus', 'focusin', 'blur', 'focusout']) document.addEventListener(t, e => L.push(t + ' ' + e.target.id), true); i.focus(); a.focus(); p.focus(); a.blur(); return [L.filter(x => !x.startsWith('focusin') && !x.startsWith('focusout')), document.activeElement === document.body]`,
  'focus, delegatesFocus': `const h = document.createElement('div'); h.id = 'host'; document.body.append(h); const root = h.attachShadow({ mode: 'open', delegatesFocus: true }); root.innerHTML = '<p>x</p><input id=in>'; h.focus(); return [root.delegatesFocus, document.activeElement.id, root.activeElement && root.activeElement.id]`,

  'cookieStore': `await cookieStore.set('a', '1'); const one = await cookieStore.get('a'); const all = await cookieStore.getAll(); await cookieStore.delete('a'); return [one, all, await cookieStore.get('a'), document.cookie, cookieStore.constructor.name, cookieStore instanceof EventTarget, typeof CookieStore]`,
  'cookieStore, promises': `const x = cookieStore.get('a'); return [x instanceof Promise, (await cookieStore.getAll()) instanceof Array]`,
  'cookieStore and document.cookie': `document.cookie = 'dc=5; path=/'; const x = await cookieStore.get('dc'); await cookieStore.delete('dc'); return [x, document.cookie]`,
  'cookieStore options': `const t = Date.now() + 1e6; await cookieStore.set({ name: 'o', value: '2', expires: t, sameSite: 'lax' }); const x = await cookieStore.get({ name: 'o' }); await cookieStore.delete({ name: 'o' }); return [Math.abs(x.expires - t) < 2000, x.sameSite, x.path, (await cookieStore.getAll({ name: 'o' })).length]`,
  'cookieStore errors': `const L = []; for (const x of [['a;b', '1'], ['a=b', '1'], ['', 'a=b'], ['', ''], ['a', 'b;c'], [{ name: 'x', value: '1', domain: 'other.com' }], [{ name: 'x', value: '1', domain: '.localhost' }], [{ name: 'x', value: '1', path: 'foo' }], [{ name: 'x' }], [{ name: 'x', value: '1', sameSite: 'zz' }], []])
    try { await cookieStore.set(...x); L.push('ok') } catch (e) { L.push(e.name + ': ' + e.message) } for (const c of await cookieStore.getAll()) await cookieStore.delete(c.name); return L`,
  'cookieStore get errors': `const L = []; for (const x of [[], [{}], [{ url: '/other' }], [{ url: location.href }]]) try { L.push(await cookieStore.get(...x)) } catch (e) { L.push(e.name + ': ' + e.message) } return L`,
  'cookieStore change': `const L = []; cookieStore.onchange = e => L.push([e.constructor.name, e.changed, e.deleted]); await wait(120); document.cookie = 'zz=1; path=/'; await wait(120); await cookieStore.set('yy', '2'); await wait(120); await cookieStore.delete('zz'); await wait(120); cookieStore.onchange = null; await cookieStore.delete('yy'); return L`,

  'elements as variables': `return [typeof d, d === document.getElementById('d'), window.d === d, 'd' in window, Object.hasOwn(window, 'd'), Object.keys(window).includes('d'), typeof nothing, 'nothing' in window, list.id]`,
  'elements as variables, unknown name': caught(`nothing`),
  'elements as variables, assigned': `l1 = 5; const L = [l1, window.l1]; window.l2 = 6; L.push(l2); delete window.l2; L.push(l2.id); return L`,
  'elements as variables, declared': `const s = document.createElement('script'); s.textContent = 'var l1; window.one = [typeof l1]; var l2 = 3; one.push(l2); let l3 = 4; one.push(l3); function cs() {} one.push(typeof cs)'; document.body.append(s); return one`,
  'elements as variables, added later': `const x = document.createElement('b'); x.id = 'late'; const L = [typeof late]; d.append(x); L.push(late === x); x.id = 'other'; L.push(typeof late, other === x); d.insertAdjacentHTML('beforeend', '<u id="made"></u>'); L.push(made.localName); made.remove(); L.push(typeof made); return L`,
  'elements as variables, names of the browser': `d.insertAdjacentHTML('beforeend', '<u id="Map"></u><u id="name"></u><u id="toString"></u><u id="location"></u><u id="JSON"></u>'); return [typeof Map, typeof name, typeof toString, typeof location.href, typeof JSON.parse]`,
  'elements as variables, by name': `d.insertAdjacentHTML('beforeend', '<form name="fm"></form><img name="im"><input name="inp"><a name="an"></a><iframe name="fr"></iframe><object name="ob"></object>'); return [fm.localName, im.localName, typeof inp, typeof an, fr === d.querySelector('[name=fr]').contentWindow, ob.localName]`,
  'elements as variables, several': `d.insertAdjacentHTML('beforeend', '<u id="two"></u><i id="two"></i>'); return [two.length, two[1].localName, two instanceof HTMLCollection]`,
  'elements as variables, shadow tree': `const r2 = cs.attachShadow({ mode: 'open' }); r2.innerHTML = '<u id="inside"></u>'; return typeof inside`,
  'EventTarget': `return [document, d, window, p.firstChild, new XMLHttpRequest(), new EventTarget(), cookieStore, {}, null, new AbortController().signal].map(x => x instanceof EventTarget)`,

  // A click made by page code does what a click does
  'click(), checkbox': `const L = []; for (const t of ['click', 'input', 'change']) c.addEventListener(t, e => L.push(t + c.checked + e.constructor.name + e.isTrusted)); c.click(); return [c.checked, L]`,
  'click(), checkbox, prevented': `c.onclick = e => { e.preventDefault() }; c.click(); return c.checked`,
  'click(), radio': `r2.click(); return [r1.checked, r2.checked]`,
  'click(), radio, prevented': `r2.onclick = () => false; r2.click(); return [r1.checked, r2.checked]`,
  'click(), radio, checked already': `let n = 0; r1.onchange = () => n++; r1.click(); return n`,
  'click(), label for': `lb.click(); return c.checked`,
  'click(), label around': `lb2.click(); return c2.checked`,
  'click(), box in a label': `c2.click(); return c2.checked`,
  'click(), label events': `const L = []; document.addEventListener('click', e => L.push(e.target.id)); lb2.click(); return L`,
  'click(), fragment link': `fl.click(); return [location.hash, history.length > 0]`,
  'click(), javascript link': `js.click(); await wait(50); return window.jsran`,
  'click(), submit button': `let n = ''; fo.onsubmit = e => { n = e.submitter && e.submitter.id; e.preventDefault() }; go.click(); return n`,
  'click(), other buttons': `let n = 0; fo.onsubmit = () => n++; pl.click(); dis.click(); return n`,
  'click(), disabled': `let n = 0; go.disabled = true; go.onclick = () => n++; go.click(); return n`,
  'click(), disabled fieldset': `let n = 0; fb.onclick = () => n++; fb.click(); return n`,
  'click(), summary': `const L = []; dt.ontoggle = e => L.push(e.constructor.name + e.newState); su.click(); const now = dt.open; await wait(50); return [now, L]`,
  'click(), event': `let x; pl.onclick = e => { x = [e.constructor.name, e instanceof MouseEvent, e.bubbles, e.composed, e.cancelable, e.detail, e.isTrusted, e.target === pl] }; const r0 = pl.click(); return x`,
  'click(), from its own listener': `let n = 0; pl.onclick = () => { n++; pl.click() }; pl.click(); return n`,
  'dispatched MouseEvent': `c.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); su.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); return [c.checked, dt.open]`,
  'dispatched Event': `c.dispatchEvent(new Event('click', { bubbles: true, cancelable: true })); return c.checked`,
  'focus event': `let x; c.onfocus = e => { x = [e.constructor.name, e instanceof FocusEvent, e.bubbles, e.isTrusted, e.relatedTarget] }; c.focus(); return x`,
  'form reset': `const L = []; fo.onreset = e => L.push(e.constructor.name + e.cancelable); fo.q.value = 'changed'; ta.value = 'changed'; c3.checked = true; sel.value = '2'; fo.reset(); return [L, fo.q.value, ta.value, c3.checked, sel.value]`,
  'form reset, button': `fo.q.value = '5'; rs.click(); return fo.q.value`,
  'form reset, prevented': `fo.onreset = () => false; fo.q.value = '5'; fo.reset(); return fo.q.value`,
  'form reset, defaults': `fo.q.value = 'live'; fo.q.defaultValue = 'new'; const L = [fo.q.value, fo.q.defaultValue]; fo.reset(); L.push(fo.q.value); c3.checked = true; L.push(c3.defaultChecked); return L`,
  'form controls by name': `return [fo.q === document.querySelector('[name=q]'), typeof fo.nothing, fo.rg.length, fo.rg.value, fo.elements.q.value, document.named === fo, 'q' in fo]`,
  'textarea value': `return [ta.value, ta.defaultValue, ta.textContent]`,
  'location hash': `location.hash = 'x'; const L = [location.hash, location.href.endsWith('/#x')]; location.href = '#y'; L.push(location.hash); location.assign('#z'); L.push(location.hash); location.replace('#w'); L.push(location.hash); return L`,
  'location hash events': `const L = []; addEventListener('hashchange', e => L.push('hc ' + e.constructor.name + e.oldURL.endsWith('/') + e.newURL.slice(-2))); addEventListener('popstate', e => L.push('ps ' + e.state + e.constructor.name)); const n = history.length; location.hash = '#z'; L.push('sync ' + (history.length - n)); await wait(80);
    history.pushState({ a: 1 }, '', '/pp'); L.push(location.pathname); history.back(); L.push(location.pathname); await wait(80); L.push(location.pathname + location.hash); return L`,
  'location hash, unchanged': `const L = []; location.hash = 'q'; await wait(60); onhashchange = () => L.push('hc'); location.hash = 'q'; await wait(60); location.hash = '#w'; await wait(60); return L`,
  'location, not a URL': caught(`location.href = 'http://['`) .replace("e.name + ': ' + e.message", 'e.name'),
  'location, not a URL, assign': caught(`location.assign('http://[')`) .replace("e.name + ': ' + e.message", 'e.name'),

  'options as a list': `const s = ${BOX}('<select><option>a<option>b</select>').firstChild, L = []; s.options.length = 0; L.push(s.length); s.options[0] = new Option('x', '1'); s[1] = new Option('y', '2');
    s.options.add(new Option('z', '3'), 0); L.push(s.innerHTML); s.options[1] = null; s.options.remove(0); s.options.selectedIndex = 0; L.push(s.innerHTML, s.value, s.options.selectedIndex, s.options instanceof HTMLCollection, String(s.options)); return L`,
  'form around table rows': `const html = '<table><form id=tf><tr><td><input name=a value=1><select name=s><option>q</select></td></tr></form></table>', L = [];
    const look = d => { const f = d.getElementById('tf'), i = d.querySelector('input[name=a]'); L.push(f.contains(i), i.form === f, f.elements.length, new URLSearchParams(new FormData(f)).toString()); f.remove(); L.push(i.form); };
    const fr = document.createElement('iframe'); fr.srcdoc = html; await new Promise(r => { fr.onload = r; document.body.append(fr); }); look(fr.contentDocument); const b = document.createElement('div'); b.innerHTML = html; look({ getElementById: () => b.querySelector('form'), querySelector: s => b.querySelector(s) }); return L`,
  'form entries': `const f = ${BOX}('<form><input name=a value=1><input name=b disabled value=2><fieldset disabled><legend><input name=c value=3></legend><input name=d value=4></fieldset><input type=checkbox name=e checked><select name=g><option disabled>x<option>y</select><textarea name=h>\\n1\\n2</textarea><button name=i value=5></button></form>').firstChild;
    f.addEventListener('formdata', e => e.formData.append('k', '6')); return [[...new FormData(f)], [...new FormData(f, f.querySelector('button'))].length]`,
  'radio buttons, two checked': `const b = ${BOX}('<input type=radio name=rr checked><input type=radio name=rr checked>'), [x, y] = b.children; const L = [x.checked, y.checked, x.defaultChecked]; x.setAttribute('checked', ''); L.push(x.checked, y.checked); y.checked = true; x.removeAttribute('checked'); x.setAttribute('checked', ''); L.push(x.checked, y.checked); return L`,
  'changed controls': `const i = document.createElement('input'); i.value = 'a'; i.setAttribute('value', 'b'); const L = [i.value, i.defaultValue], c = i.cloneNode(); c.setAttribute('value', 'c'); L.push(c.value, c.defaultValue); i.type = 'checkbox'; i.checked = false; i.setAttribute('checked', ''); L.push(i.checked); return L`,
  'new Option, chosen': `return [[], ['t', 'v'], ['t', 'v', true], ['t', 'v', true, true], ['t', 'v', false, true]].map(a => { const o = new Option(...a); return [o.childNodes.length, o.text, o.value, o.defaultSelected, o.selected] })`,
  'autocomplete': `const i = document.createElement('input'); return ['', 'on', ' OFF ', 'foo', 'section-a  Shipping work TEL', 'work name', 'username webauthn'].map(v => { i.setAttribute('autocomplete', v); return i.autocomplete })`,
  'names of objects': `const t = o => Object.prototype.toString.call(o); return [t(document.createElement('textarea')), t(document), t(window), t(document.body.childNodes), t(document.body.children), t(new FormData()), t(document.createTextNode('')), t(new Event('x'))]`,
  'title, spaces': `document.title = ' a \\n  b '; return document.title`,
  'link in a label': `const b = ${BOX}('<label><a href="#zz"><i>x</i></a><b>y</b><input type=checkbox></label>'), c = b.querySelector('input'); b.querySelector('i').click(); const L = [c.checked]; b.querySelector('b').click(); L.push(c.checked); return L`,
  'form into a frame': `const b = ${BOX}('<iframe name=fr1></iframe><form action="/sub" target=fr1><input name=q value=1></form>'), f = b.firstChild; await wait(100); const L = [];
    for (let n = 0; n < 2; n++) { const loaded = new Promise(r => { f.onload = r }); b.lastChild.requestSubmit(); await loaded; L.push(f.contentWindow.location.pathname + f.contentWindow.location.search) }
    const own = new Promise(r => { f.onload = r }), d = f.contentDocument; d.body.innerHTML = '<form action="/own"><input name=z value=2></form>'; d.body.firstChild.submit(); await own; L.push(f.contentWindow.location.pathname + f.contentWindow.location.search, location.pathname); return L`,
  'form asked twice': `const f = ${BOX}('<form><input required><button></button></form>').firstChild; let n = 0; f.onsubmit = e => { n++; e.preventDefault(); f.requestSubmit() }; f.lastChild.click(); const L = [n]; f.firstChild.value = 'x'; f.lastChild.click(); L.push(n); return L`,
  ...MORE_SNIPPETS,
};

// Snippets that leave the page, and where they go
export const NAVIGATIONS: Record<string, string> = {
  'link.click()': `nav.click()`, 'link, dispatched': `nav.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`,
  'link, prevented': `nav.onclick = e => e.preventDefault(); nav.click()`,
  'link outside the document': `const x = document.createElement('a'); x.href = '/next?d'; x.click()`,
  'element in a link': `nav.innerHTML = '<b>x</b>'; nav.firstChild.click()`,
  'submit button': `go.click()`, 'submit button, dispatched': `go.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`,
  'form.submit()': `fo.submit()`, 'formaction': `go.formAction = '/other'; go.click()`,
  'location.search': `location.search = '?a=1'`, 'location.pathname': `location.pathname = '/pn'`, 'location': `location = '/l'`, 'window.location': `window.location = '/wl'`, 'document.location': `document.location = '/dl'`,
};

// Where Orbis differs on purpose, or cannot do the same yet
export const DIFFERENT: Record<string, string> = {
  'xpath //li[1] | //p': 'any order is allowed; Orbis gives document order',
  'xpath //b/ancestor::*': 'any order is allowed; Orbis gives document order',
  'xpath //li[1]/preceding::p': 'any order is allowed; Orbis gives document order',
  'xpath string(1 div 3)': 'the standard wants all digits; Chrome writes six',
  'xpath string(1000000000000000000000)': 'the standard has no exponents',
  'xpath string(0.0000001)': 'the standard has no exponents',
  'xpath string(1234567)': 'the standard wants all digits; Chrome writes six',
  'xpath string(123456.789)': 'the standard wants all digits; Chrome writes six',
  'style =': 'Orbis writes no semicolon after the last declaration',
  'computed style object': 'Orbis computes fewer properties',
  'computed style values': 'of stylesheets Orbis computes display and visibility only',
  'computed style is live': 'colours stay as they are written',
  'xpath //*[@id="s"]/@viewBox': 'attribute names of SVG elements are in lower case in Orbis',
};
