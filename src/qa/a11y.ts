import { parse } from 'parse5';

// Automated accessibility checks on a page's HTML (both engines). Every rule is structural: names come
// from the markup (text, alt, aria-label, aria-labelledby, <label>, title), so any language works the
// same and no word lists are used. Automated checks find only part of the problems a person meets;
// the report says so. Colour contrast needs computed styles and is measured separately on Chrome
// (contrastScript below).

export type Impact = 'critical' | 'serious' | 'moderate' | 'minor';

export interface A11yFinding {
  rule: string;
  wcag: string;       // success criterion, e.g. "1.1.1"
  impact: Impact;
  message: string;
  element: string;    // start of the element's markup
  path: string;       // CSS-like path to the element
}

type Node = any;

const VALID_ROLES = new Set((
  'alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox ' +
  'comment complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic ' +
  'grid gridcell group heading img image insertion link list listbox listitem log main mark marquee math menu menubar ' +
  'menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio ' +
  'radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong ' +
  'subscript suggestion superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree ' +
  'treegrid treeitem doc-abstract doc-acknowledgments doc-afterword doc-appendix doc-backlink doc-biblioentry ' +
  'doc-bibliography doc-biblioref doc-chapter doc-colophon doc-conclusion doc-cover doc-credit doc-credits doc-dedication ' +
  'doc-endnote doc-endnotes doc-epigraph doc-epilogue doc-errata doc-example doc-footnote doc-foreword doc-glossary ' +
  'doc-glossref doc-index doc-introduction doc-noteref doc-notice doc-pagebreak doc-pagelist doc-part doc-preface ' +
  'doc-prologue doc-pullquote doc-qna doc-subtitle doc-tip doc-toc graphics-document graphics-object graphics-symbol'
).split(' '));

const LABELLABLE_INPUTS = new Set(['text', 'email', 'password', 'search', 'tel', 'url', 'number', 'date', 'datetime-local', 'month', 'week', 'time', 'color', 'range', 'file', 'checkbox', 'radio']);

const attr = (n: Node, name: string): string | null => {
  const a = n?.attrs?.find((x: any) => x.name === name);
  return a ? a.value : null;
};
const tag = (n: Node): string => (n?.tagName || '').toLowerCase();

function isHidden(n: Node): boolean {
  for (let c = n; c && c.tagName; c = c.parentNode) {
    if (attr(c, 'hidden') !== null || attr(c, 'aria-hidden') === 'true') return true;
    const style = (attr(c, 'style') || '').replace(/\s+/g, '').toLowerCase();
    if (style.includes('display:none') || style.includes('visibility:hidden')) return true;
    if (tag(c) === 'template') return true;
  }
  return false;
}

function textOf(n: Node, depth = 0): string {
  if (!n || depth > 40) return '';
  if (n.nodeName === '#text') return n.value || '';
  if (n.tagName && (attr(n, 'aria-hidden') === 'true' || attr(n, 'hidden') !== null)) return '';
  if (tag(n) === 'img' || (tag(n) === 'input' && attr(n, 'type') === 'image')) return attr(n, 'alt') || attr(n, 'aria-label') || '';
  if (tag(n) === 'svg') {
    const title = (n.childNodes || []).find((c: Node) => tag(c) === 'title');
    return attr(n, 'aria-label') || (title ? textOf(title, depth + 1) : '');
  }
  const kids = n.content?.childNodes || n.childNodes || [];
  return kids.map((c: Node) => textOf(c, depth + 1)).join(' ');
}

const clean = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();

function snippet(n: Node): string {
  const attrs = (n.attrs || []).filter((a: any) => a.name !== 'style').map((a: any) => `${a.name}="${String(a.value).slice(0, 40)}"`).join(' ');
  const s = `<${tag(n)}${attrs ? ' ' + attrs : ''}>`;
  return s.length > 140 ? s.slice(0, 137) + '…' : s;
}

function cssPath(n: Node): string {
  const parts: string[] = [];
  for (let c = n; c && c.tagName && parts.length < 6; c = c.parentNode) {
    const id = attr(c, 'id');
    if (id) { parts.unshift(`${tag(c)}#${id}`); break; }
    const siblings = (c.parentNode?.childNodes || []).filter((s: Node) => tag(s) === tag(c));
    parts.unshift(siblings.length > 1 ? `${tag(c)}:nth-of-type(${siblings.indexOf(c) + 1})` : tag(c));
  }
  return parts.join(' > ');
}

