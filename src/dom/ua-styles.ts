import { getAttr, hasAttr, type MemoraElement } from './node.js';

// Styles elements have without any CSS of the page: the browser's own stylesheet (HTML, "Rendering"), and attributes such
// as width and bgcolor.

export const UA_STYLES = `
html, address, article, aside, blockquote, body, center, dd, details, dialog, dir, div, dl, dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hgroup, hr, legend, listing, main, menu, nav, ol, optgroup, option, p, plaintext, pre, search, section, summary, ul, xmp, frameset, frame { display: block }
area, base, basefont, datalist, head, link, meta, noembed, noframes, noscript, param, rp, script, style, template, title { display: none }
[hidden]:not([hidden="until-found" i]), dialog:not([open]), input[type="hidden" i], embed[hidden] { display: none }
[popover]:not(:popover-open):not(dialog[open]) { display: none }
[popover] { position: fixed; inset: 0; width: fit-content; height: fit-content; margin: auto; border: solid; padding: 0.25em; overflow: auto; color: canvastext; background-color: canvas }
embed[hidden] { display: inline; height: 0; width: 0 }
body { margin: 8px }
address, cite, dfn, em, i, var { font-style: italic }
b, strong { font-weight: bolder }
code, kbd, samp, tt, pre, listing, plaintext, xmp { font-family: monospace; font-size: 13px }
pre, listing, plaintext, xmp { white-space: pre; margin-block: 1em }
pre code, pre kbd, pre samp, pre tt, code code { font-size: inherit }
big { font-size: larger }
small, sub, sup { font-size: smaller }
sub { vertical-align: sub }
sup { vertical-align: super }
mark { background-color: mark; color: marktext }
u, ins { text-decoration: underline }
s, strike, del { text-decoration: line-through }
abbr[title], acronym[title] { text-decoration: dotted underline }
q::before { content: open-quote }
q::after { content: close-quote }
nobr { white-space: nowrap }
center { text-align: -webkit-center }
a:any-link { color: -webkit-link; cursor: pointer; text-decoration: underline }
blockquote, figure { margin-block: 1em; margin-inline: 40px }
dl, dir, menu, ol, ul { margin-block: 1em }
dd { margin-inline-start: 40px }
dir, menu, ol, ul { padding-inline-start: 40px }
:is(ul, ol, dir, menu, dl) :is(ul, ol, dir, menu, dl) { margin-block: 0 }
ol { list-style-type: decimal }
ul, menu, dir { list-style-type: disc }
:is(ul, ol, menu, dir) ul { list-style-type: circle }
:is(ul, ol, menu, dir) :is(ul, ol, menu, dir) ul { list-style-type: square }
li { display: list-item; text-align: match-parent }
p { margin-block: 1em }
h1 { font-size: 2em; margin-block: 0.67em }
h2 { font-size: 1.5em; margin-block: 0.83em }
h3 { font-size: 1.17em; margin-block: 1em }
h4 { margin-block: 1.33em }
h5 { font-size: 0.83em; margin-block: 1.67em }
h6 { font-size: 0.67em; margin-block: 2.33em }
h1, h2, h3, h4, h5, h6 { font-weight: bold }
hr { color: gray; border: 1px inset; margin: 0.5em auto; overflow: hidden }
table { display: table; border-collapse: separate; border-spacing: 2px; box-sizing: border-box; text-indent: initial }
caption { display: table-caption; text-align: -webkit-center }
colgroup { display: table-column-group }
col { display: table-column }
thead { display: table-header-group; vertical-align: middle }
tbody { display: table-row-group; vertical-align: middle }
tfoot { display: table-footer-group; vertical-align: middle }
table > tr { vertical-align: middle }
tr { display: table-row; vertical-align: inherit }
td, th { display: table-cell; vertical-align: inherit; padding: 1px }
th { font-weight: bold; text-align: center }
input, select, button, textarea { margin: 0; font: 13.3333px Arial; text-rendering: auto; color: fieldtext; letter-spacing: normal; word-spacing: normal; line-height: normal; text-transform: none; text-indent: 0; text-shadow: none; display: inline-block; text-align: start }
input { padding: 1px 2px; background-color: field; border: 2px inset light-dark(#767676, #858585); cursor: text }
input[type="checkbox" i], input[type="radio" i] { background-color: initial; cursor: default; margin: 3px 3px 3px 4px; padding: initial; border: initial; box-sizing: border-box }
input[type="radio" i] { margin: 3px 3px 0 5px }
input[type="range" i] { margin: 2px; padding: initial; border: initial; background-color: initial; cursor: default; color: light-dark(#101010, white) }
input[type="image" i] { padding: initial; background-color: initial; border: initial; cursor: pointer }
input[type="file" i] { padding: initial; background-color: initial; border: initial; cursor: default; align-items: baseline }
input[type="color" i] { padding: 1px 2px; background-color: buttonface; border: 1px solid light-dark(#767676, #858585); cursor: default; box-sizing: border-box; width: 50px; height: 27px }
input[type="search" i] { box-sizing: border-box }
button, input:is([type="button" i], [type="submit" i], [type="reset" i]) { align-items: flex-start; text-align: center; cursor: default; padding: 1px 6px; border: 2px outset buttonborder; box-sizing: border-box; background-color: buttonface; color: buttontext }
textarea { background-color: field; border: 1px solid light-dark(#767676, #858585); padding: 2px; white-space: pre-wrap; overflow-wrap: break-word; cursor: text; resize: both; overflow: auto; font-family: monospace }
select { box-sizing: border-box; align-items: center; border: 1px solid light-dark(#767676, #858585); background-color: field; cursor: default; white-space: pre; border-radius: 0 }
select[size], select[multiple] { overflow-x: hidden; overflow-y: scroll }
option { min-height: 1.2em; padding: 0 2px 1px; white-space: nowrap }
optgroup { font-weight: bolder }
:disabled { cursor: default }
button:disabled, input:is([type="button" i], [type="submit" i], [type="reset" i]):disabled { color: light-dark(rgba(16, 16, 16, 0.3), rgba(255, 255, 255, 0.3)); border-color: light-dark(rgba(118, 118, 118, 0.3), rgba(195, 195, 195, 0.3)) }
input:disabled, textarea:disabled { color: light-dark(#545454, #aaaaaa); background-color: light-dark(rgba(239, 239, 239, 0.3), rgba(59, 59, 59, 0.3)) }
label { cursor: default }
fieldset { margin-inline: 2px; padding-block: 0.35em 0.625em; padding-inline: 0.75em; border: 2px groove threedface; min-inline-size: min-content }
legend { padding-inline: 2px }
meter, progress { display: inline-block; box-sizing: border-box; height: 1em; vertical-align: -0.2em; width: 5em }
progress { width: 10em }
img, video, canvas, iframe, embed, object { overflow: clip; overflow-clip-margin: content-box }
iframe { border: 2px inset; overflow: clip }
video { object-fit: contain }
video, canvas { overflow: clip }
audio:not([controls]) { display: none }
summary { display: list-item }
details > summary:first-of-type { list-style: disclosure-closed inside }
details[open] > summary:first-of-type { list-style-type: disclosure-open }
slot { display: contents }
ruby { display: ruby }
rt { display: ruby-text; font-size: 50%; text-align: start }
bdi, output { unicode-bidi: isolate }
bdo { unicode-bidi: bidi-override }
[dir] { unicode-bidi: isolate }
[dir="rtl" i] { direction: rtl }
[dir="ltr" i] { direction: ltr }
[dir="auto" i]:dir(rtl) { direction: rtl }
[dir="auto" i]:dir(ltr) { direction: ltr }
bdo[dir] { unicode-bidi: isolate-override }
dialog { position: absolute; inset-inline: 0; width: fit-content; height: fit-content; margin: auto; border: solid; padding: 1em; background-color: canvas; color: canvastext }
dialog:modal { position: fixed; inset-block: 0; max-width: calc(100% - 2em - 6px); max-height: calc(100% - 2em - 6px); overflow: auto }
dialog::backdrop { position: fixed; inset: 0; background-color: rgba(0, 0, 0, 0.1) }
:focus-visible { outline: auto 1px -webkit-focus-ring-color }
marquee { display: inline-block; width: -webkit-fill-available }
::marker { unicode-bidi: isolate; font-variant-numeric: tabular-nums; text-transform: none; text-indent: 0 }
::placeholder { color: darkgray; cursor: text }
::file-selector-button { padding: 1px 6px; border: 2px outset buttonborder; background-color: buttonface; color: buttontext; box-sizing: border-box; display: inline-block; font: 13.3333px Arial; text-align: center; margin-inline-end: 4px; cursor: default }
::selection { }
`;

