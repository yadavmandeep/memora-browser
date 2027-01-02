// Estimated block-flow layout for the native engine (it has no CSS layout engine). Element sizes and
// positions are estimates from the markup: block boxes stack vertically, inline content wraps into lines
// of a fixed average glyph width and line height, inline-style px sizes, display:none and flex rows are
// honoured. Scripts get believable geometry (scrollHeight, offsetTop, getBoundingClientRect,
// IntersectionObserver), which is what infinite scroll and lazy loading check.
import { MemoraDocument, MemoraElement, MemoraNode, domVersion, setGeometryProvider, getAttr, isElement, isText } from './node.js';
import { declaredDisplay } from './style.js';
import { flatKids } from './flat-tree.js';

export interface Box { x: number; y: number; width: number; height: number }
export interface DocumentLayout {
  boxes: Map<MemoraElement, Box>;
  // Size of the scrollable content of each element with children (its own box excluded)
  content: Map<MemoraElement, { width: number; height: number }>;
  width: number;
  height: number;
}

const CHAR_W = 8;          // average glyph advance at 16px
const LINE_H = 20;         // normal line height at 16px
const HIDDEN_TAGS = new Set(['head', 'script', 'style', 'title', 'meta', 'link', 'template', 'noscript', 'base', 'datalist', 'param', 'source', 'track', 'area', 'map']);
const INLINE_TAGS = new Set(['a', 'span', 'b', 'i', 'em', 'strong', 'small', 'code', 'label', 'abbr', 'cite', 'q', 'sub', 'sup', 'u', 's', 'mark', 'time', 'kbd', 'var', 'br', 'bdi', 'bdo', 'data', 'dfn', 'del', 'ins', 'wbr', 'font', 'tt', 'big', 'strike', 'nobr']);
const REPLACED: Record<string, [number, number]> = {
  input: [150, 22], button: [80, 24], select: [120, 22], textarea: [180, 40], img: [100, 100], video: [300, 150],
  canvas: [300, 150], iframe: [300, 150], embed: [300, 150], object: [300, 150], svg: [100, 100], meter: [80, 16], progress: [160, 16],
};
// Font size (px) of headings and default vertical margins (px), as in browsers' UA style sheets
const FONT: Record<string, number> = { h1: 32, h2: 24, h3: 19, h4: 16, h5: 13, h6: 11 };
const MARGIN: Record<string, number> = { p: 16, ul: 16, ol: 16, dl: 16, blockquote: 16, pre: 16, figure: 16, h1: 21, h2: 20, h3: 19, h4: 21, h5: 22, h6: 25, hr: 8, fieldset: 8 };

function inlineStyle(el: MemoraElement): Record<string, string> {
  const css = getAttr(el, 'style');
  const out: Record<string, string> = {};
  if (!css) return out;
  for (const decl of css.split(';')) {
    const i = decl.indexOf(':');
    if (i <= 0) continue;
    const name = decl.slice(0, i).trim().toLowerCase(), value = decl.slice(i + 1).replace(/!important/i, '').trim();
    out[name] = value;
    if (name !== 'margin' && name !== 'padding' && name !== 'inset') continue;
    const v = value.split(/\s+/);
    ['top', 'right', 'bottom', 'left'].forEach((side, at) => { out[name === 'inset' ? side : `${name}-${side}`] = v[at] ?? v[at - 2] ?? v[0]; });
  }
  return out;
}