function walk(n: Node, fn: (n: Node) => void): void {
  if (!n) return;
  if (n.tagName) fn(n);
  for (const c of n.content?.childNodes || n.childNodes || []) walk(c, fn);
}

function isFocusable(n: Node): boolean {
  const t = tag(n);
  if (attr(n, 'disabled') !== null) return false;
  const ti = attr(n, 'tabindex');
  if (ti !== null && Number(ti) < 0) return false;
  if (ti !== null) return true;
  if (t === 'a' || t === 'area') return attr(n, 'href') !== null;
  if (t === 'input') return attr(n, 'type') !== 'hidden';
  return ['button', 'select', 'textarea', 'iframe', 'summary'].includes(t) || attr(n, 'contenteditable') === 'true';
}

export function auditHtml(html: string, opts: { maxFindings?: number } = {}): { findings: A11yFinding[]; checked: Record<string, number> } {
  const doc = parse(html);
  const findings: A11yFinding[] = [];
  const checked: Record<string, number> = {};
  const add = (n: Node, rule: string, wcag: string, impact: Impact, message: string) =>
    findings.push({ rule, wcag, impact, message, element: n ? snippet(n) : '', path: n ? cssPath(n) : '' });
  const count = (rule: string) => { checked[rule] = (checked[rule] || 0) + 1; };

  const all: Node[] = [];
  walk(doc, (n) => all.push(n));
  const byId = new Map<string, Node[]>();
  for (const n of all) {
    const id = attr(n, 'id');
    if (id) byId.set(id, [...(byId.get(id) || []), n]);
  }
  const labelsFor = new Map<string, Node[]>();
  for (const n of all) {
    if (tag(n) === 'label' && attr(n, 'for')) labelsFor.set(attr(n, 'for')!, [...(labelsFor.get(attr(n, 'for')!) || []), n]);
  }
  const referencedIds = new Set<string>();
  for (const n of all) {
    for (const a of ['for', 'aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'list']) {
      for (const id of clean(attr(n, a)).split(' ').filter(Boolean)) referencedIds.add(id);
    }
  }

  const labelledByText = (n: Node): string | null => {
    const ids = clean(attr(n, 'aria-labelledby')).split(' ').filter(Boolean);
    if (!ids.length) return null;
    return clean(ids.map((id) => (byId.get(id)?.[0] ? textOf(byId.get(id)![0]) : '')).join(' '));
  };
  const accessibleName = (n: Node): string => clean(
    labelledByText(n) || attr(n, 'aria-label') || textOf(n) || attr(n, 'title') || (tag(n) === 'input' ? attr(n, 'value') : '') || '',
  );

  // Document
  const htmlEl = all.find((n) => tag(n) === 'html');
  count('html-lang');
  if (htmlEl && !clean(attr(htmlEl, 'lang'))) add(htmlEl, 'html-lang', '3.1.1', 'serious', '<html> has no lang attribute: screen readers cannot pick the right language');
  count('document-title');
  const title = all.find((n) => tag(n) === 'title' && tag(n.parentNode) === 'head');
  if (!title || !clean(textOf(title))) add(htmlEl, 'document-title', '2.4.2', 'serious', 'The page has no <title> (or it is empty)');

  for (const n of all) {
    const t = tag(n);
    const role = clean(attr(n, 'role')).split(' ')[0];

    if (role) {
      count('aria-valid-role');
      if (!VALID_ROLES.has(role)) add(n, 'aria-valid-role', '4.1.2', 'serious', `role="${role}" is not a WAI-ARIA role`);
    }
    for (const a of ['aria-labelledby', 'aria-describedby']) {
      const ids = clean(attr(n, a)).split(' ').filter(Boolean);
      if (ids.length) {
        count('aria-valid-reference');
        const missing = ids.filter((id) => !byId.has(id));
        if (missing.length) add(n, 'aria-valid-reference', '1.3.1', 'serious', `${a} points to missing id(s): ${missing.join(', ')}`);
      }
    }
    const ti = attr(n, 'tabindex');
    if (ti !== null && Number(ti) > 0) {
      count('tabindex-positive');
      add(n, 'tabindex-positive', '2.4.3', 'moderate', `tabindex="${ti}" changes the keyboard order away from the reading order`);
    }

    if (isHidden(n)) {
      // Hidden content: only the "focusable inside aria-hidden" rule applies
      if (attr(n, 'aria-hidden') === 'true' && !isHiddenByOtherMeans(n)) {
        count('aria-hidden-focus');
        const focusable: Node[] = [];
        walk(n, (c) => { if (c !== n && isFocusable(c)) focusable.push(c); });
        if (isFocusable(n)) focusable.unshift(n);
        if (focusable.length) add(focusable[0], 'aria-hidden-focus', '4.1.2', 'serious', `A keyboard-focusable element is inside aria-hidden="true" (${focusable.length} in this subtree): keyboard users reach something screen readers cannot see`);
      }
      continue;
    }

    if (t === 'img' && role !== 'presentation' && role !== 'none') {
      count('image-alt');
      if (attr(n, 'alt') === null && !clean(attr(n, 'aria-label')) && !labelledByText(n) && !clean(attr(n, 'title'))) {
        add(n, 'image-alt', '1.1.1', 'critical', 'Image has no alt attribute (use alt="" for decorative images)');
      }
    }
    if (t === 'input' && attr(n, 'type') === 'image') {
      count('input-image-alt');
      if (!accessibleName(n)) add(n, 'input-image-alt', '1.1.1', 'critical', 'Image button has no alt text');
    }
    if (t === 'area' && attr(n, 'href') !== null) {
      count('area-alt');
      if (!accessibleName(n)) add(n, 'area-alt', '1.1.1', 'critical', 'Image-map area has no alt text');
    }

    const isControl = (t === 'input' && LABELLABLE_INPUTS.has((attr(n, 'type') || 'text').toLowerCase())) || t === 'select' || t === 'textarea';
    if (isControl) {
      count('label');
      const id = attr(n, 'id');
      let wrapped = false;
      // A wrapping <label> counts when it has text of its own (a select's option text is not a label)
      for (let p = n.parentNode; p && p.tagName; p = p.parentNode) {
        if (tag(p) === 'label') {
          wrapped = !!clean((p.childNodes || []).filter((c: Node) => c !== n && !['select', 'textarea'].includes(tag(c))).map((c: Node) => textOf(c)).join(' '));
          break;
        }
      }
      const viaFor = id ? (labelsFor.get(id) || []).some((l) => clean(textOf(l))) : false;
      const named = viaFor || wrapped || !!clean(attr(n, 'aria-label')) || !!labelledByText(n) || !!clean(attr(n, 'title'));
      if (!named) {
        add(n, 'label', '1.3.1', 'critical', clean(attr(n, 'placeholder'))
          ? 'Form field is labelled only by its placeholder, which disappears while typing and is not a reliable label'
          : 'Form field has no label (<label for>, a wrapping <label>, aria-label or aria-labelledby)');
      }
    }

    if (t === 'button' || role === 'button' || (t === 'input' && ['button', 'submit', 'reset'].includes(attr(n, 'type') || ''))) {
      count('button-name');
      const name = accessibleName(n) || (t === 'input' && attr(n, 'type') !== 'button' ? 'default' : '');
      if (!name) add(n, 'button-name', '4.1.2', 'critical', 'Button has no accessible name (icon-only buttons need aria-label)');
    }
    if ((t === 'a' && attr(n, 'href') !== null) || role === 'link') {
      count('link-name');
      if (!accessibleName(n)) add(n, 'link-name', '2.4.4', 'serious', 'Link has no accessible name (no text, alt or aria-label)');
    }
    if (t === 'iframe' || t === 'frame') {
      count('frame-title');
      if (!clean(attr(n, 'title')) && !clean(attr(n, 'aria-label')) && !labelledByText(n)) add(n, 'frame-title', '4.1.2', 'serious', 'Frame has no title describing its content');
    }
    if (t === 'meta') {
      const name = (attr(n, 'name') || '').toLowerCase();
      if (name === 'viewport') {
        count('meta-viewport');
        const c = (attr(n, 'content') || '').toLowerCase().replace(/\s+/g, '');
        const max = /maximum-scale=([\d.]+)/.exec(c);
        if (/user-scalable=(no|0)\b/.test(c) || (max && Number(max[1]) < 2)) add(n, 'meta-viewport', '1.4.4', 'serious', 'The viewport blocks zooming (user-scalable=no or maximum-scale below 2)');
      }
      if ((attr(n, 'http-equiv') || '').toLowerCase() === 'refresh') {
        count('meta-refresh');
        const delay = parseFloat(attr(n, 'content') || '');
        if (delay > 0) add(n, 'meta-refresh', '2.2.1', 'moderate', `The page refreshes or redirects itself after ${delay} s`);
      }
    }
  }

  // Headings: order and presence
  const headings = all.filter((n) => /^h[1-6]$/.test(tag(n)) && !isHidden(n));
  count('heading-order');
  let last = 0;
  for (const h of headings) {
    const level = Number(tag(h)[1]);
    if (last && level > last + 1) add(h, 'heading-order', '1.3.1', 'moderate', `Heading level jumps from h${last} to h${level}`);
    if (!clean(textOf(h))) add(h, 'empty-heading', '1.3.1', 'moderate', 'Heading is empty');
    last = level;
  }
  count('page-has-heading-one');
  if (!headings.some((h) => tag(h) === 'h1')) add(htmlEl, 'page-has-heading-one', '1.3.1', 'minor', 'The page has no <h1>');

  // Duplicate ids: serious when something refers to the id (labels and ARIA then point at the wrong element)
  count('duplicate-id');
  for (const [id, nodes] of byId) {
    if (nodes.length > 1) {
      const used = referencedIds.has(id);
      add(nodes[1], 'duplicate-id', used ? '1.3.1' : '4.1.1', used ? 'serious' : 'minor', `id="${id}" is used ${nodes.length} times${used ? ' and is referenced by a label or ARIA attribute' : ''}`);
    }
  }

  const order: Record<Impact, number> = { critical: 0, serious: 1, moderate: 2, minor: 3 };
  findings.sort((a, b) => order[a.impact] - order[b.impact]);
  return { findings: findings.slice(0, opts.maxFindings ?? 200), checked };

  function isHiddenByOtherMeans(n: Node): boolean {
    for (let c = n.parentNode; c && c.tagName; c = c.parentNode) {
      if (attr(c, 'aria-hidden') === 'true' || attr(c, 'hidden') !== null) return true;
    }
    return attr(n, 'hidden') !== null;
  }
}

// Runs in the page (Chrome): text whose contrast against its effective background is below WCAG 1.4.3
// (4.5:1, or 3:1 for large text: 24px+, or 18.66px+ bold). Backgrounds are found by walking up to the
// first opaque colour; text over images or gradients is reported as "unknown", not as a pass.
export const contrastScript = `(() => {
  const parse = (c) => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const blend = (top, bottom) => ({ r: top.r * top.a + bottom.r * (1 - top.a), g: top.g * top.a + bottom.g * (1 - top.a), b: top.b * top.a + bottom.b * (1 - top.a), a: 1 });
  const bgOf = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.backgroundImage && s.backgroundImage !== 'none') return null;
      const c = parse(s.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
    return bg;
  };
  const out = []; let checked = 0, unknown = 0;
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  while (walker.nextNode()) {
    const t = walker.currentNode; const el = t.parentElement;
    if (!el || seen.has(el) || !t.textContent.trim()) continue;
    seen.add(el);
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || parseFloat(s.opacity) === 0) continue;
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
    checked++;
    const fg = parse(s.color); const bg = bgOf(el);
    if (!fg || !bg) { unknown++; continue; }
    const fgc = fg.a < 1 ? blend(fg, bg) : fg;
    const l1 = lum(fgc), l2 = lum(bg); const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const size = parseFloat(s.fontSize); const bold = parseInt(s.fontWeight, 10) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const need = large ? 3 : 4.5;
    if (ratio < need) {
      const tagName = el.tagName.toLowerCase();
      const id = el.id ? '#' + el.id : '';
      out.push({ ratio: Math.round(ratio * 100) / 100, need, large, text: t.textContent.trim().slice(0, 60), element: '<' + tagName + (id ? ' id="' + el.id + '"' : '') + '>', path: tagName + id, color: s.color, background: 'rgb(' + Math.round(bg.r) + ', ' + Math.round(bg.g) + ', ' + Math.round(bg.b) + ')' });
      if (out.length >= 50) break;
    }
  }
  return { checked, unknown, failures: out };
})()`;