const SVG_ROOT = 'overflow: hidden';
const size = (v: string | null, zero = true): string | null => {
  const m = /^\s*\+?(\d+(?:\.\d+)?|\.\d+)(%?)/.exec(v ?? '');
  return m && (zero || Number(m[1])) ? `${m[1]}${m[2] || 'px'}` : null;
};
const COLOR = /^#?[0-9a-z]+$/i;
const color = (v: string): string => (/^[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v) ? `#${v}` : v);
const FONT_SIZES = ['x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'xxx-large'];

// Declarations attributes stand for, as CSS text; '' for most elements
export function presentationHints(el: MemoraElement): string {
  if (!el._attrs?.size) return '';
  const tag = el.localName;
  if (el._ns !== undefined && el._ns !== 'http://www.w3.org/1999/xhtml') return svgHints(el);
  let out = '';
  const put = (name: string, value: string | null) => { if (value !== null && value !== '') out += `${name}:${value};`; };
  const attr = (name: string) => getAttr(el, name);
  switch (tag) {
    case 'img': case 'object': case 'embed': case 'iframe': case 'video': case 'canvas': case 'input':
      if (tag === 'input' && attr('type')?.toLowerCase() !== 'image') break;
      if (tag !== 'canvas') { put('width', size(attr('width'))); put('height', size(attr('height'))); }
      if (tag !== 'object' && tag !== 'embed' && tag !== 'iframe' && tag !== 'input') { const w = size(attr('width')), h = size(attr('height')); if (w && h && !(w + h).includes('%')) put('aspect-ratio', `auto ${parseFloat(w)} / ${parseFloat(h)}`); }
      put('margin-inline', size(attr('hspace'))); put('margin-block', size(attr('vspace')));
      if (hasAttr(el, 'border') && tag !== 'iframe') put('border', `${size(attr('border')) ?? '0px'} solid`);
      if (tag === 'iframe' && /^(0|no)$/i.test(attr('frameborder') ?? '')) put('border', '0');
      { const a = attr('align')?.toLowerCase(); if (a === 'left' || a === 'right') put('float', a); else if (a === 'middle' || a === 'center' || a === 'absmiddle') put('vertical-align', 'middle'); else if (a === 'top' || a === 'bottom') put('vertical-align', a === 'top' ? 'top' : 'baseline'); }
      break;
    case 'table':
      put('width', size(attr('width'), false)); put('height', size(attr('height')));
      put('border-spacing', size(attr('cellspacing')));
      if (attr('border') !== null) put('border', `${/^\s*\d/.test(attr('border')!) ? size(attr('border')) : '1px'} outset gray`);
      { const a = attr('align')?.toLowerCase(); if (a === 'center') put('margin-inline', 'auto'); else if (a === 'left' || a === 'right') put('float', a); }
      break;
    case 'td': case 'th': {
      put('width', size(attr('width'), false)); put('height', size(attr('height'), false));
      if (hasAttr(el, 'nowrap')) put('white-space', 'nowrap');
      let table: MemoraElement | null = el;
      while (table && table.localName !== 'table') table = table.parentNode?.nodeType === 1 ? table.parentNode : null;
      if (table) { put('padding', size(getAttr(table, 'cellpadding'))); const b = getAttr(table, 'border'); if (b !== null && !/^\s*0/.test(b)) put('border', '1px inset gray'); }
      break;
    }
    case 'col': put('width', size(attr('width'))); break;
    case 'hr': put('width', size(attr('width'))); { const s = size(attr('size')); if (s) put('height', `${Math.max(0, parseFloat(s) - 2)}px`); } if (hasAttr(el, 'noshade')) put('border-style', 'solid'); if (attr('color')) put('color', color(attr('color')!)); break;
    case 'font': {
      if (COLOR.test(attr('color') ?? '')) put('color', color(attr('color')!));
      put('font-family', attr('face'));
      const m = /^\s*([+-]?)(\d+)/.exec(attr('size') ?? '');
      if (m) put('font-size', FONT_SIZES[Math.min(7, Math.max(1, m[1] ? 3 + Number(m[1] + m[2]) : Number(m[2]))) - 1]);
      break;
    }
    case 'body': if (COLOR.test(attr('text') ?? '')) put('color', color(attr('text')!)); put('margin-block', size(attr('topmargin') ?? attr('marginheight'))); put('margin-inline', size(attr('leftmargin') ?? attr('marginwidth'))); break;
    case 'br': if (attr('clear')) put('clear', /^all$/i.test(attr('clear')!) ? 'both' : attr('clear')!); break;
    case 'ol': case 'ul': case 'li': { const t = attr('type'); const kinds: Record<string, string> = { 1: 'decimal', a: 'lower-alpha', A: 'upper-alpha', i: 'lower-roman', I: 'upper-roman' }; if (t) put('list-style-type', kinds[t] ?? (/^(disc|circle|square|none)$/i.test(t) ? t.toLowerCase() : null)); break; }
    case 'textarea': if (attr('wrap')?.toLowerCase() === 'off') put('white-space', 'pre'); break;
  }
  if (/^(body|table|thead|tbody|tfoot|tr|td|th|marquee)$/.test(tag)) { if (COLOR.test(attr('bgcolor') ?? '')) put('background-color', color(attr('bgcolor')!)); if (attr('background')) put('background-image', `url("${attr('background')!.replace(/["\\\n]/g, '\\$&')}")`); }
  if (/^(div|p|h[1-6]|thead|tbody|tfoot|tr|td|th|caption|col|colgroup|hr)$/.test(tag)) {
    const a = attr('align')?.toLowerCase();
    if (tag === 'hr') { if (a === 'left') put('margin-inline', '0 auto'); else if (a === 'right') put('margin-inline', 'auto 0'); }
    else if (a && /^(left|right|center|middle|justify)$/.test(a)) put('text-align', a === 'justify' ? a : /^(div|t.*|caption)$/.test(tag) ? `-webkit-${a === 'middle' ? 'center' : a}` : a === 'middle' ? 'center' : a);
    const v = attr('valign')?.toLowerCase();
    if (v && /^(top|middle|bottom|baseline)$/.test(v)) put('vertical-align', v);
  }
  return out;
}

const SVG_ATTRIBUTES = new Set(('alignment-baseline baseline-shift clip-path clip-rule color color-interpolation color-interpolation-filters cursor direction display dominant-baseline fill fill-opacity fill-rule filter flood-color flood-opacity font-family font-size '
  + 'font-size-adjust font-stretch font-style font-variant font-weight image-rendering letter-spacing lighting-color marker-end marker-mid marker-start mask mask-type opacity overflow paint-order pointer-events shape-rendering stop-color stop-opacity stroke stroke-dasharray '
  + 'stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity stroke-width text-anchor text-decoration text-rendering unicode-bidi vector-effect visibility word-spacing writing-mode').split(' '));
function svgHints(el: MemoraElement): string {
  if (el._ns !== 'http://www.w3.org/2000/svg') return '';
  let out = el.localName === 'svg' && el.parentNode?.nodeType === 1 && el.parentNode._ns !== el._ns ? `${SVG_ROOT};` : '';
  for (const [name, value] of el._attrs!) {
    // Lengths have no unit there
    if (SVG_ATTRIBUTES.has(name)) out += `${name}:${/^(font-size|letter-spacing|word-spacing)$/.test(name) && /^[\d.]+$/.test(value) ? `${value}px` : value};`;
    else if (el.localName === 'svg' && (name === 'width' || name === 'height') && size(value)) out += `${name}:${/^[\d.]+$/.test(value) ? `${value}px` : value};`;
  }
  return out;
}
