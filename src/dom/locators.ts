import { MemoraDocument, MemoraElement, MemoraNode, getAttr, isElement } from './node.js';
import { deepQuery, deepQueryAll, flatKids, flatText } from './flat-tree.js';
import { evaluateXPath } from './xpath.js';
import { SemanticPageSnapshot } from '../types/index.js';

/**
 * Context provided to locator strategies during element resolution.
 */
export interface LocatorContext {
  document: MemoraDocument;
  getSemanticSnapshot?: () => SemanticPageSnapshot;
  // The snapshot the caller last saw (its action IDs are the ones an agent refers to)
  lastSnapshot?: () => SemanticPageSnapshot | null;
  // The live element behind an action ID of this document: null when it is gone, undefined when no
  // snapshot of this document has been taken yet
  actionElement?: (actionId: string) => MemoraElement | null | undefined;
}

// Implicit ARIA roles of native elements (the subset agents ask for)
const IMPLICIT_ROLES: Record<string, string> = {
  link: 'a[href], area[href]',
  button: 'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], summary',
  textbox: 'input:not([type]), input[type="text"], input[type="email"], input[type="tel"], input[type="url"], input[type="search"], input[type="password"], textarea',
  searchbox: 'input[type="search"]',
  checkbox: 'input[type="checkbox"]',
  radio: 'input[type="radio"]',
  combobox: 'select',
  listbox: 'select[multiple]',
  option: 'option',
  heading: 'h1, h2, h3, h4, h5, h6',
  img: 'img[alt]',
  list: 'ul, ol',
  listitem: 'li',
  navigation: 'nav',
  main: 'main',
  form: 'form',
  table: 'table',
  row: 'tr',
  cell: 'td',
  dialog: 'dialog',
};

// Accessible name, simplified: aria-label, aria-labelledby, <label>, alt/title/placeholder/value, text
export function accessibleName(el: MemoraElement, doc: MemoraDocument): string {
  const aria = getAttr(el, 'aria-label');
  if (aria) return aria.trim();
  const labelledby = getAttr(el, 'aria-labelledby');
  if (labelledby) {
    const t = labelledby.split(/\s+/).map((id) => doc.getElementById?.(id)?.textContent || '').join(' ').trim();
    if (t) return t;
  }
  const id = getAttr(el, 'id');
  if (id) {
    for (const lbl of doc.querySelectorAll('label')) {
      if (getAttr(lbl, 'for') === id) return lbl.textContent.trim();
    }
  }
  let p: MemoraNode | null = el.parentNode;
  while (p && isElement(p)) {
    if (p.localName.toLowerCase() === 'label') return p.textContent.trim();
    p = p.parentNode;
  }
  return (getAttr(el, 'alt') || getAttr(el, 'title') || getAttr(el, 'placeholder') || getAttr(el, 'value') || flatText(el) || '').trim();
}

/**
 * Strategy interface for resolving an element from a string expression.
 * Modeled after Playwright's modular SelectorEngine architecture.
 */
export interface LocatorStrategy {
  readonly name: string;
  matches(selector: string): boolean;
  resolve(selector: string, ctx: LocatorContext): MemoraElement | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Sequential Action ID Strategy (@1, @2, @4, ...)
// ─────────────────────────────────────────────────────────────────────────────
export class ActionIdStrategy implements LocatorStrategy {
  public readonly name = 'action-id';

