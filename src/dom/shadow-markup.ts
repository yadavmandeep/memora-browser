import { MemoraDocument, MemoraElement, MemoraNode, MemoraShadowRoot, attachShadowTo, getAttr, insertNodes, isForeign, markupWith, parseNodes, removeNode, replaceAll, type ObjectRealm } from './node.js';
import { parseHTML } from './parser.js';

// Shadow trees in markup: <template shadowrootmode>, getHTML(), setHTMLUnsafe() and Document.parseHTMLUnsafe()

// The shadow root a <template> with these attributes declares for its parent; null: it is an ordinary template
export function declareShadow(host: MemoraElement, read: (name: string) => string | null): MemoraShadowRoot | null {
  const mode = read('shadowrootmode')?.toLowerCase();
  if ((mode !== 'open' && mode !== 'closed') || host._shadow) return null;
  const has = (name: string) => read(name) !== null;
  try {
    const root = attachShadowTo(host, {
      mode, delegatesFocus: has('shadowrootdelegatesfocus'), clonable: has('shadowrootclonable'), serializable: has('shadowrootserializable'),
      slotAssignment: read('shadowrootslotassignment')?.toLowerCase() === 'manual' ? 'manual' : 'named',
    }, true);
    if (has('shadowrootcustomelementregistry')) { root._registry = null; Object.defineProperty(root, '_keepsNull', { value: true, writable: true }); }
    return root;
  } catch { return null; /* not an element that can have one */ }
}

// Turns the templates in parsed markup into the shadow roots they declare. One without a parent element stays
function declareAll(nodes: MemoraNode[]): void {
  for (const node of [...nodes]) {
    if (node.nodeType !== 1) continue;
    const el = node as MemoraElement;
    if (el._content) { declareAll(el._content._kids); continue; }
    for (const kid of [...el._kids]) {
      const template = kid as MemoraElement;
      if (template.localName !== 'template' || isForeign(template)) continue;
      const root = declareShadow(el, name => getAttr(template, name));
      if (!root) continue;
      const content = template._content?._kids ?? [];
      removeNode(el, template);
      insertNodes(root, [...content]);
      declareAll(root._kids);
    }
    declareAll(el._kids);
  }
}

export function parseWithShadows(html: string, owner: MemoraElement): MemoraNode[] {
  const nodes = parseNodes(html, owner, (owner as any).host ?? owner);
  if (/shadowrootmode/i.test(html)) declareAll(nodes);
  return nodes;
}

export function installShadowMarkup(method: (proto: any, name: string, value: (this: any, ...args: any[]) => any) => void): void {
  for (const proto of [MemoraElement.prototype, MemoraShadowRoot.prototype]) {
    method(proto, 'setHTMLUnsafe', function (this: MemoraElement, html: string) {
      if (!arguments.length) throw new TypeError("Failed to execute 'setHTMLUnsafe' on 'Element': 1 argument required, but only 0 present.");
      const nodes = parseWithShadows(String(html), this);
      replaceAll(this.localName === 'template' && !isForeign(this) ? this.content : this, nodes);
    });
    method(proto, 'getHTML', function (this: MemoraElement, options?: { serializableShadowRoots?: boolean; shadowRoots?: Iterable<MemoraShadowRoot> }) {
      const { serializableShadowRoots = false, shadowRoots = [] } = options ?? {};
      const chosen = new Set(shadowRoots);
      for (const root of chosen) if (!(root instanceof MemoraShadowRoot)) throw new TypeError("Failed to execute 'getHTML' on 'Element': Failed to read the 'shadowRoots' property from 'GetHTMLOptions': Failed to convert value to 'ShadowRoot'.");
      return markupWith(this, root => (!!serializableShadowRoots && root.serializable) || chosen.has(root));
    });
  }
}

export function parseHTMLUnsafe(html: string, realm: ObjectRealm): MemoraDocument { return parseHTML(String(html), realm); }
