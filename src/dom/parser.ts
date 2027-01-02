import * as parse5 from 'parse5';
import {
  REALM, MemoraNode, MemoraElement, MemoraTextNode, MemoraCommentNode, MemoraDocument, MemoraDocumentType, setFragmentParser, insertNode, removeNode, replaceAll, isForeign, make, makeElement, setAttr, getAttr, hasAttr, dropState, setData,
  templateContent,
  type ObjectRealm,
  setQuirks,
} from './node.js';
import { HTML_NS, XMLNS_NS } from './names.js';
import { parseXMLFragment } from './xml.js';
import { selectAll } from './selector.js';
import { formOf, setParsedForm, settleRadios } from './form-owner.js';
import { setRegistry } from './custom-elements.js';
import { declareShadow } from './shadow-markup.js';

// Controls belong to the form that is open when the parser meets them
const CONTROLS = new Set(['button', 'fieldset', 'input', 'object', 'output', 'select', 'textarea', 'img']);
const Parser: any = (parse5 as any).Parser;
// In the markup of innerHTML, controls belong to the form around them only
function build(nodes: any[], parent: MemoraNode): void {
  const radios: MemoraElement[] = [];
  convertChildren(nodes, parent, radios);
  if (radios.length > 1) settleRadios(radios, el => dropState(el, 'checked'));
}
const hasForm = (el: MemoraElement) => el._attrs?.has('form') ?? false;

// Builds the tree of a document while parse5 reads its markup, so that a script runs with the page as far as it is read
// by then, and can write into it (document.write)
const EMPTY = {};
export class DocumentParser {
  private readonly parser: any;
  private readonly tokenizer: any;
  private mode = 'no-quirks';
  // A script the parser stopped at
  private found: MemoraElement | null = null;
  // Scripts running now, innermost last: what follows the place where they write
  private readonly levels: Array<{ rest?: string }> = [];
  // Text not in the tree yet: parse5 hands it over word by word
  private text = '';
  private textIn!: MemoraNode;
  private textBefore: MemoraNode | null = null;
  private radios: MemoraElement[] = [];
  private readonly shadows = new Map<MemoraElement, MemoraNode>();
  private readonly owners = new Map<MemoraElement, MemoraElement>();
  public ended = false;

  // `open`: more markup comes, until close(). `scripts`: stops at scripts of the page
  constructor(readonly doc: MemoraDocument, html: string, private open = false, scripts = false, private readonly declares = true) {
    const stop = (el: MemoraElement) => { if (scripts && !this.found) { this.found = el; this.tokenizer.pause(); } };
    this.parser = new Parser({ treeAdapter: this.adapter(stop) }, doc, null, stop);
    this.tokenizer = this.parser.tokenizer;
    this.tokenizer.preprocessor.write(html, !open);
  }

  // Reads on. The script it stopped at, or null at the end of what there is
  public next(): MemoraElement | null {
    for (;;) {
      if (!this.found && !this.ended && !this.tokenizer.inLoop) {
        this.tokenizer.paused = false;
        const last = !this.open && !this.levels.length;
        this.tokenizer.write('', last);
        // The end of written text is part of the page at once
        if (!last && !this.found) this.tokenizer.flushCharacters();
      }
      this.flush();
      if (this.radios.length > 1) { settleRadios(this.radios, el => dropState(el, 'checked')); this.radios = this.radios.filter(el => hasAttr(el, 'checked')); }
      const { found } = this;
      if (!found && !this.open && !this.levels.length) this.ended = true;
      if (!found) return null;
      this.found = null;
      // Those in a <template>, and ones taken out meanwhile, do not run
      if (found.isConnected) return found;
    }
  }

  // While a script of the markup runs, what it writes comes right after it
  public enter(): void { this.levels.push({}); }
  public leave(): void {
    const { rest } = this.levels.pop()!;
    if (rest) this.tokenizer.preprocessor.html += rest;
  }
  public get writable(): boolean { return !this.ended && (this.levels.length > 0 || this.open); }
  // A script of the markup runs now
  public get running(): boolean { return this.levels.length > 0; }

  // More markup at the place where page code writes; next() reads it. False: the parser itself called that code (a custom element)
  public write(text: string): boolean {
    if (this.tokenizer.inLoop) { this.tokenizer.insertHtmlAtCurrentPos(text); return false; }
    const input = this.tokenizer.preprocessor;
    const level = this.levels.at(-1);
    if (level && level.rest === undefined) {
      level.rest = input.html.slice(input.pos + 1);
      input.html = input.html.slice(0, input.pos + 1);
    }
    input.write(text, false);
    return true;
  }

  public close(): void { this.open = false; }

