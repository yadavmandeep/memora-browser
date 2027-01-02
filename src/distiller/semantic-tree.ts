import { MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, getAttr, hasAttr, isElement } from '../dom/node.js';
import { matchesSelector, selectAll } from '../dom/selector.js';
import { isDisplayNone, visibilityOf } from '../dom/style.js';
import { PIERCE, deepQuery, flatKids, flatParent, flatText, treeRoot } from '../dom/flat-tree.js';
import { InteractiveElement, SemanticPageSnapshot, SnapshotOptions } from '../types/index.js';
import { convertToMarkdown } from './markdown.js';
import type { RefRegistry } from './refs.js';

// Hidden for the person or a screen reader, with everything inside. `visibility: hidden` is checked per element:
// a descendant can be visible again
function hides(node: MemoraElement): boolean {
  if (getAttr(node, 'aria-hidden') === 'true') return true;
  if (node.localName === 'input' && getAttr(node, 'type') === 'hidden') return true;
  return isDisplayNone(node);
}

export function cleanUrlForLLM(href?: string): string | undefined {
  if (!href) return undefined;
  if (href.startsWith('javascript:')) return 'javascript:void(0)';
  try {
    const u = new URL(href, 'https://memora-distill.local');
    // mailto:, tel:, blob: ... have no origin to rebuild the link from
    if (!/^https?:$/.test(u.protocol)) return href.length > 120 ? href.slice(0, 117) + '...' : href;
    // If it is an ad redirect wrapper, unwrap the target url if present
    if (u.pathname.includes('/clk') || u.pathname.includes('/sspa/click') || u.pathname.includes('/adclick')) {
      const target = u.searchParams.get('url') || u.searchParams.get('r');
      if (target) {
        return cleanUrlForLLM(target);
      }
    }
    // Strip heavy tracking tokens, affiliate hashes, session tracking
    const trackingParams = [
      'ref', 'ref_', 'pf_rd_r', 'pf_rd_p', 'pd_rd_r', 'pd_rd_w', 'pd_rd_wg',
      'qid', 'spc', 'sp_csd', 'dib', 'dib_tag', 'aref', 'content-id', 'p',
      'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
      'fbclid', 'gclid', 'msclkid', 'dclid'
    ];
    for (const p of trackingParams) {
      u.searchParams.delete(p);
    }
    const hasOrigin = u.origin !== 'https://memora-distill.local';
    let clean = (hasOrigin ? u.origin : '') + u.pathname;
    if (u.search && u.search.length > 1) {
      clean += u.search;
    }
    // Truncate if still excessively long
    return clean.length > 120 ? clean.slice(0, 117) + '...' : clean;
  } catch {
    return href.length > 120 ? href.slice(0, 117) + '...' : href;
  }
}

// Common noisy layout/boilerplate elements to automatically skip in Action Map
const DEFAULT_NOISE_SELECTORS = [
  '#nav-assist-skip-to-main-content',
  '#nav-assist-skip-to-results',
  '#nav-assist-skip-to-filters',
  '.skip-to-content',
  '.skip-link',
  '#cookie-banner',
  '.cookie-banner',
  '#onetrust-banner-sdk'
];

function hasHiddenAncestor(node: MemoraElement): boolean {
  let cur = flatParent(node);
  while (cur && cur.nodeType === 1) {
    if (hides(cur)) return true;
    cur = flatParent(cur);
  }
  return cur === undefined;
}

