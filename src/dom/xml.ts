import * as parse5 from 'parse5';
import {
  MemoraCDataSection, MemoraCommentNode, MemoraDocument, MemoraDocumentType, MemoraElement, MemoraNode, MemoraProcessingInstruction, MemoraTextNode,
  insertNode, make, makeElement, setAttr, setXmlWriter, type ObjectRealm,
} from './node.js';
import { HTML_NS, XMLNS_NS, XML_NS, isXmlName } from './names.js';

// XML 1.0 with namespaces, for DOMParser, XMLHttpRequest and pages served as XML. No validation; of a DTD only the
// entities it declares in place are used.

export class XmlError extends Error {}

type Scope = Map<string, string | null>;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const MAX_EXPANDED = 1_000_000;

interface Parsed { nodes: MemoraNode[]; open: MemoraElement | null }

class Reader {
  private at = 0;
  private entities: Record<string, string> = Object.create(null);
  private expanded = 0;
  private xhtml = false;
  constructor(private readonly text: string, private readonly doc: MemoraDocument) {}

  fail(what: string): never {
    const before = this.text.slice(0, this.at).split('\n');
    throw new XmlError(`error on line ${before.length} at column ${before[before.length - 1].length + 1}: ${what}`);
  }

  private take(re: RegExp): string | null {
    re.lastIndex = this.at;
    const m = re.exec(this.text);
    if (!m) return null;
    this.at = re.lastIndex;
    return m[0];
  }
  private until(end: string, what: string): string {
    const to = this.text.indexOf(end, this.at);
    if (to < 0) this.fail(`${what} not finished`);
    const inner = this.text.slice(this.at, to);
    this.at = to + end.length;
    return inner;
  }
  private name(what: string): string {
    const name = this.take(/[^\s/>=<"'?&[\]]+/y);
    if (!name || !isXmlName(name)) this.fail(`${what}: invalid name`);
    return name!;
  }

  private decode(raw: string): string {
    if (raw.includes('<')) this.fail('unescaped \'<\' not allowed');
    // eslint-disable-next-line no-control-regex
    if (/[\0-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(raw)) this.fail('PCDATA invalid Char value');
    if (!raw.includes('&')) return raw;
    return raw.replace(/&([^;&\s]*;?)/g, (all, ref: string) => {
      if (!ref.endsWith(';')) this.fail('xmlParseEntityRef: no name');
      const name = ref.slice(0, -1);
      if (name[0] === '#') {
        const code = /^#x[0-9a-f]+$/i.test(name) ? parseInt(name.slice(2), 16) : /^#\d+$/.test(name) ? Number(name.slice(1)) : NaN;
        if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code < 0xe000) || (code < 32 && ![9, 10, 13].includes(code))) this.fail('xmlParseCharRef: invalid xmlChar value');
        return String.fromCodePoint(code);
      }
      if (name in ENTITIES) return ENTITIES[name];
      if (name in this.entities) {
        const value = this.entities[name];
        this.expanded += value.length;
        if (this.expanded > MAX_EXPANDED) this.fail('Detected an entity reference loop');
        return value;
      }
      const html = this.xhtml ? (parse5.parseFragment(all).childNodes[0] as any)?.value : undefined;
      if (html === undefined || html === all) this.fail(`Entity '${name}' not defined`);
      return html;
    });
  }

  private skipSpace(): boolean { return this.take(/[ \t\r\n]+/y) !== null; }

  private doctype(): MemoraDocumentType {
    if (!this.skipSpace()) this.fail('Space required after "DOCTYPE"');
    const name = this.name('DOCTYPE');
    this.skipSpace();
    const literal = () => {
      this.skipSpace();
      const q = this.text[this.at];
      if (q !== '"' && q !== "'") this.fail('literal expected');
      this.at++;
      return this.until(q, 'literal');
    };
    let publicId = '';
    let systemId = '';
    if (this.take(/PUBLIC/y)) { publicId = literal(); systemId = literal(); } else if (this.take(/SYSTEM/y)) systemId = literal();
    this.xhtml = /^-\/\/W3C\/\/DTD (XHTML|MathML)/i.test(publicId);
    this.skipSpace();
    if (this.text[this.at] === '[') {
      this.at++;
      const inner = this.take(/(?:[^\]"'<]|"[^"]*"|'[^']*'|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<![A-Z]+(?:[^>"']|"[^"]*"|'[^']*')*>)*/y) ?? '';
      if (this.text[this.at] !== ']') this.fail('internal subset not finished');
      this.at++;
      for (const m of inner.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<!ENTITY\s+([^\s%]+)\s+(?:"([^"]*)"|'([^']*)')\s*>/g)) {
        const value = m[2] ?? m[3];
        // Entities holding markup or other entities are not expanded
        if (!(m[1] in this.entities) && !/[<&]/.test(value)) this.entities[m[1]] = value;
      }
      this.skipSpace();
    }
    if (this.text[this.at] !== '>') this.fail('DOCTYPE not finished');
    this.at++;
    return make(this.doc, MemoraDocumentType, name, publicId, systemId);
  }