  private flush(): void {
    const { text, textIn, textBefore } = this;
    if (!text) return;
    this.text = '';
    const before = textBefore && textBefore.parentNode === (textIn as any) ? textBefore : null;
    const last = before ? textIn._kids[textIn._kids.indexOf(before) - 1] : textIn._kids[textIn._kids.length - 1];
    if (last?.nodeType === 3) setData(last as MemoraTextNode, (last as MemoraTextNode)._data + text, (last as MemoraTextNode)._data.length, 0);
    else insertNode(textIn, make(this.doc, MemoraTextNode, text), before);
  }
  private addText(parent: MemoraNode, text: string, before: MemoraNode | null): void {
    if (this.text && (this.textIn !== parent || this.textBefore !== before)) this.flush();
    this.textIn = parent;
    this.textBefore = before;
    this.text += text;
  }

  private insert(parent: MemoraNode, node: MemoraNode, before: MemoraNode | null): void {
    if (this.text) this.flush();
    const el = node as MemoraElement;
    if (node.nodeType === 1 && parent.nodeType === 1 && el.localName === 'template' && !isForeign(el)) {
      // <template shadowrootmode> declares the shadow root of the element it is in
      const root = this.declares ? declareShadow(parent as MemoraElement, name => getAttr(el, name)) : null;
      if (root) { this.shadows.set(el, root); return; }
    }
    // <... customelementregistry>, or inside of one: not an element of the window's registry
    const registry = node.nodeType === 1 && hasAttr(el, 'customelementregistry') ? null : (parent as MemoraElement)._registry;
    if (registry !== undefined && node.nodeType === 1) setRegistry(el, registry);
    insertNode(parent, node, before);
    const form = this.owners.size ? this.owners.get(el) : undefined;
    if (form) { this.owners.delete(el); if (!hasForm(el) && formOf(el) !== form) setParsedForm(el, form); }
  }

  private adapter(stop: (el: MemoraElement) => void): any {
    const { doc, shadows } = this;
    return {
      createDocument: () => doc,
      createDocumentFragment: () => EMPTY,
      createElement: (name: string, ns: string, attrs: any[]) => {
        const el = ns === HTML_NS ? make(doc, MemoraElement, name) : makeElement(doc, ns, name, null);
        if (attrs.length) addAttributes(el, attrs, true);
        if (ns === HTML_NS) {
          const form = this.parser?.formElement;
          if (form && CONTROLS.has(name) && !this.parser.openElements.tmplCount) this.owners.set(el, form);
          if (name === 'input' && hasAttr(el, 'checked') && getAttr(el, 'type')?.toLowerCase() === 'radio') this.radios.push(el);
        }
        return el;
      },
      createCommentNode: (data: string) => make(doc, MemoraCommentNode, data),
      createTextNode: (value: string) => make(doc, MemoraTextNode, value),
      appendChild: (parent: MemoraNode, node: MemoraNode) => this.insert(parent, node, null),
      insertBefore: (parent: MemoraNode, node: MemoraNode, ref: MemoraNode) => this.insert(parent, node, ref),
      setTemplateContent() { /* has its own */ },
      getTemplateContent: (el: MemoraElement) => shadows.get(el) ?? templateContent(el),
      setDocumentType: (_: any, name: string, publicId: string, systemId: string) => insertNode(doc, make(doc, MemoraDocumentType, name, publicId, systemId)),
      setDocumentMode: (_: any, mode: string) => { this.mode = mode; if (mode === 'quirks') setQuirks(doc); },
      getDocumentMode: () => this.mode,
      detachNode: (node: MemoraNode) => { if (this.text) this.flush(); if (node.parentNode) removeNode(node.parentNode, node); },
      insertText: (parent: MemoraNode, text: string) => this.addText(parent, text, null),
      insertTextBefore: (parent: MemoraNode, text: string, ref: MemoraNode) => this.addText(parent, text, ref),
      adoptAttributes: (el: MemoraElement, attrs: any[]) => addAttributes(el, attrs.filter(a => !hasAttr(el, a.name))),
      getFirstChild: (node: MemoraNode) => { if (this.text) this.flush(); return node._kids[0]; },
      getChildNodes: (node: MemoraNode) => { if (this.text) this.flush(); return node._kids; },
      getParentNode: (node: MemoraNode) => node.parentNode,
      getAttrList: (el: MemoraElement) => [...el._attrs ?? []].map(([name, value]) => ({ name, value })),
      getTagName: (el: MemoraElement) => el.localName,
      getNamespaceURI: (el: MemoraElement) => el._ns ?? HTML_NS,
      isTextNode: (node: MemoraNode) => node.nodeType === 3,
      isCommentNode: (node: MemoraNode) => node.nodeType === 8,
      isDocumentTypeNode: (node: MemoraNode) => node.nodeType === 10,
      isElementNode: (node: MemoraNode) => node.nodeType === 1,
      setNodeSourceCodeLocation() { /* not asked for */ }, getNodeSourceCodeLocation() { return null; }, updateNodeSourceCodeLocation() { /* not asked for */ },
      // <script> in SVG
      onItemPop: (el: MemoraElement) => { if (el.localName === 'script' && isForeign(el) && this.parser.currentToken?.tagName?.toLowerCase() === 'script') stop(el); },
    };
  }
}