function compileExcludeMatcher(excludeSelectors: string[]): (elem: MemoraElement) => boolean {
  if (!excludeSelectors.length) return () => false;
  const ids = new Set<string>();
  const classes = new Set<string>();
  const complex: string[] = [];
  for (const raw of excludeSelectors) {
    const sel = raw.trim();
    if (/^#[a-zA-Z0-9_-]+$/.test(sel)) ids.add(sel.slice(1));
    else if (/^\.[a-zA-Z0-9_-]+$/.test(sel)) classes.add(sel.slice(1));
    else if (sel) complex.push(sel);
  }
  return (elem: MemoraElement) => {
    if (ids.size) {
      const id = getAttr(elem, 'id');
      if (id && ids.has(id)) return true;
    }
    if (classes.size) {
      const cls = getAttr(elem, 'class');
      if (cls) {
        for (const c of cls.trim().split(/\s+/)) {
          if (classes.has(c)) return true;
        }
      }
    }
    for (const sel of complex) {
      try {
        if (matchesSelector(elem, sel)) return true;
      } catch {
        // Ignore invalid selector syntax
      }
    }
    return false;
  };
}

function isUnique(selector: string, node: MemoraElement, root: MemoraDocument | MemoraElement): boolean {
  try {
    const matches = selectAll(selector, root);
    return matches.length === 1 && matches[0] === node;
  } catch {
    return false;
  }
}

// :nth-of-type position. `cache` holds every child of a parent after the first request: counting siblings again for
// each element of a long list is quadratic
function getSiblingNthOfType(element: MemoraElement, cache: Map<MemoraElement, number> = new Map()): number {
  if (!element.parentNode) return 1;
  const known = cache.get(element);
  if (known !== undefined) return known;
  const counts = new Map<string, number>();
  const siblings = element.parentNode._kids;
  for (let i = 0; i < siblings.length; i++) {
    const child = siblings[i];
    if (!isElement(child)) continue;
    const n = (counts.get(child.localName) ?? 0) + 1;
    counts.set(child.localName, n);
    cache.set(child, n);
  }
  return cache.get(element) ?? 1;
}

// How often each candidate selector occurs in the page, built once per snapshot. Checking a candidate
// with querySelectorAll scans the whole document; on link-heavy pages (thousands of links, 10k+ nodes)
// that made snapshots take minutes and froze the process.
export interface SelectorIndex {
  counts: Map<string, number>;
  // tag.class -> elements, for multi-class candidates
  byClass: Map<string, MemoraElement[]>;
  // :nth-of-type positions computed so far
  nth: Map<MemoraElement, number>;
}

const INDEXED_ATTRS = ['name', 'aria-label', 'placeholder'];
const TEST_ATTRS = ['data-testid', 'data-test-id', 'data-qa', 'data-cy'];
const SIMPLE_ID = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const SIMPLE_CLASS = /^[a-zA-Z_-][a-zA-Z0-9_-]*$/;
const q = (v: string) => v.replace(/"/g, '\\"');

// Selector of an element that may be in a shadow tree: its host's selector, then its own one inside (see deepQuery)
function pageSelector(node: MemoraElement, indexOf: (root: MemoraElement) => SelectorIndex): string {
  const root = treeRoot(node) as MemoraElement;
  const own = generateUniqueSelector(node, root, indexOf(root));
  return root instanceof MemoraShadowRoot ? pageSelector(root.host, indexOf) + PIERCE + own : own;
}

export function buildSelectorIndex(root: MemoraDocument | MemoraElement): SelectorIndex {
  const counts = new Map<string, number>();
  const byClass = new Map<string, MemoraElement[]>();
  const inc = (k: string) => counts.set(k, (counts.get(k) || 0) + 1);
  const stack: MemoraNode[] = [...root._kids];
  while (stack.length) {
    const n = stack.pop()!;
    if (!(isElement(n))) continue;
    const tag = n.localName.toLowerCase();
    const id = getAttr(n, 'id');
    if (id) inc(`id:${id}`);
    for (const a of TEST_ATTRS) {
      const v = getAttr(n, a);
      if (v !== null) inc(`[${a}="${q(v)}"]`);
    }
    for (const a of INDEXED_ATTRS) {
      const v = getAttr(n, a);
      if (v !== null) inc(`${tag}[${a}="${q(v)}"]`);
    }
    const cls = getAttr(n, 'class');
    if (cls) {
      for (const c of new Set(cls.trim().split(/\s+/))) {
        if (!SIMPLE_CLASS.test(c)) continue;
        const k = `${tag}.${c}`;
        inc(k);
        let list = byClass.get(k);
        if (!list) byClass.set(k, (list = []));
        list.push(n);
      }
    }
    for (let i = n._kids.length - 1; i >= 0; i--) stack.push(n._kids[i]);
  }
  return { counts, byClass, nth: new Map() };
}

export function generateUniqueSelector(node: MemoraElement, root: MemoraDocument | MemoraElement, index?: SelectorIndex): string {
  const tag = node.localName.toLowerCase();
  // With an index, a candidate is unique when it occurs once (the node itself has the attribute)
  const unique = (cand: string, key: string = cand) => (index ? index.counts.get(key) === 1 : isUnique(cand, node, root));

  const id = getAttr(node, 'id');
  // 1. Try standard simple ID
  if (id) {
    if (SIMPLE_ID.test(id)) {
      const cand = `#${id}`;
      if (unique(cand, `id:${id}`)) return cand;
    }
    const idAttr = `[id="${q(id)}"]`;
    if (unique(idAttr, `id:${id}`)) return idAttr;
  }

  // 2. Try Test ID attributes
  for (const attr of TEST_ATTRS) {
    const val = getAttr(node, attr);
    if (val) {
      const cand = `[${attr}="${q(val)}"]`;
      if (unique(cand)) return cand;
    }
  }

  // 3. Try name attribute
  const name = getAttr(node, 'name');
  if (name) {
    const cand = `${tag}[name="${q(name)}"]`;
    if (unique(cand)) return cand;
  }

  // 4. Try aria-label
  const ariaLabel = getAttr(node, 'aria-label');
  if (ariaLabel) {
    const cand = `${tag}[aria-label="${q(ariaLabel)}"]`;
    if (unique(cand)) return cand;
  }

  // 5. Try placeholder
  const placeholder = getAttr(node, 'placeholder');
  if (placeholder) {
    const cand = `${tag}[placeholder="${q(placeholder)}"]`;
    if (unique(cand)) return cand;
  }

  // 6. Try unique classes
  const className = getAttr(node, 'class');
  if (className) {
    const classes = className.trim().split(/\s+/).filter(c => /^[a-zA-Z_-][a-zA-Z0-9_-]*$/.test(c));
    for (const cls of classes) {
      const cand = `${tag}.${cls}`;
      if (unique(cand)) return cand;
    }
    if (classes.length > 1) {
      const combo = classes.slice(0, 3);
      const cand = `${tag}.${combo.join('.')}`;
      if (index) {
        const bucket = index.byClass.get(`${tag}.${combo[0]}`) || [];
        let n = 0;
        for (const el of bucket) {
          const set = new Set((getAttr(el, 'class') || '').trim().split(/\s+/));
          if (combo.every((c) => set.has(c)) && ++n > 1) break;
        }
        if (n === 1) return cand;
      } else if (isUnique(cand, node, root)) {
        return cand;
      }
    }
  }

  // 7. Build hierarchical path with :nth-of-type disambiguation
  const path: string[] = [];
  let current: MemoraElement | null = node;

  while (current && current !== root && current.nodeType === 1) {
    const curTag = current.localName.toLowerCase();
    if (current.id && SIMPLE_ID.test(current.id) && (!index || index.counts.get(`id:${current.id}`) === 1)) {
      path.unshift(`#${current.id}`);
      break;
    }
    const nth = getSiblingNthOfType(current, index?.nth);
    path.unshift(`${curTag}:nth-of-type(${nth})`);
    current = current.parentNode;
  }

  const hierarchical = path.join(' > ');
  // An nth-of-type chain from the root or from a unique id names exactly one element
  if (hierarchical && (index || isUnique(hierarchical, node, root))) {
    return hierarchical;
  }

  return hierarchical || tag;
}

// Input types that are buttons, toggles or hidden: their value is a label or a constant, not typed text
const BUTTON_LIKE_INPUTS = ['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'hidden', 'file', 'range', 'color'];

// Text of the <label> for a form control: pre-indexed <label for="id"> map or wrapping <label>
function buildLabelForMap(doc: MemoraElement): Map<string, string> {
  const map = new Map<string, string>();
  for (const lbl of doc.querySelectorAll('label')) {
    const f = getAttr(lbl, 'for');
    if (f && !map.has(f)) map.set(f, flatText(lbl).trim());
  }
  return map;
}

function labelText(el: MemoraElement, labelMap: Map<string, string>): string {
  const tag = el.localName.toLowerCase();
  if (!['input', 'select', 'textarea'].includes(tag)) return '';
  const id = getAttr(el, 'id');
  if (id) {
    const hit = labelMap.get(id);
    if (hit) return hit;
  }
  let p = el.parentNode;
  while (p && isElement(p)) {
    if (p.localName.toLowerCase() === 'label') {
      // The label's own words, without the text of the control inside it
      return p._kids.filter((c) => c !== el).map((c) => flatText(c)).join(' ').trim();
    }
    p = p.parentNode;
  }
  return '';
}

export interface SnapshotPart {
  // Frame id ("f1"...) for iframe documents; undefined for the top document
  frame?: string;
  frameUrl?: string;
  frameName?: string;
  doc: MemoraDocument;
  url: string;
}

interface CollectedAction { item: Omit<InteractiveElement, 'actionId'>; node: MemoraElement }

// Interactive elements of one document, in document order (no ids yet)
function collectActions(doc: MemoraDocument, options: SnapshotOptions, frame?: string): CollectedAction[] {
  let rootNode: MemoraNode = doc;

  if (options.focusSelector) {
    try {
      const focused = deepQuery(options.focusSelector, doc);
      if (focused) {
        rootNode = focused;
      }
    } catch {
      // Fallback to doc
    }
  }

  const actions: CollectedAction[] = [];
  // Per tree: the document, and each shadow root with something interactive in it
  const indexes = new Map<MemoraElement, SelectorIndex>();
  const indexOf = (root: MemoraElement): SelectorIndex => {
    let index = indexes.get(root);
    if (!index) indexes.set(root, (index = buildSelectorIndex(root)));
    return index;
  };
  const labelMaps = new Map<MemoraNode, Map<string, string>>();
  const labelsOf = (node: MemoraElement): Map<string, string> => {
    const root = treeRoot(node) as MemoraElement;
    let map = labelMaps.get(root);
    if (!map) labelMaps.set(root, (map = buildLabelForMap(root)));
    return map;
  };
  const effectiveExclude = [...(options.excludeSelectors || []), ...DEFAULT_NOISE_SELECTORS];
  const isExcluded = compileExcludeMatcher(effectiveExclude);
  const maxDepth = options.maxDepth;

  // Check ancestors of a focused subtree root once; top-down pruning handles descendants in O(1)
  if (options.filterHidden !== false && rootNode !== doc && isElement(rootNode) && hasHiddenAncestor(rootNode)) {
    return actions;
  }

  function walk(node: MemoraNode, depth: number) {
    if (isElement(node)) {
      if (maxDepth !== undefined && depth > maxDepth) return;
      const tag = node.localName.toLowerCase();

      // Skip non-renderable tags
      if (['script', 'style', 'noscript', 'svg', 'canvas', 'template'].includes(tag)) {
        return;
      }

      // Check visibility filtering (top-down pruning guarantees no hidden ancestor)
      if (options.filterHidden !== false && hides(node)) {
        return;
      }

      // Check excluded selectors (O(1) fast-path for #id and .class)
      if (isExcluded(node)) {
        return;
      }

      const role = (getAttr(node, 'role') || '').toLowerCase();
      const isAriaInteractive = ['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'switch', 'option', 'treeitem'].includes(role);
      const isNativeInteractive = ['button', 'a', 'input', 'select', 'textarea', 'summary'].includes(tag);
      const hasTabIndex = getAttr(node, 'tabindex') === '0';
      const hasOnClick = hasAttr(node, 'onclick');

      if ((isNativeInteractive || isAriaInteractive || hasTabIndex || hasOnClick) && (options.filterHidden === false || visibilityOf(node) === 'visible')) {
        const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
        const rawType = (getAttr(node, 'type') || '').toLowerCase();
        // Fields whose value is what the user typed: never their name, and never shown verbatim
        const isTextField = tag === 'textarea' || (tag === 'input' && !BUTTON_LIKE_INPUTS.includes(rawType));

        // Accessible name: aria-label, then <label>, then placeholder / title; button-like controls may use their value
        let text = (
          getAttr(node, 'aria-label') ||
          (isInput ? labelText(node, labelsOf(node)) : '') ||
          getAttr(node, 'placeholder') ||
          getAttr(node, 'title') ||
          (isTextField ? '' : getAttr(node, 'value') || flatText(node) || '')
        ).trim();

        text = text.replace(/\s+/g, ' ').slice(0, 80);

        const isClickable = !isInput || rawType === 'submit' || rawType === 'button';
        const type = getAttr(node, 'type') || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : undefined);
        const name = getAttr(node, 'name') || undefined;
        // Passwords never leave the page; other typed values are kept for code but hidden from the text maps
        const value = rawType === 'password' ? undefined : (tag === 'textarea' ? node.textContent || getAttr(node, 'value') : getAttr(node, 'value')) || undefined;
        const filled = isTextField && !!(rawType === 'password' ? getAttr(node, 'value') : value);
        const placeholder = getAttr(node, 'placeholder') || undefined;
        const href = getAttr(node, 'href') || undefined;

        // Computed accessible state
        const disabled = hasAttr(node, 'disabled') || getAttr(node, 'aria-disabled') === 'true';
        const checked = hasAttr(node, 'checked') || getAttr(node, 'aria-checked') === 'true';
        const expanded = getAttr(node, 'aria-expanded') === 'true';
        const selected = hasAttr(node, 'selected') || getAttr(node, 'aria-selected') === 'true';

        // Collision-free unique selector
        const selector = pageSelector(node, indexOf);

        actions.push({
          node,
          item: {
            ...(frame ? { frame } : {}),
            ...(getAttr(node, 'id') ? { domId: getAttr(node, 'id')! } : {}),
            tag,
            role: role || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag),
            text: text || `[Untitled ${tag}]`,
            name,
            type,
            value,
            placeholder,
            href,
            selector,
            isClickable,
            isInput,
            disabled,
            checked: checked || undefined,
            expanded: expanded || undefined,
            selected: selected || undefined,
            valueHidden: isTextField || undefined,
            filled: filled || undefined,
          },
        });
      }

      for (const child of flatKids(node)) {
        walk(child, depth + 1);
      }
    }
  }

  // Depth counts from <body> (like the Markdown content) when the whole document is walked
  walk(rootNode, rootNode === doc ? -2 : 0);
  return actions;
}

// One action map line
export function formatActionLine(act: InteractiveElement, options: SnapshotOptions = {}): string {
  let details = '';
  if (act.type) details += ` type="${act.type}"`;
  if (!options.compact) {
    if (act.placeholder) details += ` placeholder="${act.placeholder}"`;
    if (act.valueHidden) {
      if (act.filled) details += ` [FILLED]`;
    } else if (act.value) {
      details += ` value="${act.value}"`;
    }
    if (act.href) {
      const cleanHref = cleanUrlForLLM(act.href);
      if (cleanHref) details += ` href="${cleanHref}"`;
    }
  } else if (act.valueHidden && act.filled) {
    details += ` [FILLED]`;
  }
  if (act.disabled) details += ` [DISABLED]`;
  if (act.checked) details += ` [CHECKED]`;
  if (act.expanded) details += ` [EXPANDED]`;
  if (act.selected) details += ` [SELECTED]`;
  if (act.frame) details += ` (frame ${act.frame})`;

  // Only include selector if compactSelectors is explicitly false (normally agent only needs actionId @1, @2)
  if (options.compactSelectors === false) {
    return `[${act.actionId}] [${act.role}] "${act.text}"${details} (selector: ${act.selector})`;
  }
  return `[${act.actionId}] [${act.role}] "${act.text}"${details}`;
}

export function extractSemanticSnapshot(
  doc: MemoraDocument,
  url: string,
  options: SnapshotOptions = {},
  refs?: RefRegistry
): SemanticPageSnapshot {
  return extractFramedSnapshot([{ doc, url }], url, doc.title, options, refs);
}

// Snapshot of a page and its iframes: one action map (ids unique across frames) and the content of each
// document, the frames' content in their own sections. With a registry, ids are stable (see refs.ts).
export function extractFramedSnapshot(
  parts: SnapshotPart[],
  url: string,
  title: string,
  options: SnapshotOptions = {},
  refs?: RefRegistry
): SemanticPageSnapshot {
  const collected: CollectedAction[] = [];
  for (const part of parts) {
    // A focus selector applies to the document that has a match (the top document first)
    if (options.focusSelector && part.frame && safeQuery(parts[0].doc, options.focusSelector)) continue;
    if (options.focusSelector && part.frame && !safeQuery(part.doc, options.focusSelector)) continue;
    collected.push(...collectActions(part.doc, options, part.frame));
  }
  let ids: string[];
  if (refs) {
    ids = refs.assign(collected.map(({ item, node }) => ({
      node, frame: item.frame, selector: item.selector, tag: item.tag, role: item.role, text: item.text,
      name: item.name, type: item.type, href: item.href, id: item.domId,
    })));
  } else {
    ids = collected.map((_, i) => `@${i + 1}`);
  }
  const actions: InteractiveElement[] = collected.map(({ item, node }, i) => {
    (node as any).__actionId = ids[i];
    return { actionId: ids[i], ...item };
  });

  // Intelligent Capping: If page has hundreds of actions (like massive catalogs),
  // cap Action Map to maxActions (default: 80) to preserve agent context window
  const maxActions = options.maxActions ?? 80;
  const totalFound = actions.length;
  const visibleActions = actions.slice(0, maxActions);

  // Build clean, token-condensed action map string for LLM
  const actionLines = visibleActions.map(act => formatActionLine(act, options));

  if (totalFound > maxActions) {
    actionLines.push(`... [${totalFound - maxActions} lower-priority interactive elements omitted for token savings. Use focus="selector" to zoom in.]`);
  }

  const actionMapText = actions.length > 0
    ? `=== INTERACTIVE ACTION MAP (${actions.length} elements${totalFound > maxActions ? `, showing top ${maxActions}` : ''}) ===\n` + actionLines.join('\n')
    : `=== NO INTERACTIVE ELEMENTS FOUND ===`;

  let markdown = '';
  if (!options.interactiveOnly) {
    const sections: string[] = [];
    for (const part of parts) {
      if (options.focusSelector && part.frame && !safeQuery(part.doc, options.focusSelector)) continue;
      const md = convertToMarkdown(part.doc, {
        focusSelector: options.focusSelector,
        excludeSelectors: options.excludeSelectors,
        filterHidden: options.filterHidden,
        maxDepth: options.maxDepth,
      });
      if (!part.frame) sections.push(md);
      else if (md) sections.push(`--- iframe ${part.frame}${part.frameName ? ` "${part.frameName}"` : ''} (${part.frameUrl ?? part.url}) ---\n${md}`);
    }
    markdown = sections.filter(Boolean).join('\n\n');
  }

  const totalChars = (title + actionMapText + markdown).length;
  const tokenEstimate = Math.ceil(totalChars / 4);

  return {
    url,
    title: title || 'Untitled Page',
    tokenEstimate,
    interactiveCount: actions.length,
    actions,
    actionMapText,
    markdown
  };
}

function safeQuery(doc: MemoraDocument, selector: string): boolean {
  try {
    return !!deepQuery(selector, doc);
  } catch {
    return false;
  }
}