  // `into`: the document, or the holder of a fragment; `scope`: prefixes declared around a fragment
  read(into: MemoraNode, scope: Scope, whole: boolean): Parsed {
    const { text, doc } = this;
    let parent: MemoraNode = into;
    const open: Array<{ name: string; scope: Scope; el: MemoraElement }> = [];
    let root = false;
    if (whole) {
      if (text[0] === '\ufeff') this.at = 1;
      if (/^<\?xml[\s?]/.test(text.slice(this.at, this.at + 6)) && !/^version\s*=\s*(["'])1\.\d+\1(\s+encoding\s*=\s*(["'])[A-Za-z][\w.-]*\3)?(\s+standalone\s*=\s*(["'])(yes|no)\5)?\s*$/.test((this.at += 5, this.until('?>', 'XML declaration')).trim())) this.fail('Malformed declaration');
    }
    const add = (node: MemoraNode) => { node._creatorDocument = doc; insertNode(parent, node); };
    while (this.at < text.length) {
      const outside = whole && !open.length;
      if (text[this.at] !== '<') {
        const next = text.indexOf('<', this.at);
        const raw = text.slice(this.at, next < 0 ? text.length : next);
        if (outside) { if (raw.trim()) this.fail(root ? 'Extra content at the end of the document' : "Start tag expected, '<' not found"); } else {
          if (raw.includes(']]>')) this.fail("Sequence ']]>' not allowed in content");
          add(make(doc, MemoraTextNode, this.decode(raw)));
        }
        this.at = next < 0 ? text.length : next;
        continue;
      }
      if (text.startsWith('<!--', this.at)) {
        this.at += 4;
        const data = this.until('-->', 'Comment');
        if (data.includes('--') || data.endsWith('-')) this.fail('Double hyphen within comment');
        add(make(doc, MemoraCommentNode, data));
      } else if (text.startsWith('<![CDATA[', this.at)) {
        if (outside) this.fail('Extra content at the end of the document');
        this.at += 9;
        add(make(doc, MemoraCDataSection, this.until(']]>', 'CDATA')));
      } else if (text.startsWith('<?', this.at)) {
        this.at += 2;
        const target = this.name('processing instruction');
        if (target.toLowerCase() === 'xml') this.fail('XML declaration allowed only at the start of the document');
        const data = this.until('?>', 'processing instruction');
        if (data && !/^\s/.test(data)) this.fail('ParsePI: space expected');
        add(make(doc, MemoraProcessingInstruction, target, data.trimStart()));
      } else if (text.startsWith('<!DOCTYPE', this.at)) {
        if (!outside || root || doc.doctype) this.fail('StartTag: invalid element name');
        this.at += 9;
        add(this.doctype());
      } else if (text[this.at + 1] === '/') {
        this.at += 2;
        const name = this.name('end tag');
        this.skipSpace();
        if (text[this.at] !== '>') this.fail(`expected '>'`);
        const top = open.pop();
        if (!top || top.name !== name) this.fail(`Opening and ending tag mismatch: ${top?.name ?? ''} and ${name}`);
        this.at++;
        parent = open.length ? open[open.length - 1].el : into;
      } else {
        if (outside && root) this.fail('Extra content at the end of the document');
        this.at++;
        const name = this.name('StartTag');
        const attrs: Array<[string, string]> = [];
        let closed = false;
        for (;;) {
          const spaced = this.skipSpace();
          if (text[this.at] === '>') { this.at++; break; }
          if (text.startsWith('/>', this.at)) { this.at += 2; closed = true; break; }
          if (this.at >= text.length) this.fail(`Couldn't find end of Start Tag ${name}`);
          if (!spaced) this.fail('attributes construct error');
          const key = this.name('attribute');
          this.skipSpace();
          if (text[this.at] !== '=') this.fail(`Specification mandates value for attribute ${key}`);
          this.at++;
          this.skipSpace();
          const q = text[this.at];
          if (q !== '"' && q !== "'") this.fail('AttValue: " or \' expected');
          this.at++;
          const value = this.decode(this.until(q, 'attribute').replace(/[\t\r\n]/g, ' '));
          if (attrs.some(a => a[0] === key)) this.fail(`Attribute ${key} redefined`);
          attrs.push([key, value]);
        }
        let own = open.length ? open[open.length - 1].scope : scope;
        const declared = attrs.filter(([k]) => k === 'xmlns' || k.startsWith('xmlns:'));
        if (declared.length) {
          own = new Map(own);
          for (const [k, v] of declared) {
            if (k !== 'xmlns' && !v) this.fail(`xmlns:${k.slice(6)}: Empty XML namespace is not allowed`);
            own.set(k === 'xmlns' ? '' : k.slice(6), v || null);
          }
        }
        const split = (qname: string, attribute: boolean): [string | null, string, string | null] => {
          const colon = qname.indexOf(':');
          if (colon < 0) return [attribute ? (qname === 'xmlns' ? XMLNS_NS : null) : own.get('') ?? null, qname, null];
          const prefix = qname.slice(0, colon);
          const ns = prefix === 'xml' ? XML_NS : prefix === 'xmlns' ? XMLNS_NS : own.get(prefix);
          if (!ns) this.fail(`Namespace prefix ${prefix} on ${qname} is not defined`);
          return [ns!, qname.slice(colon + 1), prefix];
        };
        const [ns, local, prefix] = split(name, false);
        const el = makeElement(doc, ns, local, prefix);
        el._exact = true;
        const seen = new Set<string>();
        for (const [key, value] of attrs) {
          const [ans, alocal, aprefix] = split(key, true);
          const id = `${ans}|${alocal}`;
          if (seen.has(id)) this.fail(`Namespaced Attribute ${alocal} redefined`);
          seen.add(id);
          setAttr(el, key, value, { ns: ans, prefix: aprefix, local: alocal, name: key });
        }
        root = true;
        add(el);
        if (!closed) { open.push({ name, scope: own, el }); parent = el; }
      }
    }
    if (open.length) this.fail(`Premature end of data in tag ${open[open.length - 1].name}`);
    if (whole && !root) this.fail('Document is empty');
    return { nodes: into._kids, open: null };
  }
}

