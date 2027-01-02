import { MemoraElement, MemoraNode, MemoraTextNode, getAttr, insertNode, make, removeNode, replaceAll, setData } from './node.js';
import { computedStyleOf } from './computed.js';
import { HTML_NS } from './names.js';

// innerText and outerText: the text of an element as it is shown (HTML, "rendered text collection steps")

// What they show is not their content
const ATOMS = new Set(['img', 'input', 'textarea', 'iframe', 'frame', 'audio', 'video', 'canvas', 'object', 'embed', 'meter', 'progress']);
// Of SVG: never drawn where they are written
const NOT_DRAWN = new Set(['defs', 'stop', 'title', 'desc', 'metadata', 'symbol', 'clipPath', 'mask', 'linearGradient', 'radialGradient', 'pattern', 'marker', 'filter', 'style', 'script']);
const isHtml = (el: MemoraElement) => el._ns === undefined || el._ns === HTML_NS;
const isElement = (n: MemoraNode): n is MemoraElement => n.nodeType === 1;

class Writer {
  public text = '';
  // Line breaks between blocks: the largest number asked for, written when more text follows
  private breaks = 0;
  // A space that counts only if something follows on the line
  private space = false;
  private lineStart = true;

  private settle(): void {
    if (this.breaks && this.text) this.text += '\n'.repeat(this.breaks);
    this.breaks = 0;
    if (this.space) this.text += ' ';
    this.space = false;
  }
  // As it is
  public plain(text: string): void {
    if (!text) return;
    this.settle();
    this.text += text;
    this.lineStart = text.endsWith('\n');
  }
  public collapsed(text: string): void {
    for (const part of text.split(/([ \t\n\r\f]+)/)) {
      if (!part) continue;
      if (/^[ \t\n\r\f]/.test(part)) { if (!this.lineStart) this.space = true; } else { this.plain(part); }
    }
  }
  public newline(): void { this.space = false; this.plain('\n'); }
  // The edge of a block
  public edge(breaks: number): void { this.space = false; this.lineStart = true; this.breaks = Math.max(this.breaks, breaks); }
  // A box in the line, whose own lines are its own
  public box(content: () => void): void {
    if (this.space) this.settle();
    this.lineStart = true;
    content();
    this.space = false;
    this.lineStart = false;
  }
}