  public matches(selector: string): boolean {
    return /^@\d+$/.test(selector.trim());
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const trimmed = selector.trim();

    // An ID belongs to one element. When that element has left the page the action fails: looking the number
    // or its old selector up again could act on a different element.
    const live = ctx.actionElement?.(trimmed);
    if (live !== undefined) return live;

    // No snapshot of this document yet (a fork, or right after a navigation)
    const seen = ctx.lastSnapshot?.()?.actions.find(a => a.actionId === trimmed);
    if (seen) {
      try {
        const el = deepQuery(seen.selector, ctx.document);
        if (el) return el;
      } catch {}
    }
    if (!ctx.getSemanticSnapshot) return null;

    const snapshot = ctx.getSemanticSnapshot();

    // Fast-path: Check direct stamped __actionId on DOM nodes
    const findByActionId = (node: MemoraNode): MemoraElement | null => {
      if (isElement(node)) {
        if ((node as any).__actionId === trimmed) return node;
        for (const child of [...node._kids, ...(node._shadow ? [node._shadow] : [])]) {
          const found = findByActionId(child);
          if (found) return found;
        }
      }
      return null;
    };

    const direct = findByActionId(ctx.document);
    if (direct) return direct;

    // Fallback: Resolve via snapshot action selector
    const match = snapshot.actions.find(a => a.actionId === trimmed);
    if (match) {
      try {
        return deepQuery(match.selector, ctx.document);
      } catch {
        return null;
      }
    }

    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Semantic Action Alias Strategy (@email, @password, @submit, @country, ...)
// ─────────────────────────────────────────────────────────────────────────────
export class SemanticAliasStrategy implements LocatorStrategy {
  public readonly name = 'semantic-alias';

  public matches(selector: string): boolean {
    const trimmed = selector.trim();
    return trimmed.startsWith('@') && !/^@\d+$/.test(trimmed);
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    if (!ctx.getSemanticSnapshot) return null;
    const alias = selector.trim().slice(1).toLowerCase();
    const snapshot = ctx.lastSnapshot?.() ?? ctx.getSemanticSnapshot();

    // Best match wins, not the first: @email should be the email field, not a link "Email us"
    const score = (a: SemanticPageSnapshot['actions'][number]): number => {
      const name = (a.name || '').toLowerCase();
      const text = (a.text || '').toLowerCase();
      const placeholder = (a.placeholder || '').toLowerCase();
      const sel = (a.selector || '').toLowerCase();
      const type = (a.type || '').toLowerCase();
      let s = 0;
      if (name === alias) s = 100;
      else if (sel.includes('#' + alias)) s = 95;
      else if (a.isInput && type === alias) s = 90;
      else if (placeholder === alias || text === alias) s = 80;
      else if (name.includes(alias)) s = 70;
      else if (placeholder.includes(alias)) s = 65;
      else if (sel.includes(alias)) s = 50;
      else if (text.includes(alias)) s = 30;
      if (s && a.isInput) s += 5; // fields before links/buttons with similar words
      return s;
    };
    let match: SemanticPageSnapshot['actions'][number] | undefined;
    let best = 0;
    for (const a of snapshot.actions) {
      const s = score(a);
      if (s > best) {
        best = s;
        match = a;
      }
    }

    if (match) {
      try {
        return deepQuery(match.selector, ctx.document);
      } catch {
        return null;
      }
    }

    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. XPath Strategy (//button, xpath://div/button, xpath=//...)
// ─────────────────────────────────────────────────────────────────────────────
export class XPathStrategy implements LocatorStrategy {
  public readonly name = 'xpath';

  public matches(selector: string): boolean {
    const trimmed = selector.trim();
    return trimmed.startsWith('//') || trimmed.startsWith('xpath:') || trimmed.startsWith('xpath=');
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const expr = selector.trim().replace(/^xpath[:=]/, '').trim();
    try {
      const matches = evaluateXPath(expr, ctx.document, ctx.document);
      return matches.length > 0 ? matches[0] : null;
    } catch {
      return null;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Playwright Text Locator Strategy (text=Submit, text="Sign In", text:...)
// ─────────────────────────────────────────────────────────────────────────────
export class TextLocatorStrategy implements LocatorStrategy {
  public readonly name = 'text';

  public matches(selector: string): boolean {
    const trimmed = selector.trim();
    return trimmed.startsWith('text=') || trimmed.startsWith('text:');
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const textQuery = selector
      .trim()
      .replace(/^text[:=]/, '')
      .replace(/^["']|["']$/g, '')
      .trim()
      .toLowerCase();

    const allElements: MemoraElement[] = [];
    const collect = (node: MemoraNode) => {
      if (isElement(node)) {
        allElements.push(node);
        for (const c of flatKids(node)) collect(c);
      }
    };
    collect(ctx.document);

    // 1. Prioritize interactive elements (button, a, input, select)
    const interactive = allElements.filter(
      e => ['button', 'a', 'input', 'select'].includes(e.localName.toLowerCase()) || getAttr(e, 'role') === 'button'
    );
    const interMatch = interactive.find(
      e => (flatText(e) || getAttr(e, 'value') || '').trim().toLowerCase() === textQuery
    );
    if (interMatch) return interMatch;

    const interSub = interactive.find(
      e => (flatText(e) || getAttr(e, 'value') || '').toLowerCase().includes(textQuery)
    );
    if (interSub) return interSub;

    // 2. Fallback to any element with exact text
    return allElements.find(e => flatText(e).trim().toLowerCase() === textQuery) ?? null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Playwright Label Strategy (label:Email, label="Email Address", label=...)
// ─────────────────────────────────────────────────────────────────────────────
export class LabelLocatorStrategy implements LocatorStrategy {
  public readonly name = 'label';

  public matches(selector: string): boolean {
    const trimmed = selector.trim();
    return trimmed.startsWith('label:') || trimmed.startsWith('label=');
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const labelQuery = selector
      .trim()
      .replace(/^label[:=]/, '')
      .replace(/^["']|["']$/g, '')
      .trim()
      .toLowerCase();

    // A. Match <label> with text
    const labels = deepQueryAll('label', ctx.document);
    for (const lbl of labels) {
      if (lbl.textContent.trim().toLowerCase().includes(labelQuery)) {
        const forId = getAttr(lbl, 'for');
        if (forId) {
          try {
            const input = deepQuery(`#${forId.replace(/"/g, '\\"')}`, ctx.document);
            if (input) return input;
          } catch {}
        }
        const nested = lbl.querySelector('input, select, textarea');
        if (nested) return nested;
      }
    }

    // B. Match aria-label (case-insensitive, like the <label> text above) or aria-labelledby
    for (const el of deepQueryAll('[aria-label]', ctx.document)) {
      if ((getAttr(el, 'aria-label') || '').toLowerCase().includes(labelQuery)) return el;
    }
    for (const el of deepQueryAll('[aria-labelledby]', ctx.document)) {
      if (accessibleName(el, ctx.document).toLowerCase().includes(labelQuery)) return el;
    }

    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 6. Playwright Placeholder Strategy (placeholder:Email, placeholder=...)
// ─────────────────────────────────────────────────────────────────────────────
export class PlaceholderLocatorStrategy implements LocatorStrategy {
  public readonly name = 'placeholder';

  public matches(selector: string): boolean {
    const trimmed = selector.trim();
    return trimmed.startsWith('placeholder:') || trimmed.startsWith('placeholder=');
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const phQuery = selector
      .trim()
      .replace(/^placeholder[:=]/, '')
      .replace(/^["']|["']$/g, '')
      .trim();
    try {
      return deepQuery(`[placeholder*="${phQuery.replace(/"/g, '\\"')}"]`, ctx.document);
    } catch {
      return null;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. TestID Strategy (testid:submit-btn, data-testid=..., data-qa=...)
// ─────────────────────────────────────────────────────────────────────────────
export class TestIdLocatorStrategy implements LocatorStrategy {
  public readonly name = 'testid';

  public matches(selector: string): boolean {
    const trimmed = selector.trim();
    return (
      trimmed.startsWith('testid:') ||
      trimmed.startsWith('testid=') ||
      trimmed.startsWith('data-testid:') ||
      trimmed.startsWith('data-testid=')
    );
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const tid = selector
      .trim()
      .replace(/^(data-)?testid[:=]/, '')
      .replace(/^["']|["']$/g, '')
      .trim();
    for (const attr of ['data-testid', 'data-test-id', 'data-qa', 'data-cy']) {
      try {
        const el = deepQuery(`[${attr}="${tid.replace(/"/g, '\\"')}"]`, ctx.document);
        if (el) return el;
      } catch {}
    }
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 8. Playwright Role Strategy (role:button[name="Submit"], role=...)
// ─────────────────────────────────────────────────────────────────────────────
export class RoleLocatorStrategy implements LocatorStrategy {
  public readonly name = 'role';

  public matches(selector: string): boolean {
    const trimmed = selector.trim();
    return trimmed.startsWith('role:') || trimmed.startsWith('role=');
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const roleMatch = selector.trim().match(/^role[:=]([a-zA-Z]+)(?:\[name=["']?([^"']+)["']?\])?/);
    if (!roleMatch) return null;

    const [, roleName, wantedName] = roleMatch;
    const role = roleName.toLowerCase();
    try {
      // Explicit role="..." plus native elements whose implicit role it is (a[href] is a link)
      const implicit = IMPLICIT_ROLES[role];
      const candidates = deepQueryAll(implicit ? `[role="${role}"], ${implicit}` : `[role="${role}"]`, ctx.document)
        // An explicit different role overrides the implicit one
        .filter((c) => !getAttr(c, 'role') || getAttr(c, 'role')!.toLowerCase() === role);
      if (!wantedName) {
        return candidates.length > 0 ? candidates[0] : null;
      }
      const accLower = wantedName.toLowerCase();
      for (const cand of candidates) {
        if (accessibleName(cand, ctx.document).toLowerCase() === accLower) return cand;
      }
      for (const cand of candidates) {
        if (accessibleName(cand, ctx.document).toLowerCase().includes(accLower)) return cand;
      }
    } catch {}

    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 9. Standard CSS Selector Strategy (#id, .class, input[name="..."])
// ─────────────────────────────────────────────────────────────────────────────
export class CssLocatorStrategy implements LocatorStrategy {
  public readonly name = 'css';

  public matches(selector: string): boolean {
    // Attempt standard CSS unless it has obvious non-CSS prefixes
    const s = selector.trim();
    return !s.startsWith('@') && !s.startsWith('//') && !s.includes(':') && !s.includes('=')
      ? true
      : /^[#.\[a-zA-Z]/.test(s);
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    try {
      return deepQuery(selector.trim(), ctx.document);
    } catch {
      return null;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 10. Fuzzy Attribute Strategy (Bare string like "username" -> #username or [name="username"])
// ─────────────────────────────────────────────────────────────────────────────
export class FuzzyAttributeStrategy implements LocatorStrategy {
  public readonly name = 'fuzzy-attribute';

  public matches(selector: string): boolean {
    return /^[a-zA-Z0-9_-]+$/.test(selector.trim());
  }

  public resolve(selector: string, ctx: LocatorContext): MemoraElement | null {
    const val = selector.trim();
    try {
      const byId = deepQuery(`#${val}`, ctx.document);
      if (byId) return byId;
      const byName = deepQuery(`[name="${val}"]`, ctx.document);
      if (byName) return byName;
      const byTestId = deepQuery(`[data-testid="${val}"]`, ctx.document);
      if (byTestId) return byTestId;
    } catch {}
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Universal Locator Engine (Orchestrator)
// ─────────────────────────────────────────────────────────────────────────────
export class LocatorEngine {
  private strategies: LocatorStrategy[] = [
    new ActionIdStrategy(),
    new SemanticAliasStrategy(),
    new XPathStrategy(),
    new TextLocatorStrategy(),
    new LabelLocatorStrategy(),
    new PlaceholderLocatorStrategy(),
    new TestIdLocatorStrategy(),
    new RoleLocatorStrategy(),
    new CssLocatorStrategy(),
    new FuzzyAttributeStrategy(),
  ];

  /**
   * Register a custom locator strategy (plugin / extension point)
   */
  public registerStrategy(strategy: LocatorStrategy, prepend = false): void {
    if (prepend) {
      this.strategies.unshift(strategy);
    } else {
      this.strategies.push(strategy);
    }
  }

  /**
   * Resolve an element using the registered strategy pipeline.
   */
  public resolve(target: string, ctx: LocatorContext): MemoraElement | null {
    if (!target || typeof target !== 'string') return null;
    const trimmed = target.trim();

    for (const strategy of this.strategies) {
      if (strategy.matches(trimmed)) {
        const found = strategy.resolve(trimmed, ctx);
        if (found) return found;
      }
    }

    // Fallback: If no specialized strategy matched or found element, try standard CSS
    try {
      return deepQuery(trimmed, ctx.document);
    } catch {
      return null;
    }
  }
}

// Default singleton instance
export const defaultLocatorEngine = new LocatorEngine();