function newDocument(owner: ObjectRealm | undefined, type: string): MemoraDocument {
  const doc = owner ? owner.build(MemoraDocument, []) : new MemoraDocument();
  doc._xml = true;
  doc._contentType = type;
  return doc;
}

// Throws XmlError when the text is not well-formed
export function parseXML(text: string, type = 'application/xml', realm?: ObjectRealm): MemoraDocument {
  const doc = newDocument(realm, type);
  new Reader(text.replace(/\r\n?/g, '\n'), doc).read(doc, new Map(), true);
  return doc;
}

// The same with a document describing the error, as DOMParser gives it
export function parseXMLOrError(text: string, type: string, realm?: ObjectRealm): MemoraDocument {
  try { return parseXML(text, type, realm); } catch (err) {
    if (!(err instanceof XmlError)) throw err;
    const doc = newDocument(realm, type);
    const el = (name: string, parent: MemoraNode, content?: string) => {
      const e = makeElement(doc, HTML_NS, name, null);
      e._exact = true;
      e._creatorDocument = doc;
      if (content) insertNode(e, make(doc, MemoraTextNode, content));
      insertNode(parent, e);
      return e;
    };
    const error = el('parsererror', el('body', el('html', doc)));
    setAttr(error, 'style', 'display: block; white-space: pre; border: 2px solid #c77; padding: 0 1em 0 1em; margin: 1em; background-color: #fdd; color: black');
    el('h3', error, 'This page contains the following errors:');
    el('div', error, err.message);
    el('h3', error, 'Below is a rendering of the page up to the first error.');
    return doc;
  }
}

// Prefixes in force at an element
function scopeOf(el: MemoraElement | null): Scope {
  const chain: MemoraElement[] = [];
  for (let e = el; e && e.nodeType === 1; e = e.parentNode) chain.unshift(e);
  const scope: Scope = new Map();
  for (const e of chain) {
    scope.set(e._prefix ?? '', e.namespaceURI);
    for (const [k, v] of e._attrs ?? []) if (k === 'xmlns') scope.set('', v || null); else if (k.startsWith('xmlns:')) scope.set(k.slice(6), v);
  }
  return scope;
}

export function parseXMLFragment(text: string, holder: MemoraNode, doc: MemoraDocument, context: MemoraElement | null): void {
  try { new Reader(text.replace(/\r\n?/g, '\n'), doc).read(holder, scopeOf(context), false); } catch (err) {
    if (err instanceof XmlError) throw new DOMException("Failed to set the 'innerHTML' property on 'Element': The provided markup is invalid XML, and therefore cannot be inserted into an XML document.", 'SyntaxError');
    throw err;
  }
}