function addAttributes(el: MemoraElement, attrs: any[], fresh = false): void {
  for (const attr of attrs) {
    if (attr.namespace) {
      const name = attr.prefix ? `${attr.prefix}:${attr.name}` : attr.name;
      setAttr(el, name, attr.value, { ns: attr.namespace, prefix: attr.namespace === XMLNS_NS && !attr.prefix ? null : attr.prefix || null, local: attr.name, name }, fresh);
    } else setAttr(el, attr.name, attr.value, undefined, fresh);
    if (attr.name === 'is') el._is = attr.value;
  }
}

export const newDocument = (realm?: ObjectRealm): MemoraDocument => (realm ? realm.build(MemoraDocument, []) : new MemoraDocument());
// `realm`: the page the document belongs to (none for documents the engine only reads)
// `shadows`: <template shadowrootmode> declares a shadow root, as in the markup of a page
export function parseHTML(html: string, realm?: ObjectRealm, shadows = true): MemoraDocument {
  const parser = new DocumentParser(newDocument(realm), html, false, false, shadows);
  parser.next();
  return parser.doc;
}

// document.write() of a document that is in no window
export function plainWriter(doc: MemoraDocument): NonNullable<MemoraDocument['_writer']> {
  let parser: DocumentParser | null = null;
  const open = () => { replaceAll(doc, []); doc._quirks = false; parser = new DocumentParser(doc, '', true); };
  return {
    open,
    write(text) { if (!parser?.writable) open(); parser!.write(text); parser!.next(); },
    close() { parser?.close(); parser?.next(); parser = null; },
  };
}

// `context`: the element the markup goes into; its rules apply (table rows, SVG, <textarea>...)
export function parseFragmentInto(html: string, container: MemoraElement, context?: MemoraElement): void {
  const doc = container._creatorDocument ?? context?.ownerDocument;
  if (doc?._xml) { parseXMLFragment(html, container, doc, context ?? null); return; }
  const parser = Parser.getFragmentParser(context
    ? { nodeName: context.localName, tagName: context.localName, attrs: [], namespaceURI: context.namespaceURI ?? '', childNodes: [], parentNode: null }
    : null);
  parser.tokenizer.write(html, true);
  build(parser.getFragment().childNodes, container);
  const realm = container[REALM];
  if (realm && /<i?frame/i.test(html)) for (const el of selectAll('iframe, frame', container)) realm.unstarted.add(el);
}

function convertChildren(sourceNodes: any[], targetParent: MemoraNode, radios: MemoraElement[]): void {
  if (!sourceNodes) return;

  for (const src of sourceNodes) {
    if (src.nodeName === '#text') {
      const textNode = make(targetParent, MemoraTextNode, src.value || '');
      insertNode(targetParent, textNode);
    } else if (src.nodeName === '#comment') {
      const commentNode = make(targetParent, MemoraCommentNode, src.data || '');
      insertNode(targetParent, commentNode);
    } else if (src.nodeName === '#documentType') {
      insertNode(targetParent, make(targetParent, MemoraDocumentType, src.name || '', src.publicId || '', src.systemId || ''));
    } else {
      // Element
      const foreign = src.namespaceURI !== undefined && src.namespaceURI !== HTML_NS;
      const elem = foreign ? makeElement(targetParent, src.namespaceURI, src.tagName, null) : make(targetParent, MemoraElement, src.tagName || src.nodeName);
      if (src.attrs?.length) addAttributes(elem, src.attrs, true);
      insertNode(targetParent, elem);
      if (src.tagName === 'input' && getAttr(elem, 'checked') !== null && getAttr(elem, 'type')?.toLowerCase() === 'radio') radios.push(elem);

      // <template> markup lives in its content fragment
      if (src.content && elem.localName === 'template' && !isForeign(elem)) convertChildren(src.content.childNodes, templateContent(elem), radios);
      if (src.childNodes && src.childNodes.length > 0) {
        convertChildren(src.childNodes, elem, radios);
      }
    }
  }
}

setFragmentParser(parseFragmentInto);