function transformed(text: string, how: string, language: string): string {
  if (how === 'none') return text;
  const locale = /^(tr|az|lt|el|nl)\b/i.test(language) ? language : undefined;
  if (how.includes('uppercase')) return text.toLocaleUpperCase(locale);
  if (how.includes('lowercase')) return text.toLocaleLowerCase(locale);
  return how.includes('capitalize') ? text.replace(/(^|[^\p{L}\p{N}\p{M}'’_])(\p{L})/gu, (_, before, letter) => before + letter.toLocaleUpperCase(locale)) : text;
}
function languageOf(el: MemoraElement): string {
  for (let e: MemoraElement | null = el; e; e = e.parentNode) { const v = getAttr(e, 'lang'); if (v !== null) return v; }
  return '';
}

function writeText(node: MemoraTextNode, out: Writer): void {
  const el = node.parentNode as MemoraElement;
  const style = computedStyleOf(el);
  if (!style || style.get('visibility') !== 'visible') return;
  const text = transformed(node._data, style.get('text-transform'), languageOf(el));
  const mode = style.get('white-space-collapse');
  // Between the parts of a table nothing is shown
  if (mode !== 'collapse' && /^(table|inline-table|table-(row|(row|header|footer|column)-group))$/.test(style.get('display')) && !/[^ \t\n\r\f]/.test(text)) return;
  if (mode === 'collapse') out.collapsed(text);
  else if (mode === 'preserve-breaks') text.split(/\r\n|\r|\n/).forEach((line, i) => { if (i) out.newline(); out.collapsed(line); });
  else out.plain(text.replace(/\r\n|\r/g, '\n'));
}

// Another cell in the row, or row in the table, comes after this one
function followed(el: MemoraElement, display: string): boolean {
  const same = (n: MemoraNode) => isElement(n) && computedStyleOf(n)?.get('display') === display;
  const next = (of: MemoraElement) => { const kids = (of.parentNode as MemoraNode | null)?._kids ?? []; return kids.slice(kids.indexOf(of) + 1); };
  if (next(el).some(same)) return true;
  // The rows of the groups below
  const group = el.parentNode;
  return display === 'table-row' && !!group && /^table-(row|header|footer)-group$/.test(computedStyleOf(group)?.get('display') ?? '') && next(group).some(n => n._kids.some(same));
}

function walk(node: MemoraNode, out: Writer): void {
  if (node.nodeType === 3 || node.nodeType === 4) { writeText(node as MemoraTextNode, out); return; }
  if (!isElement(node)) return;
  const html = isHtml(node), tag = node.localName;
  if (html ? tag === 'noscript' : NOT_DRAWN.has(tag)) return;
  const display = computedStyleOf(node)?.get('display') ?? 'none';
  if (display === 'none') return;
  const visible = computedStyleOf(node)!.get('visibility') === 'visible';
  if (html && tag === 'br') { if (visible) out.newline(); return; }
  const option = html && (tag === 'option' || tag === 'optgroup');
  const inline = !option && /^(inline|contents|ruby|ruby-.*|table-column|table-column-group)$/.test(display);
  const atom = html && ATOMS.has(tag);
  const content = () => { if (!atom) inside(node, out); };
  if (html && tag === 'select') content();
  else if (html && tag === 'p') { out.edge(2); content(); out.edge(2); }
  else if (!option && display === 'table-cell') { out.box(content); if (followed(node, display)) out.plain('\t'); }
  else if (!option && display === 'table-row') { content(); if (followed(node, display)) out.newline(); }
  else if (!option && /^(inline-|-webkit-inline-)/.test(display)) out.box(content);
  else if (inline) { if (atom) out.box(content); else content(); }
  else if (/^table-(row|header|footer)-group$/.test(display)) content();
  else if (!visible) content();
  else { out.edge(1); content(); out.edge(1); }
}
function inside(el: MemoraElement, out: Writer): void {
  const tag = isHtml(el) ? el.localName : '';
  // Only the summary of closed details
  const closed = tag === 'details' && getAttr(el, 'open') === null;
  const summary = closed ? el._kids.find(k => isElement(k) && k.localName === 'summary') : undefined;
  for (const k of el._kids) {
    if (closed && k !== summary) continue;
    // Text of a list is part of its options
    if ((tag === 'select' || tag === 'optgroup') && !isElement(k)) continue;
    walk(k, out);
  }
}

// `rendered`: the element itself is shown. What is not has no lines to speak of
export function innerTextOf(el: MemoraElement, rendered: boolean): string {
  if (rendered) for (let p = el.parentNode; p; p = p.parentNode) if (isHtml(p) && ATOMS.has(p.localName)) rendered = false;
  if (!rendered || !computedStyleOf(el)) return el.textContent;
  if (isHtml(el) && (ATOMS.has(el.localName) || el.localName === 'br')) return '';
  const out = new Writer();
  inside(el, out);
  return out.text;
}

// Text with <br> for its line breaks
function linesOf(el: MemoraElement, text: string): MemoraNode[] {
  const out: MemoraNode[] = [];
  text.split(/\r\n|\r|\n/).forEach((line, i) => {
    if (i) out.push(el.ownerDocument!.createElement('br'));
    if (line) out.push(make(el, MemoraTextNode, line));
  });
  return out;
}
export function setInnerText(el: MemoraElement, value: unknown): void { replaceAll(el, linesOf(el, value === null ? '' : String(value))); }
export function setOuterText(el: MemoraElement, value: unknown): void {
  const parent = el.parentNode as MemoraNode | null;
  if (!parent) throw new DOMException("Failed to set the 'outerText' property on 'HTMLElement': The element has no parent.", 'NoModificationAllowedError');
  const nodes = linesOf(el, value === null ? '' : String(value));
  if (!nodes.length) nodes.push(make(el, MemoraTextNode, ''));
  const at = parent._kids.indexOf(el), before = parent._kids[at - 1], after = parent._kids[at + 1];
  for (const n of nodes) insertNode(parent, n, el);
  removeNode(parent, el);
  // Texts that meet become one
  const last = nodes[nodes.length - 1];
  if (last.nodeType === 3 && after?.nodeType === 3) { setData(last as MemoraTextNode, (last as MemoraTextNode)._data + (after as MemoraTextNode)._data); removeNode(parent, after); }
  if (nodes[0].nodeType === 3 && before?.nodeType === 3) { setData(before as MemoraTextNode, (before as MemoraTextNode)._data + (nodes[0] as MemoraTextNode)._data); removeNode(parent, nodes[0]); }
}