function px(v: string | undefined, base: number): number | null {
  if (!v) return null;
  const m = /^(-?[\d.]+)(px|%|em|rem|vh|vw)?$/.exec(v.trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  switch (m[2]) {
    case '%': return (n / 100) * base;
    case 'em': case 'rem': return n * 16;
    default: return n;
  }
}

function displayOf(el: MemoraElement, st: Record<string, string>): string {
  const css = declaredDisplay(el);
  // Of a stylesheet's display values only `none` changes this layout: the widths flex and grid items get from it are unknown
  if (css === 'none') return 'none';
  if (st.display && css) return css;
  const tag = el.localName;
  if (HIDDEN_TAGS.has(tag)) return 'none';
  if (tag === 'input' && (getAttr(el, 'type') || '').toLowerCase() === 'hidden') return 'none';
  if (INLINE_TAGS.has(tag)) return 'inline';
  if (tag in REPLACED) return 'inline-block';
  if (tag === 'tr') return 'table-row';
  if (tag === 'td' || tag === 'th') return 'table-cell';
  return 'block';
}

const cache = new WeakMap<MemoraDocument, { version: number; vw: number; vh: number; layout: DocumentLayout }>();

export function documentLayout(doc: MemoraDocument, viewport: { width: number; height: number }): DocumentLayout {
  const hit = cache.get(doc);
  const version = domVersion();
  if (hit && hit.version === version && hit.vw === viewport.width && hit.vh === viewport.height) return hit.layout;
  const layout = computeLayout(doc, viewport);
  cache.set(doc, { version, vw: viewport.width, vh: viewport.height, layout });
  return layout;
}

function computeLayout(doc: MemoraDocument, viewport: { width: number; height: number }): DocumentLayout {
  const boxes = new Map<MemoraElement, Box>();
  const content = new Map<MemoraElement, { width: number; height: number }>();
  const root = doc.documentElement;
  if (!root) return { boxes, content, width: viewport.width, height: viewport.height };

  // Text and inline boxes of one line run (consecutive inline content of a block)
  interface Run { chars: number; extraW: number; lineH: number; inlines: Array<{ el: MemoraElement; start: number; len: number; w?: number; h?: number }> }
  const zeroBox = (el: MemoraElement, x: number, y: number) => {
    boxes.set(el, { x, y, width: 0, height: 0 });
    for (const c of el._kids) if (isElement(c)) zeroBox(c, x, y);
  };

  // Lays out el's children as a block container at (x, y) with the given width; returns content height
  const layoutChildren = (el: MemoraElement, x: number, y: number, width: number, depth: number): number => {
    const st = inlineStyle(el);
    const disp = displayOf(el, st);
    if ((disp === 'flex' || disp === 'inline-flex') && !/column/.test(st['flex-direction'] || '')) return layoutFlexRow(el, x, y, width, depth);
    if (disp === 'table' || el.localName === 'table' || el.localName === 'tbody' || el.localName === 'thead' || el.localName === 'tfoot') {
      return layoutRows(el, x, y, width, depth);
    }
    const lineH = Math.round((FONT[el.localName] ?? 16) * 1.25) || LINE_H;
    let cursor = y;
    let prevMargin = 0;
    let run: Run | null = null;
    const flush = () => {
      if (!run) return;
      const perLine = Math.max(1, Math.floor(width / CHAR_W));
      const totalChars = run.chars + Math.ceil(run.extraW / CHAR_W);
      const lines = Math.max(1, Math.ceil(totalChars / perLine));
      const h = lines * run.lineH;
      for (const i of run.inlines) {
        const lineOf = Math.floor(i.start / perLine);
        const ownLines = Math.max(1, Math.ceil(((i.start % perLine) + i.len) / perLine));
        const bx = x + (ownLines > 1 ? 0 : (i.start % perLine) * CHAR_W);
        const bw = i.w ?? Math.min(width, ownLines > 1 ? width : i.len * CHAR_W);
        const by = cursor + lineOf * run.lineH;
        const bh = i.h ?? ownLines * run.lineH;
        const old = boxes.get(i.el);
        boxes.set(i.el, { x: bx, y: by, width: bw, height: bh });
        // Children of an inline box share its line(s)
        if (!old || old.height === 0) for (const c of i.el._kids) if (isElement(c) && !boxes.has(c)) boxes.set(c, { x: bx, y: by, width: bw, height: bh });
      }
      cursor += h;
      prevMargin = 0;
      run = null;
    };
    const addInline = (node: MemoraNode, r: Run, d: number) => {
      if (isText(node)) {
        const t = node.data.replace(/\s+/g, ' ');
        if (t.trim() || r.chars) r.chars += t.length;
        return;
      }
      if (!(isElement(node))) return;
      const cst = inlineStyle(node);
      const cdisp = displayOf(node, cst);
      if (cdisp === 'none') { zeroBox(node, x, cursor); return; }
      if (node.localName === 'br') { r.chars = Math.ceil(r.chars / Math.max(1, Math.floor(width / CHAR_W))) * Math.max(1, Math.floor(width / CHAR_W)); return; }
      const start = r.chars + Math.ceil(r.extraW / CHAR_W);
      const replaced = REPLACED[node.localName];
      if (cdisp === 'inline-block' || replaced) {
        const w = px(cst.width, width) ?? numAttr(node, 'width') ?? replaced?.[0] ?? estimateWidth(node, width);
        const h = px(cst.height, viewport.height) ?? numAttr(node, 'height') ?? replaced?.[1] ?? LINE_H;
        r.extraW += Math.min(w, width) + CHAR_W;
        r.lineH = Math.max(r.lineH, h);
        r.inlines.push({ el: node, start, len: Math.ceil(w / CHAR_W), w: Math.min(w, width), h });
        if (!replaced && d < MAX_DEPTH) layoutChildren(node, x, cursor, Math.min(w, width), d + 1);
        return;
      }
      const before = r.chars + Math.ceil(r.extraW / CHAR_W);
      for (const c of flatKids(node)) addInline(c, r, d + 1);
      r.inlines.push({ el: node, start, len: Math.max(1, r.chars + Math.ceil(r.extraW / CHAR_W) - before) });
    };

    for (const child of flatKids(el)) {
      if (isText(child)) {
        if (!child.data.trim() && !run) continue;
        run ??= { chars: 0, extraW: 0, lineH, inlines: [] };
        addInline(child, run, depth);
        continue;
      }
      if (!(isElement(child))) continue;
      const cst = inlineStyle(child);
      const cdisp = displayOf(child, cst);
      if (cdisp === 'none') { zeroBox(child, x, cursor); continue; }
      if (cdisp.startsWith('inline')) {
        run ??= { chars: 0, extraW: 0, lineH, inlines: [] };
        addInline(child, run, depth);
        continue;
      }
      flush();
      const pos = (cst.position || '').toLowerCase();
      const outOfFlow = pos === 'absolute' || pos === 'fixed';
      const margin = px(cst['margin-top'], width) ?? MARGIN[child.localName] ?? 0;
      const marginBottom = px(cst['margin-bottom'], width) ?? MARGIN[child.localName] ?? 0;
      const top = outOfFlow ? (px(cst.top, viewport.height) ?? cursor - y) + (pos === 'fixed' ? 0 : y) : cursor + Math.max(0, margin - prevMargin);
      const h = layoutBlock(child, cst, x + (px(cst['margin-left'], width) ?? 0), top, width, depth + 1);
      if (!outOfFlow) {
        cursor = top + h + marginBottom;
        prevMargin = marginBottom;
      }
    }
    flush();
    return cursor - y;
  };

  // One block-level element: its box, its children; returns its border-box height
  const layoutBlock = (el: MemoraElement, st: Record<string, string>, x: number, y: number, avail: number, depth: number): number => {
    const width = Math.max(0, Math.min(avail, px(st.width, avail) ?? px(st['max-width'], avail) ?? avail));
    const pad = (k: string) => px(st[`padding-${k}`], avail) ?? px(st.padding?.split(/\s+/)[0], avail) ?? (k === 'left' && (el.localName === 'ul' || el.localName === 'ol') ? 40 : 0);
    const replaced = REPLACED[el.localName];
    let inner = 0;
    if (depth < MAX_DEPTH && !replaced) inner = layoutChildren(el, x + pad('left'), y + pad('top'), Math.max(0, width - pad('left') - pad('right')), depth);
    const contentH = inner + pad('top') + pad('bottom');
    const fixedH = px(st.height, viewport.height) ?? numAttr(el, 'height') ?? (replaced ? replaced[1] : null);
    const minH = px(st['min-height'], viewport.height) ?? 0;
    const h = Math.max(minH, fixedH ?? contentH);
    boxes.set(el, { x, y, width, height: h });
    content.set(el, { width, height: contentH });
    return h;
  };

  // Table rows: cells side by side with equal widths, the row as tall as its tallest cell
  const layoutRows = (el: MemoraElement, x: number, y: number, width: number, depth: number): number => {
    let cursor = y;
    for (const child of el._kids) {
      if (!(isElement(child))) continue;
      const cst = inlineStyle(child);
      if (displayOf(child, cst) === 'none') { zeroBox(child, x, cursor); continue; }
      if (child.localName === 'tr' || displayOf(child, cst) === 'table-row') {
        const h = layoutFlexRow(child, x, cursor, width, depth + 1, 2);
        boxes.set(child, { x, y: cursor, width, height: h });
        content.set(child, { width, height: h });
        cursor += h;
      } else if (child.localName === 'caption' || child.localName === 'colgroup' || child.localName === 'col') {
        cursor += child.localName === 'caption' ? layoutBlock(child, cst, x, cursor, width, depth + 1) : 0;
      } else {
        cursor += layoutBlock(child, cst, x, cursor, width, depth + 1);
      }
    }
    return cursor - y;
  };

  // Children side by side (flex row / table row); widths from inline styles, else shared equally
  const layoutFlexRow = (el: MemoraElement, x: number, y: number, width: number, depth: number, pad = 0): number => {
    const kids = el._kids.filter((c): c is MemoraElement => isElement(c) && displayOf(c, inlineStyle(c)) !== 'none');
    for (const c of el._kids) if (isElement(c) && !kids.includes(c)) zeroBox(c, x, y);
    if (!kids.length) {
      // a row with only text
      const text = el.textContent.replace(/\s+/g, ' ').trim();
      return text ? Math.ceil((text.length * CHAR_W) / Math.max(CHAR_W, width)) * LINE_H : 0;
    }
    const fixed = kids.map((k) => px(inlineStyle(k).width, width));
    const used = fixed.reduce<number>((s, w) => s + (w ?? 0), 0);
    const free = kids.length - fixed.filter((w) => w !== null).length;
    const share = free ? Math.max(0, (width - used) / free) : 0;
    let cx = x;
    let rowH = 0;
    for (let i = 0; i < kids.length; i++) {
      const w = fixed[i] ?? share;
      const h = layoutBlock(kids[i], inlineStyle(kids[i]), cx, y, w, depth + 1) + pad * 2;
      rowH = Math.max(rowH, h);
      cx += w;
    }
    return rowH;
  };

  const rootSt = inlineStyle(root);
  boxes.set(root, { x: 0, y: 0, width: viewport.width, height: 0 });
  let cursor = 0;
  for (const child of root._kids) {
    if (!(isElement(child))) continue;
    const cst = inlineStyle(child);
    if (displayOf(child, cst) === 'none') { zeroBox(child, 0, 0); continue; }
    // body has an 8px margin in every browser's UA style sheet
    const m = child.localName === 'body' ? (px(cst.margin, viewport.width) ?? 8) : 0;
    cursor += layoutBlock(child, cst, m, cursor + m, viewport.width - 2 * m, 1) + 2 * m;
  }
  const height = Math.max(px(rootSt.height, viewport.height) ?? 0, cursor);
  boxes.set(root, { x: 0, y: 0, width: viewport.width, height });
  content.set(root, { width: viewport.width, height });
  return { boxes, content, width: viewport.width, height };
}

// Recursion guard for pathological nesting (thousands of levels); deeper content keeps zero-size boxes
const MAX_DEPTH = 512;

function numAttr(el: MemoraElement, name: string): number | null {
  const v = getAttr(el, name);
  if (v === null) return null;
  const n = parseFloat(v);
  return Number.isFinite(n) && /^\s*[\d.]+\s*(px)?\s*$/.test(v) ? n : null;
}

function estimateWidth(el: MemoraElement, max: number): number {
  return Math.min(max, Math.max(CHAR_W, el.textContent.replace(/\s+/g, ' ').trim().length * CHAR_W));
}

// ── Element geometry for the DOM surface (dom-compat.ts, node.ts) ──────────────────────────────────

export interface ClientRect { x: number; y: number; width: number; height: number; top: number; left: number; right: number; bottom: number }

// The window the document is shown in (sandbox global): viewport size and scroll position
export function viewportOf(doc: MemoraDocument | null): { width: number; height: number } {
  const w: any = (doc as any)?.defaultView;
  return { width: Number(w?.innerWidth) || 1280, height: Number(w?.innerHeight) || 800 };
}

function windowScroll(doc: MemoraDocument | null): { x: number; y: number } {
  const w: any = (doc as any)?.defaultView;
  return { x: Number(w?.scrollX) || 0, y: Number(w?.scrollY) || 0 };
}

// Box in document coordinates (zeros when detached)
export function documentBox(el: MemoraElement): Box {
  const doc = el.ownerDocument;
  if (!doc || !el.isConnected) return { x: 0, y: 0, width: 0, height: 0 };
  return documentLayout(doc, viewportOf(doc)).boxes.get(el) ?? { x: 0, y: 0, width: 0, height: 0 };
}

export function contentSize(el: MemoraElement): { width: number; height: number } {
  const doc = el.ownerDocument;
  if (!doc || !el.isConnected) return { width: 0, height: 0 };
  return documentLayout(doc, viewportOf(doc)).content.get(el) ?? { width: 0, height: 0 };
}

// getBoundingClientRect(): the document box moved by the window's and scrolled ancestors' offsets
export function clientRect(el: MemoraElement): ClientRect {
  const b = documentBox(el);
  const s = windowScroll(el.ownerDocument);
  let x = b.x - s.x;
  let y = b.y - s.y;
  for (let p = el.parentNode as any; p && p.nodeType === 1; p = p.parentNode) {
    x -= p.__scrollLeft || 0;
    y -= p.__scrollTop || 0;
  }
  return { x, y, width: b.width, height: b.height, top: y, left: x, right: x + b.width, bottom: y + b.height };
}

setGeometryProvider(clientRect);