// ---- Serialization (DOM Parsing and Serialization, "XML serialization")

const text = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const value = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\t/g, '&#9;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');
const VOID = new Set(['area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

export function serializeXML(node: MemoraNode): string { return write(node, null, new Map([['xml', XML_NS]]), { n: 1 }); }
export function serializeXMLChildren(el: MemoraElement): string {
  const scope = scopeOf(el) as Map<string, string>;
  scope.set('xml', XML_NS);
  return el._kids.map(k => write(k, scope.get('') ?? null, scope, { n: 1 })).join('');
}

function write(node: MemoraNode, inherited: string | null, prefixes: Map<string, string>, counter: { n: number }): string {
  const kids = (n: MemoraNode, ns: string | null, map: Map<string, string>) => n._kids.map(k => write(k, ns, map, counter)).join('');
  switch (node.nodeType) {
    case 3: return text((node as MemoraTextNode)._data);
    case 4: return `<![CDATA[${(node as MemoraTextNode)._data}]]>`;
    case 7: return `<?${node.nodeName} ${(node as MemoraProcessingInstruction)._data}?>`;
    case 8: return `<!--${(node as MemoraCommentNode)._data}-->`;
    case 9: case 11: return kids(node, inherited, prefixes);
    case 10: {
      const t = node as MemoraDocumentType;
      const ids = t.publicId ? ` PUBLIC "${t.publicId}"${t.systemId ? ` "${t.systemId}"` : ''}` : t.systemId ? ` SYSTEM "${t.systemId}"` : '';
      return `<!DOCTYPE ${t.name}${ids}>`;
    }
    case 2: return '';
  }
  const el = node as MemoraElement;
  const ns = el.namespaceURI;
  const own = new Map(prefixes);
  // Declarations the element has itself
  let declared: string | null | undefined;
  for (const [k, v] of el._attrs ?? []) {
    if (el._attrNs?.get(k)?.ns !== XMLNS_NS) continue;
    if (k === 'xmlns') declared = v || null;
    else own.set(k.slice(6), v);
  }
  const findPrefix = (uri: string, preferred: string | null) => {
    if (preferred && own.get(preferred) === uri) return preferred;
    let found: string | null = null;
    for (const [p, u] of own) if (u === uri && p) found = p;
    return found;
  };
  let out = '';
  let name = el.localName;
  let skipDefault = false;
  let childNs = declared !== undefined ? declared : inherited;
  if (ns === inherited && !(declared !== undefined && declared !== inherited)) {
    if (declared !== undefined) skipDefault = true;
    if (ns === XML_NS) name = `xml:${name}`;
    childNs = ns;
  } else {
    let prefix = el._prefix ?? null;
    const known = ns === null ? null : findPrefix(ns, prefix);
    if (known && prefix !== 'xmlns' && !(declared === ns && !prefix)) {
      name = `${known}:${name}`;
    } else if (prefix && ns !== null) {
      if (own.has(prefix) && own.get(prefix) !== ns && el._attrs?.has(`xmlns:${prefix}`)) prefix = `ns${counter.n++}`;
      own.set(prefix, ns);
      name = `${prefix}:${name}`;
      out = ` xmlns:${prefix}="${value(ns)}"`;
    } else if (declared === undefined || declared !== ns) {
      skipDefault = true;
      out = ` xmlns="${value(ns ?? '')}"`;
      childNs = ns;
    } else childNs = ns;
  }
  for (const [k, v] of el._attrs ?? []) {
    const q = el._attrNs?.get(k);
    let key = k;
    if (q?.ns) {
      if (q.ns === XMLNS_NS) {
        if (k === 'xmlns' && skipDefault) continue;
      } else if (q.ns === XML_NS) key = `xml:${q.local}`;
      else {
        let p = findPrefix(q.ns, q.prefix);
        if (!p) {
          p = q.prefix && !own.has(q.prefix) ? q.prefix : `ns${counter.n++}`;
          own.set(p, q.ns);
          out += ` xmlns:${p}="${value(q.ns)}"`;
        }
        key = `${p}:${q.local}`;
      }
    }
    out += ` ${key}="${value(v)}"`;
  }
  const content = el.localName === 'template' && ns === HTML_NS ? el.content : el;
  if (!content._kids.length) return ns === HTML_NS && !VOID.has(el.localName) ? `<${name}${out}></${name}>` : `<${name}${out}${ns === HTML_NS ? ' ' : ''}/>`;
  return `<${name}${out}>${kids(content, childNs, own)}</${name}>`;
}

setXmlWriter({ node: serializeXML, children: serializeXMLChildren });
